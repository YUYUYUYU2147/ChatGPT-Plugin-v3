# 03: 智能模式与 MCP 真实工具共存（多轮循环、同轮并发、历史保留与上限收紧）

Status: done

**What to build:** 打通**回复通道协议**与插件现有智能模式/MCP 真实工具（如 `read_memory`、`breath_search`、`hold`、语音/图片/表情工具）的完整协作，确保历史真实工具轮一字不丢、同轮并发落库链完整闭合且不多发请求、达到**工具轮次**上限时优雅收尾。

**Blocked by:** `.scratch/gemini-reply-channel/issues/02-reply-channel-core-loop.md`

## Acceptance Checklist

- [x] 开启协议且客户端挂载了真实工具时，`functionDeclarations` 合并包含全部真实工具与协议虚拟工具（`soliumbra_reply`、`context`）；未达到 `llm_maxToolRounds` 上限时，`toolConfig.functionCallingConfig` 设为 `{ mode: 'ANY' }`（不限制 `allowedFunctionNames`，允许模型自由先调真实工具或直接调 `soliumbra_reply`）。
- [x] **仅调用真实工具的轮次**：触发 `onToolStart()`，按现有流程执行全部真实工具、记录日志与合并转发（`sendToolCallForwardMsg`）、持久化真实**工具调用**与**工具返回**，并携带 `functionResponse` 进入下一递归轮；递归回调轮**不**重复追加末尾同步节点，且**不**向 `system_instruction` 拼接「以下是工具调用的结果，请直接回答用户，不要再次调用工具」。
- [x] **同轮并发（真实工具 + `soliumbra_reply`）**：
  - 触发 `onToolStart()`，先按顺序静默执行该轮所有真实工具（保留记忆写入、发图、语音等副作用，只将真实工具写入转发记录），再直接解包同轮的 `soliumbra_reply` 作为本轮最终回复结束，**不**额外发起下一次 HTTP 模型请求；
  - 前面工具轮累积的 `thinking_text` 与最终 `think_nya` 按时间顺序拼接；
  - **落库链完整闭合**：必须将真实工具调用、对应 `user(functionResponse)` 真实工具返回与解包后的最终助手正文依次落库为完整三段链 `model(真实工具调用) → user(真实工具返回) → model(解包正文)`，确保下轮历史归一化不会剥离孤儿调用。
- [x] **历史真实工具轮原样保留（不折叠省略）**：前几轮已完成并落库的真实**工具调用**（`model: functionCall`）与**工具返回**（`user: functionResponse`，如 `read_memory`、`breath_search` 返回的原文）在后续轮次发包投影时完整保留在该轮 `user_input` 与 `soliumbra_reply` 之间，维持合法的 `model`/`user` 交替，且缺失 `thoughtSignature` 的 `Part` 在 **`Part` 顶层**补齐 `skip_thought_signature_validator`；投影绝不原地修改本地 `history` 对象。
- [x] **工具轮次上限收紧**：达到 `llm_maxToolRounds` 上限时，下一轮**不**设为 `mode: 'NONE'`，而是将 `toolConfig.functionCallingConfig` 收紧为 `{ mode: 'ANY', allowedFunctionNames: ['soliumbra_reply'] }`，强制模型通过**终结回复工具**完成收尾。
- [x] 复用 `CustomGoogleGeminiClient.sendMessage` 测试缝隙覆盖上述 5 类场景（多轮真实工具→终结回复、同轮并发真实工具+终结回复及次轮历史续接、跨轮保留历史 `read_memory` 原文、上限收紧 `allowedFunctionNames`、递归轮不污染 `system_instruction`），且 `node test/lint.check.mjs` 通过。

## References

- 父规格：`.scratch/gemini-reply-channel/spec.md`
- 架构决策：`docs/adr/0017-reply-channel-projection.md`
- 术语定义：`GLOSSARY.md`

## Comments

- **实现与验收映射（`test/geminiReplyChannel.test.mjs`）**：
  1. 合并声明与 `ANY` 模式、仅调用真实工具轮（`onToolStart`、合并转发、持久化、递归轮不追加末尾同步节点且不污染 `system_instruction` / 静态基线）：`多轮真实工具调用：合并声明与 ANY 模式、触发 onToolStart 与合并转发、递归轮不追加同步节点且不污染 system`。
  2. 历史真实工具轮原样保留（跨轮保留 `read_memory` 返回原文、合法角色交替、缺失 `thoughtSignature` 顶层补齐、不原地修改 `history`）：`跨轮保留历史真实工具轮：read_memory 原文完整保留在 user_input 与 soliumbra_reply 之间、顶层补齐 thoughtSignature 且不原地改 history`。
  3. 同轮并发（`onToolStart`、按顺序静默执行真实工具、仅真实工具写入合并转发、直接解包结束不多发 HTTP、思考按时间顺序拼接、三段闭合落库与次轮续聊不剥离）：`同轮并发（真实工具 + soliumbra_reply）：先静默顺序执行真实工具并合并转发、直接结束不多发 HTTP、拼接思考且三段闭合落库可续聊`。
  4. 工具轮次上限收紧（`{ mode: 'ANY', allowedFunctionNames: ['soliumbra_reply'] }`）：`工具轮次上限收紧：达到 llm_maxToolRounds 时不设 mode NONE，而是收紧 allowedFunctionNames 为 soliumbra_reply`。
  5. 双轴审查边界加固（虚拟工具 `context` 拦截不落库、并发解包失败提前抛错不执行工具不留断链、次轮工具回调前缀逐字节一致）：`边界防泄漏与防断链：虚拟工具 context 不落库、并发解包失败不执行工具且次轮工具回调前缀逐字节一致`。
  6. 门禁验证：`node --check`（3 个改动文件）、`node test/lint.check.mjs` 与全量 `npm.cmd run check` 通过。
