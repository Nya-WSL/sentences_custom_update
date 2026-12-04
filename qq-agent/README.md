# 楠桐语录 · QQ Agent 技能

把原来跑在 zhenxun_bot 上的两个插件（`gay_quotations` 抽卡 + `scu_bot` 投稿）重写成
一个 QQ Agent 技能。**不是逐行移植**：nonebot2 的 `on_command`/`finish()`/`LevelUser`
在这里都不存在，发送、权限、持久化都换成 QQ Agent 自己的机制。

## 装法

1. 把 `skills/scu-quotations/` 整个目录拷到 QQ Agent 的 `skills/` 下
2. 在控制台「技能」页确认它是「生效中」
3. 在设置里填 **语录库 JSON 路径**（指向你的 `gay.json`）

> 也可以留空：默认读 `<数据目录>/scu-quotations/gay.json`。
> 数据目录 = `QQ_AGENT_DATA_DIR`，默认 `<QQ Agent 安装目录>/data`。

跑自检：`node test/scu-quotations.test.mjs`

## 工具

| 工具 | 触发说法 | 权限 |
|---|---|---|
| `draw` 抽语录 | 抽卡 / 来一条语录 / 十连 / 指定作者 | 所有人（可关私聊） |
| `get-by-id` 按编号查 | 查语录 g12 / g12 是啥 | 所有人 |
| `search` 搜索 | 有没有说 XX 的语录 | 所有人 |
| `stats` 统计 | 语录统计 / 我抽了多少 / 谁最非 | 所有人 |
| `upload` 投稿 | 投稿语录 / 收录这句 | 群主·管理员·白名单 |
| `revert` 撤回 | 撤回 g12 | 群主·管理员·白名单 |
| `restore` 还原 | 还原语录 / 撤销上次 | 群主·管理员·白名单 |

## 与原版的对应关系

**保留的语义**
- 等概率抽一条 → 按作者的条目占比定档（`<=2%` SSR、`<=10%` SR、`<=25%` R、其余 N）。
  作者越少越稀有，这是原版刻意的设计，没有改。
- UP 池 35% 强制命中指定作者，落空时按普通池抽并说明。
- 抽卡上限、冷却、投稿去重、`.bak` 备份 + 还原、`〔g{id}〕 {msg} | {author}` 格式。

**改掉的**
- `send_group_forward_msg` 合并转发 → 多抽时用一条多行文本（QQ Agent 的 `sender`
  没有转发节点封装）。**合并转发没了**，长抽会是一条长消息。
- `LevelUser.check_level` 等级权限 → OneBot `role`（owner/admin）+ 配置白名单。
- sqlite `hitokoto` 表 → `stats.json`（`{total, users}`）；语料仍是 JSON，字段不变。
- 图片投稿没做：原版把图存 `IMAGE_PATH/scu`，QQ Agent 没有对应图片目录约定，
  投稿目前只收文本。
- 年度报告、稀有度手动调整、字典/黑名单没做——这些是 zhenxun 特有的运营功能。

## 已知边界

- `role` 的取值（owner/admin/member）官方文档与源码都没有证据。代码同时认
  `owner` 和 `admin`，查不到身份时**拒绝**并提示可加白名单，不放行。
- 语料路径是相对配置，换机器要重填。
- 抽卡统计记 QQ 号，不记昵称。
