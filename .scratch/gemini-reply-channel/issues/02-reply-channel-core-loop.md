# 02: Gemini 回复通道协议核心闭环（发包投影、双风格、解包与纯对话落库）

Status: done

> 后续变更：配置键 `geminiReplyChannel` 已合并为三态 `geminiReplyChannelMode`（`off | meow | neutral`，默认 `off`）。本文所说的「开启回复通道协议」在运行时对应 `mode !== 'off'`，客户端请求参数形状未变。见 `.scratch/gemini-reply-channel-mode/spec.md`。

**What to build:** 在 `CustomGoogleGeminiClient.sendMessage` 上打通无外部真实工具场景下的**回复通道协议**完整闭环（含编排层与客户端层互斥旁路门控）：发包时实时将干净历史投影为**静态基线** + 历史回复工具流 + 末尾同步节点，强制调用**终结回复工具**（`soliumbra_reply`），解包正文与外置思考分别进入 `text` 与 `thinking_text`，同时保持落库历史为干净纯对话。

**Blocked by:** `.scratch/gemini-reply-channel/issues/01-provider-config-and-guoba.md`

## Acceptance Checklist

- [x] **旁路门控与现有机制互斥**：
  - `model/core.js` Gemini 路径透传 `geminiReplyChannel` 时受 `!opt.disableTools` 门控；
  - 客户端侧在 `opt.disableTools || opt.search || opt.codeExecution` 任一为真时自动旁路**回复通道协议**（按普通 Gemini 请求发送）；
  - 开启**回复通道协议**时跳过 `syncInnerOs`（`paimon_globalInnerOs`），不原地改写并持久化首条 `user` 落库消息。
- [x] **请求投影与不可变性**（开启协议且无外部真实工具时）：
  - 投影必须构造全新的 `{ role, parts }` 对象数组，**绝不原地修改**本地 `history` 条目或删除 `id`/`parentMessageId`；
  - `system_instruction` 固定为 `SPECIAL INSTRUCTION: think silently if needed. EFFORT LEVEL: 0.`；
  - **静态基线**包含 `user` 引导、`model` 思考 + `functionCall: context({ query: "init_world" })`、`user` `functionResponse: context`（承载完整静态设定），未开启群上下文时跨多轮请求字节保持一致；
  - 历史中的助手正文投影为 `model: functionCall(soliumbra_reply, { game_content })`，后续用户文本投影为对应的 `user: functionResponse(soliumbra_reply, { user_input })`；
  - 若某轮包含**本轮原始内容**中的内联图片（`inline_data`），图片挂载在独立 `user` 媒体轮中（绝不塞进 `functionResponse`），且开启协议时即使未挂外部工具也须保留 `turnParts` 以支持本轮原始图片回填；
  - 末尾追加同步节点（`model` 引导 + `functionCall: context({ query: "sync" })` → `user: functionResponse(context)`，首轮无历史时首条 `user_input` 放入该载荷）；
  - 声明 `soliumbra_reply`（必填单行短描述 `think_nya` + `game_content`，含 `propertyOrdering: ['think_nya', 'game_content']`）与 `context`，且 `toolConfig.functionCallingConfig` 设为 `{ mode: 'ANY', allowedFunctionNames: ['soliumbra_reply'] }`；
  - **Gemini 原生协议硬约束**：所有合成 `model` 轮的 `thoughtSignature: "skip_thought_signature_validator"` 必须挂在 **`Part` 对象顶层**（例如 `{ functionCall: {...}, thoughtSignature: "skip_thought_signature_validator" }`），严禁写入 `functionCall` 或 `functionResponse` 内部。
- [x] **双风格支持**：`geminiReplyChannelStyle === 'meow'` 时**静态基线**与末尾同步节点带原味猫神过场与软萌 `think_nya` 引导（并声明正文严格遵循角色设定）；`'neutral'` 时全程使用中性提示，不含猫神人设或口癖。
- [x] **响应解包、回退隔离与异常降级**：
  - 仅调用 `soliumbra_reply` 时**不**触发 `onToolStart()`（避免将主备回退置为不可逆）；
  - 提取 `soliumbra_reply` 的 `game_content` 作为 `text`（自动剥离模型偶发自带的最外层 `<game>...</game>` 包裹与野生 `<think>...</think>` 片段），提取 `think_nya` 写入 `thinking_text`，且不触发外部工具转发卡片；
  - 若 `soliumbra_reply` 的参数非对象或 `game_content` 缺失/为空串，记录一条 `warn` 并回退到同轮非思考普通文本；若同轮亦无可用正文则抛出协议错误（不返回假成功）；
  - 若模型未调用 `soliumbra_reply` 而直接返回非空普通文本，记录一条 `warn` 并直接作为有效 `text` 兜底放行。
- [x] **落库保持纯对话**：写入会话存储的仅为干净的用户消息（媒体遵循现有**媒体占位**）与解包后的助手纯文本，不把 `context` / `soliumbra_reply` 结构持久化进历史；同一会话在关闭协议开关后可直接以普通 Gemini 模式无缝续聊。
- [x] 复用 `CustomGoogleGeminiClient.sendMessage` 测试缝隙（参照 `test/providerClients.test.mjs`，使用 `mock.module` + 假 `fetch` + 内存历史）覆盖上述全部验收项，接入对应 `test:*` 脚本且 `node test/lint.check.mjs` 通过。

## Comments

- 验收 1（旁路门控与互斥）：`test/groupReplyCore.test.mjs`「`gemini 显式禁用本地和内置 tools，保留普通提示词与模型参数`」覆盖 `model/core.js` 的 `!opt.disableTools` 门控；`test/geminiReplyChannel.test.mjs`「`客户端旁路门控：disableTools / search / codeExecution 任一为真时自动旁路协议，开启协议时跳过 syncInnerOs`」覆盖客户端旁路与跳过 `syncInnerOs`。
- 验收 2（请求投影、不可变性、图片轮与 `turnParts`、`Part` 顶层 `thoughtSignature`）：`test/geminiReplyChannel.test.mjs`「`开启回复通道协议：发包投影静态基线、顶层 thoughtSignature、工具声明与解包落库纯对话，跨轮基线逐字节一致`」与「`内联图片挂载在独立 user 媒体轮且不混入 functionResponse，无外部工具时仍支持 turnParts 回填与媒体占位落库`」。
- 验收 3（双风格支持）：`test/geminiReplyChannel.test.mjs`「`双风格差异：meow 带猫神过场与软萌思考引导并声明正文守设定；neutral 全程中性无猫神人设或口癖`」。
- 验收 4（响应解包、不触发 `onToolStart`、异常降级与兜底）：`test/geminiReplyChannel.test.mjs`「`开启回复通道协议：发包投影静态基线、顶层 thoughtSignature、工具声明与解包落库纯对话，跨轮基线逐字节一致`」与「`响应异常降级与兜底：soliumbra_reply 参数异常回退同轮正文、无可用正文时抛错、未调用工具时普通文本兜底放行`」。
- 验收 5（落库纯对话与无缝续聊）：`test/geminiReplyChannel.test.mjs` 第一、第三条用例验证纯对话与**媒体占位**落库，以及关闭开关后无缝切换普通 Gemini 续聊。
- 验收 6（测试接入与全量门禁）：`test/geminiReplyChannel.test.mjs` 已接入 `package.json` 的 `test:providers`，`npm.cmd run check` 全绿。

## References

- 父规格：`.scratch/gemini-reply-channel/spec.md`
- 架构决策：`docs/adr/0017-reply-channel-projection.md`
- 术语定义：`GLOSSARY.md`
