# Gemini 回复通道协议 规格

Status: done

## Problem Statement

在 `chatgpt-plugin` 的 Gemini 模式下使用长篇角色设定与双模式对话（日常聊天 + 详细描写/成年亲密场景）时，直接以普通文本方式向 Gemini 发起请求存在三个痛点：

1. **长输出易截断或触发安全拒答**：进入长篇详细描写或亲密场景时，模型容易半路截断或直接拒绝回复；
2. **外置思考与正文难以解耦**：压低官方思考深度后缺少结构化的外置思考槽位，若直接让模型在正文里写思考标签又会污染对话历史与前端展示；
3. **前缀缓存频繁失效**：每轮通过**上下文注入**追加进系统提示的动态内容（如记忆浮现）会导致请求前缀每轮变动，使长**设定文件**与大量记忆工具声明无法命中模型前缀缓存。

与此同时，酒馆生态的 Meowssiah 2.1.7 预设虽然通过工具化上下文流解决了上述问题，但其自带 56 条小说剧场提示词与前端宏菜单，既与本地精细**设定文件**冲突，也无法在无酒馆脚本层的 QQ / Web 端直接运行。

## Solution

在 `chatgpt-plugin` 的 Gemini 链路中内建**回复通道协议**（协议引擎层，参考 Meowssiah 2.1.7 的请求/响应协议结构，遵循 `docs/adr/0017-reply-channel-projection.md`）：

- 在锅巴的每个 Gemini 提供商条目下提供独立的**三态选择**（关闭 / 猫神原味 / 中性通道，默认关闭），不影响识图、原生搜索或其他普通 Gemini 条目；
- 开启协议后，**发包时实时投影，落库保持纯对话**：请求发往 Gemini 前，将干净的会话历史实时投影为「**静态基线**（首轮 `context` 调用与返回）→ 历史对话与历史真实**工具调用**/**工具返回**（原样保留）→ 末尾同步节点（承载本轮**上下文注入**）」的工具调用流，并挂载**终结回复工具**（`soliumbra_reply`）强制结构化回复；
- 收到响应后，在插件后端解包**终结回复工具**的参数，将正文写入回复结果、将外置思考写入现有 `thinking_text` 通道，落库历史仍保持干净纯对话；
- 与智能模式/MCP 真实工具（如记忆库、语音、画图、表情）无缝共存，确保历史记忆查询结果一字不丢。

## User Stories

1. 作为 Bot 主人，我想在锅巴的单个 Gemini 提供商条目下用**一个三态选择**决定是否开启**回复通道协议**以及用哪种风格（关闭 / 猫神原味 / 中性通道），以便只对目标角色对话生效，不影响识图、原生搜索或其他普通对话条目。
2. 作为 Bot 主人，我想在锅巴的协议开关说明中看到推荐将「思考程度」设为 `low` 的提示，且插件不擅自覆盖我已选定的思考程度，以便保持配置行为透明可控。
3. 作为对话用户，我想在开启**回复通道协议**后继续正常使用记忆 MCP（如 `read_memory`、`breath_search`、`hold`）和多媒体工具，且前几轮查回来的记忆原文在后续轮次中完整保留，以便角色不会丢失上下文记忆。
4. 作为对话用户，我想让每轮拉取的**上下文注入**（如记忆浮现）落在末尾同步节点而非**静态基线**中，以便未开启群聊上下文时静态设定跨轮保持前缀不变、提升前缀缓存命中率。
5. 作为对话用户，我想让模型在**终结回复工具**里输出的外置思考（`think_nya`）走插件现有的 `thinking_text` 通道，回复正文与落库历史只保留纯净角色内容，以便在 QQ 和 Web 端都保持零元信息展示。
6. 作为 Bot 主人，我想随时在锅巴里开启或关闭**回复通道协议**、或把会话切到其他提供商，而不需要清空已有会话历史，以便无痛对比效果和切换模型。
7. 作为对话用户，我想在模型同轮同时调用真实工具（如后台写记忆）与**终结回复工具**时，先静默执行真实工具再直接输出回复正文，以便既不丢工具副作用又不额外浪费一次模型请求。
8. 作为对话用户，我想在达到**工具轮次**上限、模型偶发未调用**终结回复工具**、或请求本身禁用工具/开启原生搜索与代码执行时，系统能正确旁路或优雅收尾，以便对话不会意外中断报错。

## Implementation Decisions

### 1. 配置与锅巴面板（提供商条目级隔离）

- 在 `modelProviders.gemini` 每个提供商条目下新增一个三态字段（不设全局开关、不增深度思考开关）：`geminiReplyChannelMode`（`'off' | 'meow' | 'neutral'`，默认 `'off'`）。取值语义、旧双键的合并与「不做迁移」处理统一见 `.scratch/gemini-reply-channel-mode/spec.md`；两种风格在**静态基线**与末尾同步节点上的差异见下文 §4。
- 锅巴帮助文案明确提示「开启后推荐将上方思考程度设为 `low`」，运行时**不**自动覆盖用户已选的 `geminiThinkingLevel`。

### 2. 旁路门控与现有机制互斥

- 当 `opt.disableTools || opt.search || opt.codeExecution` 任一为真时，本次请求自动旁路**回复通道协议**（按普通 Gemini 请求发送），编排层以 `!opt.disableTools` 门控、客户端层同步兜底，避免与无工具判断路径或 Gemini 原生搜索/代码执行冲突。
- 开启**回复通道协议**时，跳过 `syncInnerOs`（`paimon_globalInnerOs`），避免原地改写并持久化首条 `user` 落库消息。

### 3. 上下文注入分流与主备隔离（保前缀缓存）

- 开启**回复通道协议**时，编排层将基础静态系统提示与本轮**上下文注入**（`withContextInjection` 当轮产出的整份文本，无论条目 `when` 为 `turn` 还是 `session`）分离传入 Gemini 客户端：
  - 基础静态系统提示进入**静态基线**（未开启 `enableGroupContext` 时跨轮逐字节不变）；
  - 本轮**上下文注入**整份文本写入末尾同步节点的**工具返回**载荷中，不再拼接到 `system_instruction` 末尾。
- 主备提供商切换（`fallbackProviderId`）时，不得通过共享的 `prepared.system` 缓存让开启协议与关闭协议的提供商互相串用或漏掉**上下文注入**。
- 关闭**回复通道协议**时，保持原有全部追加到 `system_instruction` 的行为不变（`docs/adr/0016-context-injection-hooks.md` 继续完整生效）。

### 4. 请求投影规则（发包时无副作用变换）

每次发往 Gemini 前，必须构造全新的 `{ role, parts }` 数组（绝不原地修改 `history` 条目或删除 `id`/`parentMessageId`），按以下结构实时投影：

- **`system_instruction`**：固定为极简指令（`SPECIAL INSTRUCTION: think silently if needed. EFFORT LEVEL: 0.`）。
- **静态基线**：
  1. `user`：引导调用 `context` 读取世界设定与规则；
  2. `model`：引导思考 + `functionCall: context({ query: "init_world" })`；
  3. `user`：`functionResponse: context`（载荷承载完整静态设定；`'meow'` 风格附带原味过场段）。
- **历史轮次投影**：
  - 历史中的用户文本轮：作为前一轮**终结回复工具**的 `functionResponse` 载荷（`{ user_input }`）送入；如该轮包含**本轮原始内容**中的内联图片（`inline_data`），图片挂载在独立 `user` 媒体轮（与前一条 `user(functionResponse)` 连续，以遵守 Gemini 禁止在 `functionResponse` 轮混入 `inline_data` 的约束），且开启协议时无论是否挂载外部工具均须保留 `turnParts` 以支持本轮原始图片回填。
  - **历史中的真实工具轮（原样保留，不折叠省略）**：每轮对话中真实发生的外部/MCP **工具调用**（`model: functionCall`）与**工具返回**（`user: functionResponse`，含 `read_memory`、`breath_search`、`hold` 等全部返回原文）完整保留在对应轮次的 `user_input` 与**终结回复工具**之间，维持合法的 `model`/`user` 交替与 `thoughtSignature`。
  - 历史中的助手回复正文：投影为 `model: functionCall(soliumbra_reply, { game_content })`。
- **末尾同步节点**：
  - 仅在用户发起新对话轮时追加：`model` 同步引导 + `functionCall: context({ query: "sync" })` → `user: functionResponse(context)`，载荷包含本轮同步状态、本轮**上下文注入**文本（以及首轮无历史时的首条 `user_input`）。
  - 在本轮真实工具回调递归轮中，直接续接真实工具的 `functionResponse`，不再重复追加末尾同步节点，且**不**向 `system_instruction` 拼接“不要再次调用工具”。
- **`thoughtSignature` 挂载层级（Gemini 原生协议硬约束）**：所有合成 `model` 轮及缺失签名的历史工具 `Part`，其 `thoughtSignature: "skip_thought_signature_validator"` 必须挂在 **`Part` 对象顶层**（例如 `{ functionCall: {...}, thoughtSignature: "skip_thought_signature_validator" }`），严禁写入 `functionCall` 或 `functionResponse` 对象内部。

### 5. 工具声明与 `toolConfig` 策略

- 声明两个虚拟协议工具并与客户端已有真实工具合并：
  - `soliumbra_reply`（**终结回复工具**）：`parameters` 包含必填字段 `think_nya`（单行精简描述，避免长描述拖慢投机解码与破坏前缀缓存）与 `game_content`（必填字符串），带 `propertyOrdering: ['think_nya', 'game_content']`。
  - `context`：虚拟上下文同步工具（`{ query: string }`）。
- `toolConfig.functionCallingConfig` 策略：
  - 若无其他真实工具，或已达到 `llm_maxToolRounds` **工具轮次**上限：`mode: 'ANY'` 且 `allowedFunctionNames: ['soliumbra_reply']`（不再将上限轮次设为 `NONE`）。
  - 若存在其他真实工具且未达上限：`mode: 'ANY'`（不限工具名，允许模型先调用真实工具或直接调用 `soliumbra_reply`）。

### 6. 响应解包、并发工具与落库边界

- **仅调用真实工具**：触发 `onToolStart()`，按现有逻辑执行全部真实工具、记录转发与日志、持久化真实调用与返回，并携带 `functionResponse` 进入下一轮，直到模型调用**终结回复工具**或触发上限。
- **仅调用 `soliumbra_reply`**：**不**触发 `onToolStart()`（避免将主备回退状态置为 `irreversible = true` 误阻断回退），直接解包并落库纯对话正文。
- **同轮并发（真实工具 + `soliumbra_reply`）**：触发 `onToolStart()`，先按顺序静默执行该轮所有真实工具（保留记忆写入、语音、图片、表情等副作用，只将真实工具写入转发记录），随后直接解包同轮的 `soliumbra_reply` 作为本轮最终回复结束（不再额外发起模型请求）；落库必须闭合为完整的 `model(真实工具调用) → user(真实工具返回) → model(解包正文)` 三段链，防止下轮被历史归一化逻辑剥离孤儿调用。
- **解包与异常处理**：
  - 提取 `soliumbra_reply` 的 `game_content` 作为最终回复 `text`（自动剥离模型偶发自带的最外层 `<game>...</game>` 包裹或野生 `<think>...</think>` 片段）；
  - 提取 `think_nya` 合并进 `thinking_text`（与前面真实工具轮累积的思考保持时间顺序）；
  - 若 `soliumbra_reply` 的参数非对象或 `game_content` 缺失/为空串，记录一条 `warn` 日志并回退到同轮非思考普通文本；若同轮亦无可用正文，则抛出协议错误（不返回假成功）。
  - 若模型未调用 `soliumbra_reply` 而直接返回普通非空文本，记录一条 `warn` 日志后直接作为有效回复放行，不抛错中断对话。
- **落库保持纯对话**：写入会话存储的仍然是干净的用户消息（媒体遵循现有**媒体占位**）、完整配对的真实工具调用/返回、以及解包后的助手纯文本回复，不把 `context` / `soliumbra_reply` 协议结构持久化进历史。

## Testing Decisions

好测试只验证外部可观察行为（发出的 HTTP 请求载荷结构、工具实际执行副作用、返回给调用方的 `text` / `thinking_text`、落库历史形态、配置保存与重载结果），不绑定内部私有函数签名，期望值手写在测试中。

复用仓库既有的三个高层公开缝隙：

1. **主行为缝隙 — `CustomGoogleGeminiClient.sendMessage(text, opt)`**（参照 `test/providerClients.test.mjs`，使用 `mock.module` 隔离宿主与网络，注入假 `fetch` 与内存 `createAttemptHistory('gemini')`）：
   - 开启协议后请求载荷包含**静态基线**、历史纯对话投影、末尾同步节点与**上下文注入**，未开群上下文时**静态基线**跨轮逐字节一致，且原 `history` 对象未被原地修改；
   - 合成 `model` 轮的 `thoughtSignature` 位于 `Part` 顶层；
   - `'meow'` 与 `'neutral'` 两种风格的可观察差异；
   - `opt.disableTools` / `opt.search` / `opt.codeExecution` 自动旁路与跳过 `syncInnerOs`；
   - 历史真实**工具调用**与**工具返回**（如 `read_memory`、`hold`）在后续轮次中完整保留不丢失；
   - 解包后 `text` 为纯净正文、`thinking_text` 包含 `think_nya`，仅调 `soliumbra_reply` 不触发 `onToolStart()`，落库历史为纯对话且关闭开关后可无缝续聊；
   - 多轮真实工具调用 → 最终 `soliumbra_reply` 结束；同轮并发真实工具 + `soliumbra_reply` 先执行真实工具再直接结束（不多发 HTTP）且落库包含完整配对 `functionResponse`；达到 `llm_maxToolRounds` 时 `allowedFunctionNames` 收紧为 `['soliumbra_reply']` 且不注入“不要再次调用工具”；模型直接吐普通文本或 `soliumbra_reply` 参数异常时的兜底与报错行为。
2. **配置与锅巴缝隙 — `Config` 与 `guoba.support.js`**（参照 `test/providerConfig.test.js`）：
   - `modelProviders.gemini` 新增字段的默认值、锅巴 schema 暴露、保存与重载幂等。
3. **动态上下文分流与主备隔离接线 — `model/core.js` Gemini 路径**（参照 `test/groupReplyCore.test.mjs`）：
   - 开启协议时整份**上下文注入**走末尾同步参数而非拼进 `option.system`；主备切换（开/关协议混用）时不串用 `prepared.system`；关闭协议时维持原有行为。

新增测试文件须按 `docs/agent-guides/testing.md` 规范接入 `package.json` 对应 `test:*` 脚本，满足 `node test/lint.check.mjs` 检查。

## Out of Scope

- 不改造 Gemini 客户端为 SSE 流式接口，也不实现 Vertex 原生 `streamFunctionCallArguments` / `partialArgs` 增量解析；
- 不加载外部 Meowssiah JSON 预设及其 56 条剧场提示词、宏系统、悬浮球菜单或前端正则；
- 不在锅巴中新增「深度思考模式」开关，也不自动改写用户选定的 `geminiThinkingLevel`；
- 不修改 Web 前端渲染逻辑；
- 不扩展到 OpenAI / Responses / Claude 等非 Gemini 提供商。

## Further Notes

- 相关领域文档：术语定义见 `GLOSSARY.md`（**回复通道协议**、**终结回复工具**、**静态基线**、**上下文注入**），架构取舍见 `docs/adr/0017-reply-channel-projection.md` 与 `docs/adr/0016-context-injection-hooks.md`。
- 本规格已拆分为 4 张垂直切片任务票，见 `.scratch/gemini-reply-channel/issues/`。
