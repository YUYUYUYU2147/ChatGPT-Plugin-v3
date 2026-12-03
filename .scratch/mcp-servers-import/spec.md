# 锅巴面板粘贴导入 MCP 服务器

Status: done（2026-11-08：三张 ticket 全部完成，`npm run check` 全绿；面板交互未在真实宿主点验）

> 范围已扩展：本 spec 只覆盖「粘贴导入 MCP 服务器」。同一输入框后来改为同时支持上下文注入条目（`hookServers`），字段键也从 `mcpServersImport` 改为 `entriesImport`，见 `.scratch/entries-import/spec.md`。本文件描述的重名报错、未知键处理等规则仍有效，实现位置以新 spec 为准。

## Problem Statement

在锅巴里配置一个 MCP 服务器，用户得照着别人的文档把 `url` / `command` / `args` / `env` / `headers` 一条条抄进「MCP 服务器配置」这张 GSubForm 的各个小格子里。而全网的 MCP 客户端都以「一段 `mcpServers` JSON」的形式分发配置：

```json
{ "mcpServers": { "box": { "url": "https://mcp.box.simular.ai/mcp" } } }
```

复制来的东西没法直接用，只能人肉翻译成表格字段；抄错一个字段名的代价是重启后连接失败，而报错信息不会指出是面板填错了。用户要的是「整段贴进去，点保存，表格自己长出来」。

## Solution

在「MCP 服务器配置」的下一行加一个多行输入框「粘贴导入 MCP 服务器」。用户把整段 JSON（含外层大括号，也接受不带 `mcpServers` 外壳的裸映射）贴进去、点面板的保存：

- 解析成功 → 条目并入上方的服务器表格，保存提示里点名导入了哪几个，输入框自动清空，可以接着贴下一个。
- 与已有条目重名 → 不覆盖，直接弹窗报错并指出是哪个名字，整次保存不落地，输入框内容保留供修改。
- JSON 非法、条目值不是对象、内容超过 64KB → 同样弹窗报错，不做半截导入。

导入只是一次性搬运，输入框本身不留任何配置痕迹：刷新页面后它是空的，`config.json` 里也不会多出这个键。

## User Stories

1. 作为部署者，我想把从别人文档里复制的一整段 `mcpServers` JSON 贴进面板就完成配置，这样不用逐个字段抄进表格。
2. 作为部署者，我想在保存后立刻看到导入的服务器出现在上方的服务器表格里，这样不用重新进页面确认有没有生效。
3. 作为部署者，我想在保存成功的提示里看到这次导入了哪几个服务器名，这样贴了两条以上时能确认都进去了。
4. 作为部署者，我想在导入成功后输入框自动清空，这样我可以马上贴下一段，不用担心把上一段再提交一次。
5. 作为部署者，我想在刷新页面后看到这个输入框是空的，这样不会误以为上次贴的内容还待生效。
6. 作为部署者，我想在粘贴的服务器与已有条目重名时看到明确的报错并被告知是哪个名字，这样我能改名重试，而不是事后才发现两条配置互相覆盖。
7. 作为部署者，我想重名时导入整体取消、已有条目一个字符都不变，这样我不用担心粘贴会悄悄改掉手里调好的条目。
8. 作为部署者，我想在粘贴的 JSON 语法错误时看到报错，这样我能立刻发现少了个大括号或多了个逗号。
9. 作为部署者，我想在粘贴的条目值不是对象（例如把地址直接写成 `"box": "https://…"`）时被告知正确结构长什么样，这样我能自己改对。
10. 作为部署者，我想在粘贴的是一次性的单服务器对象（没有名字）时被明确拒绝并提示要自己加名字，这样我不会拿到一个自己没起过、事后认不出来的服务器名。
11. 作为部署者，我想粘贴只写了 `url`、没写 `type` 的条目时按 Streamable HTTP（`http`）导入，这样符合当前 MCP 生态的约定、一次就能连上，而不是被当成旧版 SSE 后连接失败。
12. 作为部署者，我想粘贴里显式写了 `type` 时以我写的为准，这样我能导入旧的 SSE 服务器或 stdio 服务器。
13. 作为部署者，我想粘贴 stdio 服务器的 `args` 数组和 `env` 对象时正确落成表格里的「参数」「环境变量」多行文本，这样我不用自己拆行。
14. 作为部署者，我想粘贴 http/sse 服务器的 `headers` 时正确落成表格里的「请求头」多行文本，这样鉴权头不用重填。
15. 作为部署者，我想一次粘贴多个服务器时全部导入，且新条目按粘贴顺序追加在现有条目之后，这样表格顺序可预期。
16. 作为部署者，我想粘贴内容里带了 MCP 客户端自己的其它键（如 `alwaysAllow`）时不因此报错，只取本插件认识的字段，这样别人文档里的片段不用先删减。
17. 作为部署者，我想粘贴超过 64KB 的内容时被拒绝并被告知原因，这样不会有一段来路不明的大文本被写进每次启动都要读的配置文件。
18. 作为部署者，我想导入失败时输入框内容原样保留，这样我改一个字符就能重试，不用重新复制。
19. 作为部署者和维护者，我想这个输入框在配置文件里不留键，这样 `config.json` 不会被一次性的 UI 状态污染。
20. 作为后续维护者，我想在配置指南里看到「这是瞬时 UI 字段，不要按面板三处同步规则把它补成持久化键」，这样我不会在一次「补全漏字段」的整理里改坏它。
21. 作为后续维护者，我想合并逻辑是一个不依赖锅巴与宿主的纯函数，这样我能用 node:test 直接钉住重名、推断、上限这些边界。

## Implementation Decisions

**模块划分（两个模块，一条新接缝）**

- `utils/mcpServersGuoba.js`（已有「JSON ↔ 面板行」双向转换的两个函数）：新增 `appendMcpServersImport(existingRows, importText)` → `{ rows, imported }`。这是本次唯一的新接缝，纯函数，不 import 宿主、不读 Config。
- `guoba.support.js`：schema 增字段、`getConfigData()` 回空串、`setConfigData()` 保存前置预扫。

**`formatMcpServersForGuoba` 增加具名选项 `urlType`**（默认沿用既有兜底 `sse`，现有调用方行为不变）：只用于缺 `type` 且有 `url` 时的推断。导入路径传 `'http'`。

理由：MCP 生态里 `url` 不带 `type` 的片段约定是 Streamable HTTP（SSE 需显式声明 `type: "sse"`）。既有的 `sse` 兜底发生在两处——缺 `type` 的存量配置在面板上的显示（`formatMcpServersForGuoba`），以及保存无 `type` 行时（`stringifyMcpServersFromGuoba`）——它们是给存量配置用的，改掉会让存量配置在下次保存时被悄悄改写成 `http`。所以只让新粘贴的外部片段取 `http`。

**追加契约（`appendMcpServersImport`）**

函数名用「追加」而非「合并」：它从不覆盖，语义错位会诱导后来者把它改成覆盖。

- 空白输入：返回现有行，`imported` 为空，不视为错误。
- 超过 65536 字符：抛错「导入内容过大」。
- 解析复用 `parseMcpServersConfig(text, true)`：同时接受 `{ "mcpServers": {…} }` 与裸 `{ "box": {…} }`；解析器自身的英文报错外面补一层中文定位。
- 解析结果为「整段单服务器对象」（所有键都是服务器字段名，含 `name`）→ 抛错提示要自己加名字作为键。
- 条目名按 trim 后判空、判重（粘贴里带空格的键不得绕开重名检查），并以其 trim 后的形态落进配置。
- 逐个条目校验，任一不合法即整批取消并点名该条目：
  - 值为普通对象；
  - `type` 若写了必须是 stdio/http/sse；
  - **按最终类型**（显式 `type`，否则与 `formatMcpServersForGuoba` 同一套推断）校验必填字段：stdio 必须有 `command`，http/sse 必须有 `url`；
  - 与最终类型不匹配的已知字段直接拒绝（stdio 带 `headers`、http/sse 带 `args`/`env`），否则它会显示在面板里、保存时被序列化静默丢弃。
- 任一名字与现有行 `name`（trim 后）或同批前序条目重名 → 抛错，点名该条目，整次导入取消（不做部分导入、不覆盖）。
- 无冲突 → 现有行在前、导入行按粘贴顺序追加。
- 条目字段映射复用 `formatMcpServersForGuoba`（`args`/`env`/`headers`/`include`/`exclude` 转多行文本，`enabled` 缺省为 true），未知键自然丢弃。

**面板字段契约**

- 字段名 `mcpServersImport`，`InputTextArea`，位置在 `mcpServers` 的 GSubForm 之后、`enableHooks` 之前。
- 该字段是**瞬时 UI 字段**：不进 `defaultConfig`、不写盘。`getConfigData()` 恒返回 `''`（这是清空的唯一机制：保存成功后前端会重新拉配置并回填表单）；`setConfigData()` 主循环遇到该键直接跳过。
- `setConfigData()` 在主循环**之前**处理导入，并把结果直接写回 `data.mcpServers`，让后续沿用既有的 `stringifyMcpServersFromGuoba` 序列化。不依赖 `Object.entries` 的字段顺序——字段在面板里换位置就会失效。
- 表单里没有 `mcpServers` 行数组时（`data.mcpServers` 非数组），以当前已保存的服务器作为合并基底，避免丢行。
- 导入失败返回 `Result.error('MCP 服务器导入失败: …')`，整次保存不落地：前端弹错误框，输入框内容保留。
- 导入成功时把成功提示改成点名式（`保存成功~（已导入 MCP 服务器：box、foo）`），未导入时维持原文案。
- 不自动开启「通用 MCP 协议」开关，也不自动补 `headers`；两者只在字段说明里提示。

**为什么不做「单服务器自动命名」**：自动生成的名字用户没起过，事后在表格里认不出来，也难在会话里引用；报错让他加个键更省事。

## Testing Decisions

- 好测试的标准：只断言这个接缝对外可见的行为（返回的行、抛出的错误），不碰内部实现；不测未触及的路径。
- 测什么：`appendMcpServersImport` 的边界——外层包裹与裸映射两种形状、缺 `type` 推断为 `http`、显式 `type` 优先、stdio 的 `args`/`env` 落成多行文本、http 的 `headers` 落成多行文本、重名抛错且点名（含带空格的键）、空白输入无副作用、非法 JSON 抛错带中文定位、整段单服务器对象报错、条目值非对象抛错、`type` 非法报错、缺 `url`/`command` 报错、超 64KB 抛错、追加顺序、`existingRows` 非数组不炸，以及不传 `urlType` 时仍推断 `sse`。
- 先例：`test/mcpHeaders.test.mjs`、`test/mcpToolFilter.test.mjs`——同一族纯函数工具的单测，都是 `node --test` 直跑、零宿主依赖。
- 面板接线（`guoba.support.js` 三处）由 `test/entryImportSave.test.mjs` 覆盖：与 `test/configBaseUrl.test.js` 同一套子进程桩（mock 语音依赖、cwd 指临时目录、`Result` 换返回对象的替身），驱动真实 `setConfigData` / `getConfigData`。钉四件事——条目写进 `config.json` 且面板读得回、导入框不落盘且回空串、重名与非法 JSON 走 `Result.error` 且文件不变、现有行在前新条目在后。
  - 修正记录：初版以「本仓没有面板测试、也不为它造桩」为由跳过，这个判断是错的——同族桩早就在 `test:config` 里（`configBaseUrl` / `botReplyWhitelist`），代价只是一次没读测试指南。
- 新测试文件必须挂进某个 `test:*` 脚本，且该脚本必须接进 `npm run check`（`test/lint.check.mjs` 的规则 3 与规则 5 会直接报错）。

## Out of Scope

- 不做「从面板导出反向生成可分享的 JSON 片段」。
- 不解读 `mcpServers` 之外的客户端配置键（如 `globalShortcut`、`inputs` 之类的多客户端配置格式）。
- 不自动完成 OAuth：本插件 MCP 客户端没有 OAuth 流程，像 box 这种走 OAuth 的服务器导入后仍需自行用「请求头」填 `Authorization=Bearer <个人 key>`。
- 不为导入加即时预览（只在保存时生效）。
- 不处理粘贴内容里的注释、尾随逗号等宽松 JSON（不引入 JSON5 依赖）。

## Further Notes

- 2026-11-08 查证：`https://mcp.box.simular.ai/mcp` 是 **Streamable HTTP**，不是 SSE。依据三条独立来源——Simular 官方文章写明「universal MCP server（JSON-RPC over Streamable HTTP with SSE streaming for remote clients）」、官方 Claude Code 命令为 `claude mcp add --transport http box …`、MCP registry 目录页标该端点为 Streamable HTTP。这正是「缺 `type` 取 `http`」的依据。
- 本仓不上 CI，「本地没跑」等于「没验证」；汇报必须写清实际跑过什么。

## Comments

### 2026-11-08 两轴评审与处置

规范轴与规格轴各自独立命中同一条**硬伤**：初版三处文档/注释/测试把 sse 兜底说成「面板手工新增行的默认」，实际 GSubForm 的 `type` 字段 `defaultValue: 'stdio'`，`sse` 兜底发生在「显示存量无 `type` 配置」与「保存无 `type` 行」两处。这违反了 AGENTS.md「写跨位置全称断言前逐个打开核对」。已把 `sse` 兜底收敛成 `MCP_DEFAULT_URL_TYPE` 常量，并把配置指南、函数注释、测试标题全部改成准确归属。

其余处置：

- 函数改名 `mergeMcpServersImport` → `appendMcpServersImport`：原名字暗示覆盖语义，会诱导后来者「修正」成覆盖。
- 补三条导入期校验：`type` 不在 stdio/http/sse、`url` 与 `command` 都缺、条目名 trim 后为空。原实现会让这些配置通过导入、到序列化时才失败，且报错只有行号没有名字。
- 修 trim 不对称：粘贴里带空格的键原先能绕开重名检查，改用 trim 后的名字判重并落库。
- 非法 JSON 的英文解析报错外面补中文定位；整段粘单个服务器对象给专用提示（原先的通用示例会教人把 `url` 当成服务器名）。
- 未采纳：把「取哪份行数组作基底」的决策挪进纯函数（Feature Envy）。调用方手里才有 `data` / `candidate` 两套上下文，挪进去会让接缝多一个「行数组还是配置值」的歧义参数；保持函数只吃行数组。
- 未采纳：为 `rows: 6` 之外的组件属性做验证。锅巴面板只能在真实宿主点，本仓没有这类测试；已知风险是 `rows` 若不被 vTextarea 支持会被忽略（不影响功能）。

### 2026-11-08 第二轮两轴评审与处置

- **实伤（两轴同一条）**：初版只校验「`url` 与 `command` 至少有一个」，没按 `type` 分支——`{"type":"stdio","url":…}` 能通过导入，到序列化才报 `MCP row N: command is required for stdio`（只有行号没有名字），正是这轮校验想消灭的形态。已改为按最终类型（显式 `type` 或同一套推断）校验必填字段。
- **静默丢字段**：`http` 带 `args`/`env`、`stdio` 带 `headers` 导入后面板显示正常、写盘时被序列化丢掉。已改为导入期点名拒绝。只拦「已知但对当前类型无效」的字段，未知键（如 `alwaysAllow`）仍按 spec 丢弃。
- 单服务器形状判据补 `name`：`{"name":"box","url":…}` 原先落到「条目 "name" 必须是对象」，提示误导。
- `type` 下拉的选项文案是用户在工作区手改的（不属本次实现），本轮只把说明补准：原文「两个远程 MCP 中的 SSE 已经过时了」指代不清且丢了 http 的用途。
- 配置指南那条 bullet 从「复述实现决定」压回不变式 + 指向 spec，避免同一规则两处维护。
- 未采纳：非数组兜底无法区分「表单没给 mcpServers」与「用户删光所有行」。当前 GSubForm `multiple` 对空值返回 `[]`，`Array.isArray` 成立，不会复活已删行；要区分得让宿主传一个显式标记，代价大于收益。

### 2026-11-08 复盘（retro）后的环境修复

- **最大问题不是代码，是我判断错了「面板不可测」**：`test/configBaseUrl.test.js` 早在驱动 `supportGuoba().configInfo.setConfigData/getConfigData`，`test/botReplyWhitelist.test.mjs` 的头注释也写明了这套做法。漏读测试指南的代价是接线「盲着上线」，靠两轮评审才发现类型分支等缺陷。已补 `test/entryImportSave.test.mjs` 并入 `test:config`。
- 环境侧补了三条（改 `docs/agent-guides/configuration.md` 与 `AGENTS.md`）：锅巴保存链路可测的指针 + 面板前端 `savePluginConfigData` 的定位（省掉下次读 425KB minified 的考古）；「跨位置断言」规则扩大到「某个默认值 / 某处机制的行为」并要求把核对过的位置列进汇报；「开工许可」补上「用户直接调用实施类 skill 即视为许可」。
