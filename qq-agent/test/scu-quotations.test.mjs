// 自检：不依赖 QQ Agent 运行时，用假的 api/ctx 直接跑核心逻辑。
// 跑法：node test/scu-quotations.test.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

// 必须在 import 业务模块之前设，否则会落到真实 data/
process.env.QQ_AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scu-quotations-test-'));

const { setup, providers } = await import('../skills/scu-quotations/index.js');
const { rankAuthors, Corpus } = await import('../skills/scu-quotations/lib/corpus.js');

// ── 造语料：3 个作者，数量刻意拉开以便验证稀有度 ──
const dataDir = path.join(process.env.QQ_AGENT_DATA_DIR, 'scu-quotations');
fs.mkdirSync(dataDir, { recursive: true });
const corpusPath = path.join(dataDir, 'gay.json');
const seed = [
  { id: '1', msg: '楠桐系挨撅专业被撅一班', author: '晨于曦Asahi', uploader: null, time: '' },
  { id: '2', msg: '救命我好想让晨宝打八小时三语联动轴啊', author: '晨于曦Asahi', uploader: null, time: '' },
  { id: '3', msg: '测试语录三', author: '路人甲', uploader: null, time: '' },
  { id: '4', msg: '测试语录四', author: '路人乙', uploader: 'b站某人', time: '' }
];
fs.writeFileSync(corpusPath, JSON.stringify(seed, null, 4), 'utf8');

// ── 假 api：收集注册的工具 ──
const tools = new Map();
const settings = { corpusFile: corpusPath, maxDraw: 50, cooldownSec: 0, ssrPercent: 2, srPercent: 10, rPercent: 25, adminQq: '9101', allowPrivate: true };
setup({
  config: () => settings,
  log: () => {},
  registerTool: (def) => {
    assert.ok(def?.id, '工具必须有 id');
    assert.ok(def.name && def.description, `${def.id} 缺 name/description`);
    assert.ok(def.parameters && def.execute, `${def.id} 缺 parameters/execute`);
    tools.set(def.id, def);
    return def.id;
  }
});

// ── 假 ctx ──
const sent = [];
const ctx = (over = {}) => ({
  chatKey: 'group:123456',
  kind: 'group',
  chatId: '123456',
  selfId: '999',
  session: { trigger: [{ senderId: '9101', senderName: '测试员' }] },
  sender: {
    sendTextBatch: async (_k, msgs) => { sent.push(msgs); return { sent: [], failed: [] }; }
  },
  onebot: {
    // 刻意只认 owner/admin，验证 ADMIN_ROLES
    call: async (action, params) => {
      if (action !== 'get_group_member_info') throw new Error(`unexpected action ${action}`);
      return params.user_id === 9101 ? { role: 'admin' } : { role: 'member' };
    }
  },
  ...over
});

let pass = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
};

console.log('\n[稀有度分档]');
check('8 个工具全部注册', () => assert.equal(tools.size, 8));
check('每个工具都有 category 和 icon，界面上才好看', () => {
  for (const [id, def] of tools) {
    assert.ok(def.category, `${id} 缺 category`);
    assert.ok(def.icon, `${id} 缺 icon`);
  }
});
check('工具 id 符合 registerTool 的命名规则', () => {
  for (const [id, def] of tools) {
    assert.equal(def.id, id);
    assert.match(id, /^[a-zA-Z0-9_-]{1,38}$/, `${id} 不合法`);
  }
});
check('作者占比决定档位：占比高的是 N，占比低的是 SSR', () => {
  const ranks = rankAuthors(seed, { ssr: 2, sr: 10, r: 25 });
  // 晨于曦Asahi 2/4 = 50% > 25% → N；路人甲 1/4 = 25% <= 25% → R
  assert.equal(ranks.get('晨于曦Asahi').rank, 'N');
  assert.equal(ranks.get('路人甲').rank, 'R');
});
check('占比计算与原版一致（两位小数截断）', () => {
  const ranks = rankAuthors(seed, {});
  assert.equal(ranks.get('晨于曦Asahi').pct, 50);
  assert.equal(ranks.get('路人甲').pct, 25);
});

console.log('\n[抽卡]');
await checkAsync('单抽返回一条，带编号与作者', async () => {
  const r = await tools.get('draw').execute(ctx(), {});
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /〔g\d+〕/);
});
// 回归：线上宿主版本的 ctx 没有 kind 字段，只有 chatKey。
// 之前按文档直接读 ctx.kind 判断群聊/私聊，结果群聊抽卡被当成私聊拒掉。
await checkAsync('宿主不给 ctx.kind 时，仍按 chatKey 认出这是群聊', async () => {
  const noKind = ctx();
  delete noKind.kind;
  const r = await tools.get('draw').execute(noKind, {});
  assert.ok(!r.isError, `不该被当成私聊拒绝：${r.content}`);
  assert.match(r.content, /〔g\d+〕/);
});
await checkAsync('私聊 + allowPrivate=false 仍然拒绝', async () => {
  settings.allowPrivate = false;
  try {
    const priv = ctx({ chatKey: 'private:9101', kind: 'private', chatId: '9101' });
    const r = await tools.get('draw').execute(priv, {});
    assert.ok(r.isError, '私聊该被拒');
    assert.match(r.content, /私聊不能抽卡/);
    // 同一个开关不能误伤群聊：群聊照抽
    const g = await tools.get('draw').execute(ctx(), {});
    assert.ok(!g.isError, `群聊不该被牵连：${g.content}`);
  } finally {
    settings.allowPrivate = true;
  }
});
await checkAsync('count 超过上限被截断到 maxDraw', async () => {
  const r = await tools.get('draw').execute(ctx(), { count: 999 });
  assert.match(r.content, /共 50 抽/);
});
await checkAsync('指定作者只从该作者抽（upPercent=100 必出）', async () => {
  settings.upPercent = 100;
  try {
    const r = await tools.get('draw').execute(ctx(), { author: '晨于曦Asahi' });
    assert.ok(!r.isError, r.content);
    assert.doesNotMatch(r.content, /路人/, `抽到了别的作者：${r.content}`);
    assert.match(r.content, /晨于曦Asahi/);
  } finally {
    settings.upPercent = 35;
  }
});
await checkAsync('upPercent=0 时必定走普通池，并给出提示', async () => {
  settings.upPercent = 0;
  try {
    const r = await tools.get('draw').execute(ctx(), { author: '晨于曦Asahi' });
    assert.ok(!r.isError, r.content);
    assert.match(r.content, /走了普通池/);
  } finally {
    settings.upPercent = 35;
  }
});
await checkAsync('作者不存在时报错并给建议', async () => {
  const r = await tools.get('draw').execute(ctx(), { author: '晨于曦' });
  assert.ok(r.isError);
  assert.match(r.content, /晨于曦Asahi/, '应给出相近作者名');
});
await checkAsync('冷却生效', async () => {
  // 用一个没抽过的 QQ，避免受前面用例留下的冷却状态影响
  const fresh = ctx({ session: { trigger: [{ senderId: '9301' }] } });
  settings.cooldownSec = 999;
  const first = await tools.get('draw').execute(fresh, {});
  assert.ok(!first.isError, first.content);
  const second = await tools.get('draw').execute(fresh, {});
  assert.ok(second.isError, '第二次应被冷却挡住');
  assert.match(second.content, /再等/);
  settings.cooldownSec = 0;
});

console.log('\n[帮助]');
await checkAsync('help 列出所有玩法', async () => {
  const r = await tools.get('help').execute(ctx());
  assert.ok(!r.isError);
  for (const kw of ['抽卡', '查语录', '语录统计', '投稿', '撤回', '还原']) {
    assert.ok(r.content.includes(kw), `帮助里应该提到「${kw}」`);
  }
});
await checkAsync('help 反映当前配置的上限与冷却，不是写死的', async () => {
  settings.maxDraw = 20;
  settings.cooldownSec = 30;
  const r = await tools.get('help').execute(ctx());
  assert.match(r.content, /上限 20 条/);
  assert.match(r.content, /30 秒冷却/);
  settings.maxDraw = 50;
  settings.cooldownSec = 0;
});
await checkAsync('冷却为 0 时不显示冷却提示', async () => {
  const r = await tools.get('help').execute(ctx());
  assert.ok(!r.content.includes('秒冷却'), '冷却关了就不该提');
});

console.log('\n[查询]');
await checkAsync('按 id 查（带 g 前缀）', async () => {
  const r = await tools.get('get-by-id').execute(ctx(), { id: 'g1' });
  assert.match(r.content, /挨撅专业/);
});
await checkAsync('id 不存在返回错误', async () => {
  const r = await tools.get('get-by-id').execute(ctx(), { id: 'g9999' });
  assert.ok(r.isError);
});
await checkAsync('id 格式非法被拒', async () => {
  const r = await tools.get('get-by-id').execute(ctx(), { id: 'abc' });
  assert.ok(r.isError);
});
await checkAsync('关键词搜索命中', async () => {
  const r = await tools.get('search').execute(ctx(), { keyword: '晨宝' });
  assert.match(r.content, /三语联动轴/);
});
await checkAsync('搜索无结果不报错', async () => {
  const r = await tools.get('search').execute(ctx(), { keyword: '不存在的关键词xyz' });
  assert.ok(!r.isError);
  assert.match(r.content, /没搜到/);
});

console.log('\n[统计]');
await checkAsync('pool 概况给出总条数与作者数', async () => {
  const r = await tools.get('stats').execute(ctx(), { scope: 'pool' });
  assert.match(r.content, /总条数：4/);
  assert.match(r.content, /作者数：3/);
});
await checkAsync('me 统计在抽过之后有数字', async () => {
  const r = await tools.get('stats').execute(ctx(), { scope: 'me' });
  assert.match(r.content, /一共抽了/);
});

console.log('\n[投稿与权限]');
await checkAsync('管理员可以投稿，id 自增', async () => {
  const r = await tools.get('upload').execute(ctx(), { msg: '新语录', author: '新人' });
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /g5/);
});
await checkAsync('非管理员被拒', async () => {
  const r = await tools.get('upload').execute(
    ctx({ session: { trigger: [{ senderId: '8008' }] } }),
    { msg: '偷投', author: '坏人' }
  );
  assert.ok(r.isError);
  assert.match(r.content, /群主或管理员|白名单/);
});
await checkAsync('重复投稿不重复写入', async () => {
  const r = await tools.get('upload').execute(ctx(), { msg: '新语录', author: '新人' });
  assert.ok(!r.isError);
  assert.match(r.content, /已经收过/);
});
await checkAsync('缺 author 被拒', async () => {
  const r = await tools.get('upload').execute(ctx({ session: { trigger: [{ senderId: '9101' }] } }), { msg: '只有内容' });
  assert.ok(r.isError);
});

// 引用投稿：宿主不把引用放 store 的 reply 字段，而是渲染进正文
// （onebot.js:472 → `[引用 名字(QQ:123)：内容]`），所以从触发消息文本里抠。
const quotedCtx = (text) => ctx({ session: { trigger: [{ senderId: '9101', text }] } });

await checkAsync('引用投稿：不传 msg/author，用被引用内容当正文、被引用人当作者', async () => {
  const r = await tools.get('upload').execute(
    quotedCtx('[引用 稻荷神的灵狐(QQ:123456)：被引用的这句话] 投稿'),
    {}
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /被引用的这句话/);
  assert.match(r.content, /稻荷神的灵狐/);
});
await checkAsync('引用投稿：没有 QQ 号的引用也能解析', async () => {
  const r = await tools.get('upload').execute(
    quotedCtx('[引用 六翼：只有名字没有QQ] 收一下'),
    {}
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /只有名字没有QQ/);
  assert.match(r.content, /六翼/);
});
await checkAsync('引用投稿：显式传参优先于引用', async () => {
  const r = await tools.get('upload').execute(
    quotedCtx('[引用 稻荷神的灵狐(QQ:123456)：被引用的这句话] 投稿'),
    { msg: '我手动写的正文', author: '手写作者' }
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /我手动写的正文/);
  assert.match(r.content, /手写作者/);
});
await checkAsync('引用取不到内容时给出可操作提示，而不是空正文入库', async () => {
  const r = await tools.get('upload').execute(quotedCtx('[引用消息] 投稿'), {});
  assert.ok(r.isError, '不该把空内容收进去');
  assert.match(r.content, /引用/);
});
await checkAsync('没有引用也没传正文时，提示可以靠引用投稿', async () => {
  const r = await tools.get('upload').execute(quotedCtx('随手一句没有引用'), {});
  assert.ok(r.isError);
  assert.match(r.content, /引用/);
});

console.log('\n[撤回与还原]');
await checkAsync('撤回按 id 删除', async () => {
  const r = await tools.get('revert').execute(ctx(), { id: 'g3' });
  assert.ok(!r.isError, r.content);
  const after = await tools.get('get-by-id').execute(ctx(), { id: 'g3' });
  assert.ok(after.isError, 'g3 应该已被删除');
});
await checkAsync('还原把删掉的恢复回来', async () => {
  const r = await tools.get('restore').execute(ctx());
  assert.ok(!r.isError, r.content);
  const after = await tools.get('get-by-id').execute(ctx(), { id: 'g3' });
  assert.ok(!after.isError, 'g3 应该已恢复');
});
await checkAsync('没有备份时还原给出明确错误', async () => {
  fs.rmSync(`${corpusPath}.bak`, { force: true });
  const r = await tools.get('restore').execute(ctx());
  assert.ok(r.isError);
  assert.match(r.content, /没有可还原的备份/);
});

console.log('\n[配置错误]');
await checkAsync('语料路径填错时报错里带绝对路径，而不是静默失效', async () => {
  settings.corpusFile = path.join(process.env.QQ_AGENT_DATA_DIR, 'nope', 'missing.json');
  const r = await tools.get('draw').execute(ctx(), {});
  assert.ok(r.isError);
  assert.match(r.content, /语录库不存在/);
  assert.ok(r.content.includes('missing.json'), '错误信息要带具体路径，否则用户不知道去哪改');
  settings.corpusFile = corpusPath;
});
await checkAsync('available() 恒为真，语料缺失也不该让技能整体掉线', async () => {
  settings.corpusFile = '';
  const m = await import('../skills/scu-quotations/index.js');
  assert.equal(m.available(), true, '返回 false 会让工具整体不注册，用户连报错都看不到');
  settings.corpusFile = corpusPath;
});

console.log('\n[持久化]');
check('投稿后语料文件是合法 JSON', () => {
  const raw = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  assert.ok(Array.isArray(raw));
  assert.ok(raw.length >= 4);
});
check('统计文件写在数据目录，不在技能目录', () => {
  const statsPath = path.join(dataDir, 'stats.json');
  assert.ok(fs.existsSync(statsPath), 'stats.json 应该存在');
  assert.ok(!fs.existsSync(path.join(import.meta.dirname, '..', 'skills', 'scu-quotations', 'stats.json')));
});

console.log('\n[能力]');
check('quotations.random 返回指定条数', () => {
  const list = providers['quotations.random']({ count: 3 });
  assert.equal(list.length, 3);
  assert.ok(list.every((x) => x.msg && x.rank));
});
check('quotations.random 指定作者时只返回该作者', () => {
  const list = providers['quotations.random']({ count: 5, author: '路人乙' });
  assert.ok(list.length > 0);
  assert.ok(list.every((x) => x.author === '路人乙'));
});

console.log(`\n通过 ${pass} 项`);
