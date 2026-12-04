// 楠桐语录 · QQ Agent 技能入口
//
// 适配自 zhenxun_bot 的两个插件：
//   gay_quotations（抽卡/查询/统计）  +  scu_bot（投稿/撤回/还原）
// 原版的等概率抽卡、按作者占比分档、UP 池、冷却与上限语义都保留；
// 发送方式、权限、持久化换成 QQ Agent 的写法。
//
// ⚠️ ctx 里没有 config/log，必须在 setup 里从 api 捕获。

import path from 'node:path';
import {
  Corpus, dataDir, readJson, writeJsonAtomic, rankAuthors, formatItem, RARITIES
} from './lib/corpus.js';
import { chatKindOf, checkPermission, parseWhitelist } from './lib/permission.js';

let cfg = () => ({});
let log = () => {};
let corpus = null;
let stats = null;

const STATS_FILE = () => path.join(dataDir(), 'stats.json');

export function setup(api) {
  cfg = api.config;
  log = api.log;

  api.registerTool(makeHelpTool());
  api.registerTool(makeDrawTool());
  api.registerTool(makeByIdTool());
  api.registerTool(makeSearchTool());
  api.registerTool(makeStatsTool());
  api.registerTool(makeUploadTool());
  api.registerTool(makeRevertTool());
  api.registerTool(makeRestoreTool());

  log('楠桐语录已加载，语料：%s', corpusFile());
}

// ── 基础设施 ───────────────────────────────────────────────────────────

/** 语料路径：配置优先，其次 <数据目录>/scu-quotations/gay.json。 */
function corpusFile() {
  const c = cfg();
  const configured = String(c.corpusFile ?? '').trim();
  return configured || path.join(dataDir(), 'gay.json');
}

function store() {
  const file = corpusFile();
  if (!corpus || corpus.file !== file) corpus = new Corpus(file);
  return corpus;
}

function loadStats() {
  const file = STATS_FILE();
  if (!stats || stats.__file !== file) {
    const raw = readJson(file, null);
    stats = {
      __file: file,
      total: { N: 0, R: 0, SR: 0, SSR: 0, all: 0 },
      users: {},
      ...(raw && typeof raw === 'object' ? raw : {})
    };
    stats.__file = file;
    if (!stats.total || typeof stats.total !== 'object') stats.total = { N: 0, R: 0, SR: 0, SSR: 0, all: 0 };
    if (!stats.users || typeof stats.users !== 'object') stats.users = {};
  }
  return stats;
}

function saveStats(s) {
  const { __file, ...clean } = s;
  writeJsonAtomic(STATS_FILE(), clean);
}

function bumpStat(qq, rank) {
  const s = loadStats();
  if (!RARITIES.includes(rank)) return;
  s.total[rank] = (s.total[rank] || 0) + 1;
  s.total.all = (s.total.all || 0) + 1;
  const key = String(qq || 'unknown');
  if (!s.users[key]) s.users[key] = { N: 0, R: 0, SR: 0, SSR: 0, all: 0 };
  s.users[key][rank] = (s.users[key][rank] || 0) + 1;
  s.users[key].all = (s.users[key].all || 0) + 1;
  saveStats(s);
}

/** 冷却：同一人两次抽卡的最小间隔。内存态即可，重启清零无所谓。 */
const cooldown = new Map();
function checkCooldown(qq, seconds) {
  const sec = Number(seconds) || 0;
  if (sec <= 0) return { ok: true };
  const last = cooldown.get(String(qq)) || 0;
  const wait = sec * 1000 - (Date.now() - last);
  if (wait > 0) return { ok: false, wait: Math.ceil(wait / 1000) };
  return { ok: true };
}
function touchCooldown(qq) { cooldown.set(String(qq), Date.now()); }

/** 取触发者的 QQ：ctx 没直接给，得从 session.trigger 里捞。 */
function senderIdOf(ctx) {
  const trigger = ctx.session?.trigger;
  if (Array.isArray(trigger) && trigger.length) {
    const last = trigger[trigger.length - 1];
    if (last?.senderId) return String(last.senderId);
  }
  // 私聊时 chatId 就是对方 QQ
  if (chatKindOf(ctx) === 'private') return String(ctx.chatId ?? '');
  return '';
}

/**
 * 场景判定见 lib/permission.js 的 chatKindOf：以 chatKey 前缀为准，
 * 因为实测有宿主版本的 ctx 不带 kind 字段。
 */

function ranks() {
  const c = cfg();
  return { ssr: c.ssrPercent, sr: c.srPercent, r: c.rPercent };
}

/**
 * 从触发消息里解析出「引用」块。
 *
 * 宿主不会把引用单独放进 store 的 reply 字段（app.js 调 appendIncoming 时没传
 * reply），而是把引用渲染进消息正文：onebot.js:472 拼成
 * `[引用 名字(QQ:123)：内容]`。所以只能从文本里抠。
 *
 * 三种形态都要认：
 *   `[引用 名字(QQ:123)：内容]`  ← 正常，能解析到 QQ
 *   `[引用 名字：内容]`           ← 解析不到 QQ 时没这段
 *   `[引用消息]`                  ← 引用取不到内容（撤回/过期）
 *
 * @returns {{author: string, text: string, qq: string}|null} 没有引用时返回 null
 */
const REPLY_RE = /\[引用(?:\s+([^\]()：]+?)(?:\(QQ:(\d+)\))?：([^\]]*))?\]/;

function quotedOf(ctx) {
  const trigger = ctx.session?.trigger;
  if (!Array.isArray(trigger) || !trigger.length) return null;
  const last = trigger[trigger.length - 1];
  const m = String(last?.text ?? '').match(REPLY_RE);
  if (!m || !m[1]) return null;   // 没引用，或只有 `[引用消息]` 取不到内容
  const text = String(m[3] ?? '').trim();
  if (!text) return null;
  return { author: String(m[1]).trim(), text, qq: String(m[2] ?? '') };
}

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

// ── 工具：帮助 ─────────────────────────────────────────────────────────

function makeHelpTool() {
  return {
    id: 'help',
    name: '语录帮助',
    description: '列出这个技能支持的所有用法。群友问"语录怎么用""有什么功能""帮助""怎么投稿"时用。',
    category: 'system',
    icon: '❓',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(_ctx) {
      const c = cfg();
      const cap = Math.min(50, Math.max(1, Number(c.maxDraw) || 50));
      const cd = Number(c.cooldownSec) || 0;
      const cdText = cd > 0 ? `（同一人 ${cd} 秒冷却）` : '';
      const up = Math.min(100, Math.max(0, Number(c.upPercent ?? 35)));
      const upText = up >= 100
        ? '  抽 晨于曦Asahi 的 —— 只抽某个作者的（指定必出）'
        : `  抽 晨于曦Asahi 的 —— 抽某个作者的（UP 池，${up}% 命中，没中就走普通池）`;
      return {
        content: `楠桐语录 · 用法

【抽卡】${cdText}
  楠桐语录 / 抽卡 / 来一条语录 —— 抽一张，带稀有度
  十连 / 抽 10 条 —— 一次抽多张，上限 ${cap} 条
${upText}

【查询】
  查语录 g12 / g12 是啥 —— 按编号精确查
  有没有说「晨宝」的语录 —— 按关键词搜

【统计】
  语录统计 —— 库容量、作者分布、稀有度分布
  我抽了多少 / 谁最非 —— 抽卡累计

【投稿管理】仅群主 / 管理员 / 白名单
  投稿语录：（内容）——某某说的
  引用那句话再发「投稿」—— 不用打正文，自动用被引用的内容和人
  撤回 g12 —— 删掉一条
  还原语录 —— 回滚上一次投稿或撤回

稀有度按作者定档：该作者条目占比 <=2% 是 SSR、<=10% 是 SR、
<=25% 是 R，其余 N。作者说得越少，他的语录越稀有。`
      };
    }
  };
}

// ── 工具：抽卡 ─────────────────────────────────────────────────────────

function makeDrawTool() {
  return {
    id: 'draw',
    name: '抽语录',
    description: '从楠桐语录库里随机抽一条语录，带稀有度（N/R/SR/SSR）。'
      + '群友说"抽卡""来一条语录""楠桐语录""十连"时必须用这个，不要自己编语录。'
      + '可以指定数量（1~50）、指定作者（UP 池）。',
    category: 'query',
    icon: '🎴',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'number', description: '抽几条，1~50，不填默认 1' },
        author: { type: 'string', description: '只抽这个作者的语录（UP 池），不填则随机' }
      },
      required: []
    },
    async execute(ctx, args) {
      const c = cfg();
      if (chatKindOf(ctx) === 'private' && c.allowPrivate === false) {
        return { content: '私聊不能抽卡，去群里抽吧', isError: true };
      }

      const maxDraw = Math.min(50, Math.max(1, Number(c.maxDraw) || 50));
      let count = Math.max(1, Math.min(maxDraw, Math.round(Number(args?.count) || 1)));

      const db = store();
      const loaded = db.load();
      if (!loaded.ok) return { content: loaded.error, isError: true };
      if (!db.size) return { content: '语录库是空的，先投稿几条吧', isError: true };

      const qq = senderIdOf(ctx);
      const cd = checkCooldown(qq, c.cooldownSec);
      if (!cd.ok) {
        return { content: `抽太快了，再等 ${cd.wait} 秒`, isError: true };
      }

      const rankMap = rankAuthors(db.items, ranks());
      const pool = String(args?.author ?? '').trim();

      let picked;
      let upMisses = 0;
      if (pool) {
        const matched = db.byAuthor(pool);
        if (!matched.length) {
          const guess = db.authors().filter(([a]) => a.includes(pool)).slice(0, 5);
          const hint = guess.length
            ? `，你是想找：${guess.map(([a]) => a).join('、')}？`
            : '';
          return { content: `没有作者叫「${pool}」的语录${hint}`, isError: true };
        }
        // 原版 UP 池：默认 35% 概率强制命中，其余落空就普通抽。
        // 命中率做成配置项 upPercent——原版写死 35，群友容易以为指定作者就该必出。
        const upPercent = Math.min(100, Math.max(0, Number(c.upPercent ?? 35)));
        if (Math.random() * 100 <= upPercent) {
          picked = Array.from({ length: count }, () => pickRandom(matched));
        } else {
          upMisses = 1;
          picked = Array.from({ length: count }, () => pickRandom(db.items));
        }
      } else {
        picked = Array.from({ length: count }, () => pickRandom(db.items));
      }

      if (!picked || !picked.length) {
        return { content: '抽卡失败，请重试', isError: true };
      }

      touchCooldown(qq);
      for (const item of picked) {
        const info = rankMap.get(String(item.author));
        bumpStat(qq, info?.rank ?? 'N');
      }

      const lines = picked.map((item) => {
        const info = rankMap.get(String(item.author));
        return formatItem(item, info ? `${info.rank}卡` : '');
      });

      let text = lines.join('\n');
      if (upMisses) text = `这次没抽到「${pool}」，走了普通池（再抽一次就好）：\n${text}`;
      if (count > 1) text += `\n—— 共 ${count} 抽`;

      log('抽卡 %d 条，用户 %s，UP=%s', count, qq || '?', pool || '无');
      // content 是给模型看的资料，实际发群由模型经 send_message 完成
      return { content: text };
    }
  };
}

// ── 工具：按 id 查看 ───────────────────────────────────────────────────

function makeByIdTool() {
  return {
    id: 'get-by-id',
    name: '按编号查语录',
    description: '按编号精确查一条语录，编号形如 g12 或 12。群友说"查语录 g12""g12 是啥"时用。',
    category: 'query',
    icon: '🔎',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '语录编号，可带 g 前缀，如 g12 或 12' }
      },
      required: ['id']
    },
    async execute(_ctx, args) {
      const raw = String(args?.id ?? '').trim();
      if (!/^g?\d+$/i.test(raw)) {
        return { content: '编号格式不对，应该是 g12 或 12 这样的数字', isError: true };
      }
      const db = store();
      const loaded = db.load();
      if (!loaded.ok) return { content: loaded.error, isError: true };

      const item = db.byId(raw);
      if (!item) return { content: `没有编号 ${raw} 的语录（当前共 ${db.size} 条）`, isError: true };

      const info = rankAuthors(db.items, ranks()).get(String(item.author));
      return { content: formatItem(item, info ? `${info.rank}卡` : '') };
    }
  };
}

// ── 工具：关键词搜索 ───────────────────────────────────────────────────

function makeSearchTool() {
  return {
    id: 'search',
    name: '搜索语录',
    description: '按关键词模糊搜索语录内容、作者或投稿人。群友说"有没有说 XX 的语录""找找 XX 的语录"时用。',
    category: 'query',
    icon: '🔍',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '要搜的关键词' },
        limit: { type: 'number', description: '最多返回几条，1~10，默认 5' }
      },
      required: ['keyword']
    },
    async execute(_ctx, args) {
      const kw = String(args?.keyword ?? '').trim();
      if (!kw) return { content: '要给个关键词才搜得到', isError: true };
      const limit = Math.min(10, Math.max(1, Math.round(Number(args?.limit) || 5)));

      const db = store();
      const loaded = db.load();
      if (!loaded.ok) return { content: loaded.error, isError: true };

      const hits = db.search(kw, limit);
      if (!hits.length) return { content: `没搜到含「${kw}」的语录（当前共 ${db.size} 条）` };

      const rankMap = rankAuthors(db.items, ranks());
      const lines = hits.map((item) => {
        const info = rankMap.get(String(item.author));
        return formatItem(item, info ? `${info.rank}卡` : '');
      });
      return { content: `含「${kw}」的语录：\n${lines.join('\n')}` };
    }
  };
}

// ── 工具：统计 ─────────────────────────────────────────────────────────

function makeStatsTool() {
  return {
    id: 'stats',
    name: '语录统计',
    description: '看抽卡统计：库容量、作者分布、稀有度分布，或某个人抽到了多少张。'
      + '群友说"语录统计""我抽了多少""谁最非"时用。',
    category: 'query',
    icon: '📊',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: '统计范围：pool=语录库概况，me=我自己，all=全群累计',
          enum: ['pool', 'me', 'all']
        }
      },
      required: []
    },
    async execute(ctx, args) {
      const scope = String(args?.scope ?? 'pool');
      const db = store();

      if (scope === 'pool') {
        const loaded = db.load();
        if (!loaded.ok) return { content: loaded.error, isError: true };
        if (!db.size) return { content: '语录库是空的' };

        const rankMap = rankAuthors(db.items, ranks());
        const byRank = { N: 0, R: 0, SR: 0, SSR: 0 };
        for (const [, info] of rankMap) byRank[info.rank] += info.count;

        const top = db.authors().slice(0, 8)
          .map(([a, n]) => `  ${a}：${n} 条（${rankMap.get(a)?.rank ?? 'N'}）`)
          .join('\n');
        return {
          content: `语录库概况
总条数：${db.size}
作者数：${rankMap.size}
稀有度分布：N ${byRank.N} / R ${byRank.R} / SR ${byRank.SR} / SSR ${byRank.SSR}
条目最多的作者：
${top}`
        };
      }

      const s = loadStats();
      if (scope === 'me') {
        const qq = senderIdOf(ctx);
        const u = s.users[qq];
        if (!u) return { content: '你还没抽过语录' };
        return {
          content: `你一共抽了 ${u.all || 0} 次
N ${u.N || 0} / R ${u.R || 0} / SR ${u.SR || 0} / SSR ${u.SSR || 0}`
        };
      }

      const ranked = Object.entries(s.users)
        .sort((a, b) => (b[1].all || 0) - (a[1].all || 0))
        .slice(0, 8)
        .map(([qq, u], i) => `  ${i + 1}. ${qq}：${u.all || 0} 次（SSR ${u.SSR || 0}）`)
        .join('\n');
      return {
        content: `累计抽卡 ${s.total.all || 0} 次
N ${s.total.N || 0} / R ${s.total.R || 0} / SR ${s.total.SR || 0} / SSR ${s.total.SSR || 0}
抽得最多的：
${ranked || '  还没有人抽过'}`
      };
    }
  };
}

// ── 工具：投稿 ─────────────────────────────────────────────────────────

function makeUploadTool() {
  return {
    id: 'upload',
    name: '投稿语录',
    description: '往语录库里新增一条。只有群主/管理员或白名单能用。'
      + '群友说"投稿语录""收录这句"并给出内容和作者时用。'
      + '如果他是【引用/回复】了某条消息再投稿，就不用传 msg 和 author——'
      + '不传就自动用被引用的那句话当正文、被引用的人当作者。',
    category: 'media',
    icon: '📥',
    parameters: {
      type: 'object',
      properties: {
        msg: { type: 'string', description: '语录正文。引用某条消息投稿时可省略，会用被引用的内容' },
        author: { type: 'string', description: '说话人（作者）。引用投稿时可省略，会用被引用人' },
        uploader: { type: 'string', description: '投稿来源/投稿人备注，可不填' }
      },
      required: []
    },
    async execute(ctx, args) {
      // 引用投稿：消息里带了引用块，且没显式给正文/作者时，用被引用的内容和人
      const quoted = quotedOf(ctx);
      const msgIn = String(args?.msg ?? '').trim();
      const authorIn = String(args?.author ?? '').trim();
      const msg = msgIn || quoted?.text || '';
      const author = authorIn || quoted?.author || '';
      if (!msg) {
        return {
          content: quoted === null
            ? '要给语录正文才能投稿（或者在群里引用那句话再投稿，就不用打字）'
            : '被引用的消息里没有正文，换成引用文字消息试试',
          isError: true
        };
      }
      if (!author) return { content: '要指明这句话是谁说的（author），或者引用他说的那条消息', isError: true };
      if (msg.length > 500) return { content: '语录太长了，500 字以内', isError: true };

      const c = cfg();
      const perm = await checkPermission(ctx, { whitelist: parseWhitelist(c.adminQq), qq: senderIdOf(ctx) });
      if (!perm.ok) return { content: perm.reason || '没有投稿权限', isError: true };

      const db = store();
      const loaded = db.load();
      if (!loaded.ok && !/不存在/.test(loaded.error)) {
        return { content: loaded.error, isError: true };
      }

      const dup = db.items.find((x) => x.msg === msg && String(x.author) === author);
      if (dup) return { content: `这条已经收过了，编号 g${dup.id}` };

      try {
        const item = db.append({ msg, author, uploader: String(args?.uploader ?? '').trim() || null });
        log('投稿成功 g%s，%s', item.id, author);
        return { content: `已收录：〔g${item.id}〕 ${item.msg} | ${item.author}\n用「还原」可以撤销这次投稿` };
      } catch (error) {
        return { content: `写入失败：${error?.message ?? error}`, isError: true };
      }
    }
  };
}

// ── 工具：撤回单条 ─────────────────────────────────────────────────────

function makeRevertTool() {
  return {
    id: 'revert',
    name: '撤回语录',
    description: '按编号删掉一条语录。只有群主/管理员或白名单能用。不可撤销（可用"还原"恢复上一次写入前）。',
    category: 'media',
    icon: '🗑️',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要删的语录编号，如 g12 或 12' }
      },
      required: ['id']
    },
    async execute(ctx, args) {
      const raw = String(args?.id ?? '').trim();
      if (!/^g?\d+$/i.test(raw)) {
        return { content: '编号格式不对，应该是 g12 或 12 这样的数字', isError: true };
      }

      const c = cfg();
      const perm = await checkPermission(ctx, { whitelist: parseWhitelist(c.adminQq), qq: senderIdOf(ctx) });
      if (!perm.ok) return { content: perm.reason || '没有撤回权限', isError: true };

      const db = store();
      const loaded = db.load();
      if (!loaded.ok) return { content: loaded.error, isError: true };

      const removed = db.remove(raw);
      if (!removed) return { content: `没有编号 ${raw} 的语录`, isError: true };
      log('撤回 g%s（%s）', removed.id, removed.author);
      return { content: `已撤回 〔g${removed.id}〕 ${removed.msg}\n要反悔的话，让管理员说「还原」` };
    }
  };
}

// ── 工具：还原 ─────────────────────────────────────────────────────────

function makeRestoreTool() {
  return {
    id: 'restore',
    name: '还原语录库',
    description: '把语录库回滚到上一次写入（投稿或撤回）之前的状态。只有群主/管理员或白名单能用。'
      + '群友说"还原语录""撤销上次操作"时用。',
    category: 'media',
    icon: '↩️',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(ctx) {
      const c = cfg();
      const perm = await checkPermission(ctx, { whitelist: parseWhitelist(c.adminQq), qq: senderIdOf(ctx) });
      if (!perm.ok) return { content: perm.reason || '没有还原权限', isError: true };

      const db = store();
      const result = db.restore();
      if (!result.ok) return { content: result.error, isError: true };
      log('还原成功，现在 %d 条', result.count);
      return { content: `已还原，语录库现在是 ${result.count} 条` };
    }
  };
}

// ── 能力（给别的技能用）────────────────────────────────────────────────

export const providers = {
  'quotations.random': ({ count = 1, author = '' } = {}) => {
    const db = store();
    const loaded = db.load();
    if (!loaded.ok || !db.size) return [];
    const n = Math.min(50, Math.max(1, Math.round(Number(count) || 1)));
    const pool = author ? db.byAuthor(author) : db.items;
    const src = pool.length ? pool : db.items;
    const rankMap = rankAuthors(db.items, ranks());
    return Array.from({ length: n }, () => {
      const item = pickRandom(src);
      const info = rankMap.get(String(item.author));
      return { ...item, rank: info?.rank ?? 'N' };
    });
  }
};

/**
 * 恒为 true，刻意不在这里检查语料是否存在。
 *
 * manager.js:187-199 里 available() 返回 false 会导致整个技能 UNAVAILABLE、
 * 工具**整体不注册**，而 availableReason 一直是空串（plugin-loader.js:432），
 * 界面只会显示"依赖不满足"——用户既看不到具体原因，也拿不到任何工具去问。
 * 语料路径填错属于配置问题，工具执行时报"语录库不存在：<绝对路径>"才可操作。
 */
export function available() {
  return true;
}
