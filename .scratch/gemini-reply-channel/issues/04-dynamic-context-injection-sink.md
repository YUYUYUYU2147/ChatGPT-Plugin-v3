# 04: 动态上下文注入下沉至末尾同步节点（保前缀缓存与主备隔离）

Status: done

> 后续变更：配置键 `geminiReplyChannel` 已合并为三态 `geminiReplyChannelMode`（`off | meow | neutral`，默认 `off`）。本文所说的「开启回复通道协议」在运行时对应 `mode !== 'off'`，客户端请求参数形状未变。见 `.scratch/gemini-reply-channel-mode/spec.md`。

**What to build:** 在 `model/core.js` 的 Gemini 路径中，开启**回复通道协议**时将当轮拉取到的整份**上下文注入**内容（含 `turn` 与 `session` 条目产出）从静态系统提示中剥离，下沉写入末尾同步节点的**工具返回**载荷中，使未开启群聊上下文时的**静态基线**跨轮保持逐字节一致以维持前缀缓存，并避免主备提供商回退时因共享缓存互相串用。

**Blocked by:** `.scratch/gemini-reply-channel/issues/02-reply-channel-core-loop.md`

## Acceptance Checklist

- [x] `model/core.js` 进入 Gemini 路径且本次请求实际启用**回复通道协议**（即 `geminiReplyChannel` 开启且未触发 `disableTools` 旁路）时：
  - 基础静态系统提示（**设定文件**/提供商设定、群上下文等）传入客户端作为**静态基线**；
  - `withContextInjection` 拉取到的本轮整份**上下文注入**文本（无论条目 `when` 为 `turn` 还是 `session`，存在且非空时）**不**追加进 `option.system`，而是通过独立选项传给 `CustomGoogleGeminiClient`；
  - 客户端将该文本写入末尾同步节点的 `functionResponse` 载荷中，绝不写入**静态基线**。
- [x] **主备回退缓存隔离**：当主提供商与备用提供商（`fallbackProviderId`）一个开启**回复通道协议**、一个未开启时，不得因 `resolveTurnSystem` 共享 `prepared.system` 导致另一方错拿或漏掉**上下文注入**内容。
- [x] **前缀缓存稳定性**：未开启 `enableGroupContext` 的连续两轮对话中，即使每轮**上下文注入**返回不同内容，发往 Gemini 的**静态基线**内容保持逐字节一致。
- [x] 关闭 `geminiReplyChannel`（或触发旁路）时，保持原有行为不变（**上下文注入**照常追加在 `option.system` 末尾，`docs/adr/0016-context-injection-hooks.md` 完整生效），非 Gemini 提供商不受任何影响。
- [x] 复用 `Core.sendMessage` 接线测试缝隙（参照 `test/groupReplyCore.test.mjs`）与 `CustomGoogleGeminiClient.sendMessage` 投影测试联合验证：开/关协议下的分流、主备开/关混用回退不串用、以及两轮不同注入下**静态基线**逐字节一致，接入对应 `test:*` 脚本且 `node test/lint.check.mjs` 通过。

## References

- 父规格：`.scratch/gemini-reply-channel/spec.md`
- 架构决策：`docs/adr/0017-reply-channel-projection.md`、`docs/adr/0016-context-injection-hooks.md`
- 术语定义：`GLOSSARY.md`

## Comments

- 验收 1（开启协议时 `session`+`turn` 整份注入剥离出 `option.system` 并下沉至末尾同步节点 `functionResponse`）：`test/groupReplyCore.test.mjs` 用例「Core Gemini 开启回复通道协议时将 session 与 turn 上下文注入下沉为独立选项，关闭或旁路及非 Gemini 维持原行为」+ `test/geminiReplyChannel.test.mjs` 用例「回复通道协议：上下文注入下沉至末尾同步节点，跨轮不同注入下静态基线逐字节一致且工具回调前缀稳定」。
- 验收 2（主备回退开↔关混用缓存隔离且单轮仅拉取一次）：`test/groupReplyCore.test.mjs` 用例「Core Gemini 主备回退（开↔关回复通道协议混用）不通过 prepared.system 串用或丢失上下文注入，且一轮只拉取一次」。
- 验收 3（未开群上下文连续两轮不同注入下静态基线逐字节一致，且工具回调前缀稳定）：`test/geminiReplyChannel.test.mjs` 用例「回复通道协议：上下文注入下沉至末尾同步节点，跨轮不同注入下静态基线逐字节一致且工具回调前缀稳定」。
- 验收 4（关闭协议或触发 `disableTools`/`search`/`codeExecution` 旁路维持原行为，非 Gemini 不受影响）：`test/groupReplyCore.test.mjs` 用例「Core Gemini 开启回复通道协议时将 session 与 turn 上下文注入下沉为独立选项，关闭或旁路及非 Gemini 维持原行为」。
- 验收 5（接线测试纳入 `test:group-reply` 与 `test:providers` 并通过 `npm.cmd run check` 及双轴独立只读审查）：已全绿通过，见 `model/core.js`、`utils/contextInjection.js`、`utils/geminiReplyChannel.js`、`client/CustomGoogleGeminiClient.js`。
