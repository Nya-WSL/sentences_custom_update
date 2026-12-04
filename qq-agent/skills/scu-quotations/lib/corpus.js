// 楠桐语录 · 数据层
//
// 一切持久化都在 QQ_AGENT_DATA_DIR 下（见 config.js），绝不写技能目录：
// 技能目录被 fs.watch 递归监听，写一次就触发热重载，自己把自己 reload 掉。
//
// 数据结构：
//   语料  gay.json   [{ id, msg, author, uploader, time }, ...]
//   统计  stats.json { n, r, sr, ssr, users: { qq: {N,R,SR,SSR} } }
//   投图  images/<id>.<ext>

import fs from 'node:fs';
import path from 'node:path';

const RARITIES = ['N', 'R', 'SR', 'SSR'];

/** 数据根目录：优先 QQ_AGENT_DATA_DIR，跟核心保持一致，方便测试隔离。 */
export function dataDir() {
  const root = process.env.QQ_AGENT_DATA_DIR
    || path.join(path.resolve(import.meta.dirname, '..', '..', '..', '..'), 'data');
  return path.join(root, 'scu-quotations');
}

/** 原子写：先写临时文件再 rename，断电/崩溃不会留下半个 JSON。 */
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 4), 'utf8');
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 稀有度分档：按作者的条目占比。
 * 原版语义（gay_quotations/__init__.py:168-233）：占比 <=ssr% 是 SSR，
 * <=sr% 是 SR，<=r% 是 R，其余 N。作者越少越稀有，这是刻意的。
 */
export function rankAuthors(corpus, percent = {}) {
  const ssr = Number(percent.ssr ?? 2);
  const sr = Number(percent.sr ?? 10);
  const r = Number(percent.r ?? 25);
  const total = corpus.length || 1;
  const counts = new Map();
  for (const item of corpus) {
    const a = String(item.author ?? '');
    counts.set(a, (counts.get(a) || 0) + 1);
  }
  const ranks = new Map();
  for (const [author, n] of counts) {
    const pct = Math.floor((n / total) * 10000) / 100;   // 与原版一致的两位小数截断
    let rank = 'N';
    if (pct <= ssr) rank = 'SSR';
    else if (pct <= sr) rank = 'SR';
    else if (pct <= r) rank = 'R';
    ranks.set(author, { rank, pct, count: n });
  }
  return ranks;
}

export class Corpus {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.loadedAt = 0;
    this.mtimeMs = 0;
  }

  /** 读盘，mtime 没变就复用缓存 —— 每次工具调用都读 168KB 太浪费。 */
  load() {
    let stat;
    try {
      stat = fs.statSync(this.file);
    } catch {
      this.items = [];
      return { ok: false, error: `语录库不存在：${this.file}` };
    }
    if (stat.mtimeMs === this.mtimeMs && this.items.length) {
      return { ok: true, count: this.items.length };
    }
    const raw = readJson(this.file, null);
    if (!Array.isArray(raw)) {
      this.items = [];
      return { ok: false, error: `语录库不是 JSON 数组：${this.file}` };
    }
    // 过滤脏数据：缺 msg 的条目抽出来也没法展示
    this.items = raw.filter((x) => x && typeof x.msg === 'string' && x.msg.trim());
    this.mtimeMs = stat.mtimeMs;
    this.loadedAt = Date.now();
    return { ok: true, count: this.items.length, dropped: raw.length - this.items.length };
  }

  get size() { return this.items.length; }

  byId(id) {
    const want = String(id).replace(/^g/i, '');
    return this.items.find((x) => String(x.id) === want) || null;
  }

  /** 关键词模糊查，命中 msg/author/uploader 任一即可。 */
  search(keyword, limit = 5) {
    const kw = String(keyword).toLowerCase();
    const hits = [];
    for (const item of this.items) {
      const hay = `${item.msg} ${item.author ?? ''} ${item.uploader ?? ''}`.toLowerCase();
      if (hay.includes(kw)) hits.push(item);
      if (hits.length >= limit * 4) break;   // 只要前几条，别扫全表
    }
    return hits.slice(0, limit);
  }

  byAuthor(author) {
    const a = String(author);
    return this.items.filter((x) => String(x.author) === a);
  }

  authors() {
    const m = new Map();
    for (const x of this.items) {
      const a = String(x.author ?? '');
      m.set(a, (m.get(a) || 0) + 1);
    }
    return [...m.entries()].sort((x, y) => y[1] - x[1]);
  }

  /** 追加一条，id 取最大值 +1，然后原子落盘（含 .bak 备份）。 */
  append({ msg, author, uploader = null }) {
    this.load();
    const maxId = this.items.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0);
    const item = {
      id: String(maxId + 1),
      msg: String(msg),
      author: String(author),
      uploader,
      time: formatNow()
    };
    const next = [...this.items, item];
    this.#backup();
    writeJsonAtomic(this.file, next);
    this.items = next;
    this.mtimeMs = 0;   // 强制下次 reload，让 mtime 缓存跟上
    return item;
  }

  /** 按 id 删除一条；返回被删条目，找不到返回 null。 */
  remove(id) {
    this.load();
    const want = String(id).replace(/^g/i, '');
    const idx = this.items.findIndex((x) => String(x.id) === want);
    if (idx < 0) return null;
    const removed = this.items[idx];
    const next = this.items.filter((_, i) => i !== idx);
    this.#backup();
    writeJsonAtomic(this.file, next);
    this.items = next;
    this.mtimeMs = 0;
    return removed;
  }

  /** 撤销上一次写操作：从 .bak 还原。 */
  restore() {
    const bak = `${this.file}.bak`;
    if (!fs.existsSync(bak)) return { ok: false, error: '没有可还原的备份（还没投过稿或撤回过）' };
    const snapshot = readJson(bak, null);
    if (!Array.isArray(snapshot)) return { ok: false, error: '备份文件已损坏' };
    writeJsonAtomic(this.file, snapshot);
    this.items = snapshot;
    this.mtimeMs = 0;
    return { ok: true, count: snapshot.length };
  }

  #backup() {
    try {
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bak`);
    } catch { /* 备份失败不阻断主流程，宁可丢备份也别丢写入 */ }
  }
}

export function formatNow(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${p(d.getMonth() + 1)}月${p(d.getDate())}日 ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 存档里命中过期的 key 用这个判断。 */
export function formatItem(item, rankLabel = '') {
  const tail = item.uploader ? `, 是这个b...站用户集的：${item.uploader}` : '';
  const card = rankLabel ? ` | ${rankLabel}` : '';
  return `〔g${item.id}〕 ${item.msg} | ${item.author}${card}${tail}`;
}

export { RARITIES };
