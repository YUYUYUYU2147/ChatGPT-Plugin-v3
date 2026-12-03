# 粘贴导入同时接 MCP 服务器与上下文注入条目

Status: done（2026-11-08：三张 ticket 完成，`test:entryImport` 46 例 + 保存链路 10 例全绿，`npm run check` EXIT=0；面板视觉渲染未在真实宿主点验）

## Problem Statement

锅巴面板上的「粘贴导入 MCP 服务器」只认 `mcpServers` 片段。但接一个外部服务时，用户手里常常同时有「MCP 服务器」和「上下文注入条目」两段配置：前者提供工具，后者每轮把该服务的内容注入 system。现在把 `{"hookServers": [...]}` 粘进去，会被当成一条名为 `hookServers` 的服务器而报错；想接注入条目只能回到表格里手工填六个字段（url、请求头、超时、截断上限、注入时机……），而这几项的默认值与合法值只有看代码才知道。

## Solution

把那个输入框扩成两类条目共用的一站式搬运通道，label 简化为「粘贴导入」：

- 顶层有 `mcpServers` 就并入「MCP 服务器配置」表，有 `hookServers` 就并入「上下文注入条目」表，两者都有就一次导完（注入条目可以用 `server` 引用同批导入的服务器）
- 裸对象仍按 MCP 服务器处理（保住既有行为），裸数组按注入条目处理
- 与已有条目冲突时一律不覆盖、直接报错并点名，整次保存不落地
- 插件不认识的键不阻断保存，但在成功提示里列出来，避免凭据被静默丢掉
- 保存成功后输入框自动清空，导入结果当场显示在下方表格里

## User Stories

1. 作为 Bot 主人，我想把文档里给出的 `{"mcpServers": {...}}` 片段整段粘进来，让它自动变成「MCP 服务器配置」里的若干行，不用逐个字段手填
2. 作为 Bot 主人，我想把 `{"hookServers": [...]}` 片段整段粘进来，让它自动变成「上下文注入条目」里的若干行
3. 作为 Bot 主人，我想一次粘贴就同时导入两类条目，不用分两次保存
4. 作为 Bot 主人，我想让注入条目用 `server` 引用同一次粘贴里带进来的 MCP 服务器，不用把地址写两遍
5. 作为 Bot 主人，我想粘一份不带 `mcpServers` 外壳的裸服务器映射（`{"box": {...}}`），它照样能被识别
6. 作为 Bot 主人，我想粘一份裸数组（`[{...}]`），它被当成注入条目列表
7. 作为 Bot 主人，我想在粘贴了与现有服务器重名的条目时收到明确报错并看到是哪个名字，而不是旧条目被悄悄覆盖
8. 作为 Bot 主人，我想在粘贴了与现有注入条目同地址的条目时收到明确报错并看到是哪个地址，而不是同一段内容被注入两遍
9. 作为 Bot 主人，我想在 `server` 引用写错名字时立刻被点名，而不是等到运行时日志里出现一行 warn、注入永远是空
10. 作为 Bot 主人，我想让注入条目的可选字段按面板默认值生效（不写 `timeout` 就 3000ms、不写 `maxChars` 就 10000、不写 `when` 就每轮）
11. 作为 Bot 主人，我想让写错的字段（`when` 不是 turn/session、`timeout` 非正数、`headers` 不是键值对象、`url` 与 `server` 都没填）在导入时就被拒绝并说明是第几条
12. 作为 Bot 主人，我想让粘贴内容里的未知键（如文档带的 `path`）不阻断保存，但在成功提示里列出来，好知道它没被用上
13. 作为 Bot 主人，我想在导入失败时看到整次保存失败、配置一个字节都没变，因此可以放心改完再贴一次
14. 作为 Bot 主人，我想在导入成功后看到「导入了哪些服务器、几条注入条目」，作为唯一的确认反馈
15. 作为 Bot 主人，我想让导入框在保存成功后自动清空，不需要手动删掉上次贴的内容
16. 作为 Bot 主人，我想让导入不擅自打开「通用 MCP 协议」或「启用上下文注入」开关——开关是我的决定，文案里提示我该开哪个就够
17. 作为 Bot 主人，我想在只粘贴注入条目时，已删光的 MCP 服务器表不会按旧配置复活
18. 作为 Bot 主人，我想让粘贴内容过大（超过 64KB）时直接报错，避免把几 MB 内容误写进每次启动都要读的配置文件
19. 作为维护者，我想让「瞬时 UI 字段」的边界在配置指南里写清，下一个人不会把它当成遗漏去补成持久化键

## Implementation Decisions

**唯一新接缝：`utils/entryImport.js`（纯函数，不 import 宿主、不读 Config）**

- `importEntries(existingRows, text)`，`existingRows` 形如 `{ mcpServers?: 行数组, hookServers?: 行数组 }`。
- 返回值只包含**粘贴里确实出现**的段：`{ mcpServers?: 行数组, hookServers?: 行数组, importedMcpServers: string[], importedHookCount: number, ignoredKeys: string[] }`。
- 空白输入返回空对象，不视为错误，不产生任何副作用。
- 超过 65536 字符抛错（上界从 `mcpServersGuoba` 迁来，改由本模块统一守）。
- 形状分发表：

| 粘贴形状 | 归属 |
| --- | --- |
| 顶层对象含 `mcpServers`（值须为对象） | MCP 服务器 |
| 顶层对象含 `hookServers`（值须为数组） | 上下文注入条目 |
| 两者都有 | 一起导，注入条目的 `server` 引用可指向同批导入的服务器 |
| 顶层对象不含这两个键（裸映射） | MCP 服务器（既有行为） |
| 顶层为数组 | 上下文注入条目 |
| 其它（标量、`null`） | 报错 |

- 两段都解析为空时抛「未解析到任何 MCP 服务器或上下文注入条目」。
- 任一段校验失败即整体抛错，不产生半截导入。

**两个追加函数（各留在自己的模块）**

- `appendMcpServersImport(existingRows, servers)`：第二参从文本改为已解析的 `名字 → 条目` 映射；原有十条校验（重名、名字 trim、单服务器形状、`type` 合法、按最终类型校验必填与类型不匹配字段）逐条保留。新增 `ignoredKeys`：条目里不在 `name/type/url/command/args/env/headers/enabled/include/exclude` 之内的键。`env`/`headers` 另做键值卫生检查（见下）。
- `appendHookServersImport(existingRows, entries, { mcpServerNames })`：新增，返回 `{ rows, importedCount, ignoredKeys }`。
  - 每条必须是普通对象；`url` 与 `server`（trim 后）至少一个；落表前一并 trim，`when` 补上默认值 —— 判重用的是 trim 后的值，落表若用原值，面板里会显示成另一个样子。
  - `server` 引用必须落在 `mcpServerNames`（现有 MCP 行名 ∪ 同批导入的服务器名）里。
  - `when` 缺省 `turn`，写了必须是 `turn`/`session`。
  - `timeout`/`maxChars` 写了必须是正数，且**只认数字与数字字符串**（`Number(true) === 1`、`Number([5]) === 5`，布尔与数组会静默变成 1ms / 1 字符）；不写就不落键，交给运行期默认（3000ms / 10000 字符）。
  - `headers` 写了必须是键值对象。
  - 重复判定：`url` 与 `server` 两个身份**都**参与（同时填写时任一命中即报错）。只按 url 比会放过「同一个 server 引用、url 不同」的条目，同一段内容照样注入两遍。
  - 未知键（不在 `enabled/url/server/headers/timeout/maxChars/when` 内）进 `ignoredKeys`，不阻断。
  - 通过校验后用既有的 `formatHookServersForGuoba` 生成面板行，保证与 `getConfigData()` 的显示形态一致。
- **键值卫生检查（`utils/guobaKeyValue.js`，两侧共用）**：`KEY=value` 是面板的存储形态，保存时会按第一个 `=` 二次解析。因此空键丢弃，键含 `=`、键或值含换行直接报错——否则 `{"A=B": "v"}` 会被静默改写成 `A → "B=v"`，含换行的一条头会被拆成两条。MCP 侧检查 `env`（stdio）与 `headers`（http/sse），注入条目检查 `headers`。
- 错误文案沿用「第 N 条」定位（MCP 侧是「条目 "名字"」），两者都在导入期就点名，不留到序列化。

**顶层多余键**：把整段 `config.json` 粘进来时，`enableMcp` 之类同样进 `ignoredKeys`，不当成「已导入」的一部分；裸映射的键是服务器名，不算未知键。

**锅巴面板（`guoba.support.js`）**

- 字段键由 `mcpServersImport` 改为 `entriesImport`，label「粘贴导入」，位置不动（MCP 表格之后、`enableHooks` 之前）；输入框从 6 行放到 8 行，placeholder 同时给出两种形状。
- `bottomHelpMessage` 必须写到：支持 MCP 服务器与上下文注入条目两类片段（给两种形状示例）；可一次粘两者；保存后并入对应表格并清空本框；服务器重名、注入条目同址都不覆盖、直接报错；需开启对应开关；修改后重启生效。
- `getConfigData()`：`configObj.entriesImport = ''` —— 清空的唯一机制（保存成功后前端重新拉配置回填表单）。
- `setConfigData()`：主循环之前预扫。基底优先取 `data.mcpServers` / `data.hookServers` 行数组，缺失才回退到从 `candidate` 格式化；**只把粘贴里出现的段写回**（否则删光服务器行后只贴注入条目会把旧服务器复活）。失败 `Result.error`，整次保存不落地。主循环遇到该键 `continue`，不落盘。
- 成功提示：`保存成功~（已导入 MCP 服务器：box；注入条目 2 条；已忽略未知键：path）`，各段按有无拼接，全无时维持 `保存成功~`。
- 不触碰 `enableMcp` / `enableHooks`。

**取舍（已与需求方确认）**

- 重名/同址一律报错而非覆盖：粘贴是「加一条」的语义，覆盖会连手调过的工具白名单、`when` 一起冲掉，而用户看不到表格里的旧值。
- 未知键丢弃但不阻断，且在提示里点名：静默丢弃凭据类字段是上一轮 `Authorization` 事件的实际形态。
- 顶层 `Authorization` 不自动转进 `headers`（上一轮需求方明确三种方案都不选）。

## Testing Decisions

- **只测外部行为**：`importEntries` 的输入输出、以及真实 `setConfigData` 落盘结果与 `getConfigData()` 回填值；不测内部辅助函数的中间形态。
- **纯函数层**：扩在重命名后的 `test/entryImport.test.mjs`。覆盖五种粘贴形状、两段混合、两段皆空、非法 JSON、超出上限、`hookServers` 非数组、注入条目的每条校验（缺 url/server、引用不存在、引用同批服务器、`when` 非法、`timeout`/`maxChars` 非正数、`headers` 非对象、同址重复、本批内同址、未知键）、MCP 侧原有全部断言回归、空白输入无副作用。
- **保存链路层**：扩在重命名后的 `test/entryImportSave.test.mjs`，复用 `test/configBaseUrl.test.js` 那套子进程桩（mock 语音依赖、cwd 指临时目录、`Result` 换返回对象替身），驱动真实 `setConfigData` / `getConfigData`。覆盖：注入条目写进 `config.json` 的 `hookServers` 且面板读得回、`entriesImport` 不落盘且回空串、只贴注入条目时不复活已删的服务器行、混合一次导入、注入条目同址重复时配置文件不变。
- 测试脚本改名 `test:entryImport`，并接进 `npm run check`（本仓不上 CI，`check` 是唯一门禁；`test/lint.check.mjs` 规则 3/4/5 会直接报错）。
- 面板的**视觉**渲染（输入框高度、placeholder 换行、字段顺序）不做自动化，交付说明里如实标注。

## Out of Scope

- 顶层 `Authorization` 自动并进 `headers`（需求方明确不选任何方案）
- 导入时覆盖已有条目、按地址「更新」已有条目
- 注入条目的排序 UI（导入一律追加末尾；顺序即注入拼接顺序，要调就拖表格行）
- 配置热重载、旧配置迁移
- 锅巴面板的视觉/交互自动化测试

## Further Notes

- 前一轮（只导 MCP）的取舍与边界见 `.scratch/mcp-servers-import/spec.md`；本轮是它的范围扩展，不改原有十条 MCP 校验。
- 不写 ADR：瞬时 UI 字段「难以逆转」这一条不成立。
- 不新增 `GLOSSARY.md` 词条：「粘贴导入」是 UI 功能名，不是领域词汇；「上下文注入」词条已存在且语义未变。
