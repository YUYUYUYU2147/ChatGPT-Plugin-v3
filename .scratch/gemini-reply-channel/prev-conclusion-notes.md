# 原对话结论摘录（Gemini 回复通道协议，2026-11-28）

本文件是上一个对话窗口的关键结论导出，供新窗口在怀疑某条概括失准时回查。完整决策以 spec 与 ADR 为准。

## 已拍板的决策（grill 三轮九问 + 测试缝隙确认）

1. **只做协议引擎，不导入酒馆 JSON 预设**：移植 Meowssiah 2.1.7 的请求/响应协议壳到 Gemini 链路，正文规则继续由本地**设定文件**（如 `星璃.md`）与提供商设定驱动，不加载 Meowssiah 56 条剧场提示词与前端宏菜单。
2. **发包时实时投影，落库保持纯对话**（见 `docs/adr/0017-reply-channel-projection.md`）：Redis 会话记录照旧只存干净的用户文本、真实**工具调用**/**工具返回**、媒体占位与解包后的纯文本回复；每次请求 Gemini 前实时投影为 Turn 0 **静态基线**（`context`）→ 历史工具流 → 末尾 `call_sync_final`。开关协议或切其他 provider 无需清历史。
3. **历史真实工具轮原样保留，绝不折叠省略**：前几轮的 `read_memory('system://boot')`、`breath_search`、`hold` 等真实**工具调用**与**工具返回**在后续轮次投影时原样留在对应轮次的 `user_input` 与 `soliumbra_reply` 之间，确保记忆 MCP 返回原文一字不丢且前缀稳定利好缓存。
4. **双风格壳**：默认 `'meow'`（猫神原味：保留 Turn 0 召唤术/踢飞呆头 Google AI 过场段与软萌 `think_nya` 壳，正文严格隔离猫神口癖），可选 `'neutral'`（纯中性协议壳）。
5. **`think_nya` 复用现有 `thinking_text` 通道**：解包 `soliumbra_reply` 时，正文（剥离偶发 `<game>` / 野生 `<think>`）进 `text`，`think_nya` 进 `thinking_text`（遵循锅巴现有思维链转发/日志开关），落库正文保持零元信息纯净。
6. **真实工具共存与边界**：
   - 存在真实工具且未达 `llm_maxToolRounds` 上限时，`functionCallingConfig` 设为 `{ mode: 'ANY' }`；无真实工具或达到上限时收紧为 `{ mode: 'ANY', allowedFunctionNames: ['soliumbra_reply'] }`（不再设 `NONE`）。
   - 真实工具递归回调轮不重复追加 `call_sync_final`，也不向 `system_instruction` 拼接“不要再次调用工具”。
   - 同轮并发（真实工具 + `soliumbra_reply`）先静默顺序执行真实工具，再直接解包 `soliumbra_reply` 结束本轮，不多发一次 HTTP 请求。
   - 模型未调 `soliumbra_reply` 直接返回非空普通文本时，记录 warn 并兜底放行。
7. **动态上下文注入下沉至末尾同步节点**：开启协议时，`model/core.js` 将本轮动态**上下文注入**（如 `/breath-hook` 记忆浮现）从 `option.system` 剥离，写入末尾 `call_sync_final` 的**工具返回**载荷（如 `live_world_state`），使 Turn 0 **静态基线**跨轮字节一致。关闭协议时保持原有拼接进 `system_instruction` 的行为不变。
8. **配置按 Gemini 提供商条目隔离**：仅在 `modelProviders.gemini` 下加 `geminiReplyChannel`（Boolean，默认 `false`，锅巴文案提示推荐思考程度选 `low`）和 `geminiReplyChannelStyle`（`'meow' | 'neutral'`，默认 `'meow'`）。运行时**不**自动覆盖用户已选的 `geminiThinkingLevel`，锅巴**不**加深度思考开关（深度思考由 `星璃.md` 后续单独微调）。
9. **术语与测试缝隙**：`GLOSSARY.md` 新增 **回复通道协议**、**终结回复工具**、**静态基线**；测试复用三个既有公开缝隙：`CustomGoogleGeminiClient.sendMessage`（假 `fetch` + 内存历史）、`Config` + `guoba.support.js`、`model/core.js` Gemini 接线。

## 试过不通 / 被否的（别再走）

- **把历史真实工具轮折叠省略**：用户一针见血指出会丢失第 1 轮 `read_memory('system://boot')` / `breath_search` 查回的记忆原文，已否决，改为原样保留。
- **直接把协议工具壳落库 Redis**：破坏开关切换、跨提供商续聊、`chatgptBlockCount` 截断与**媒体占位**，已否决。
- **自动下发 `geminiThinkingLevel = 'low'`**：Gemini 提供商条目本来就会选定思考程度，静默覆盖会违背用户配置，改为仅在锅巴提示选 `low`。
- **锅巴加深度思考开关**：用户日常也在 QQ 对话，来回切锅巴太麻烦，改为留在 `星璃.md` 内微调驱动。
- **直接加载 Meowssiah-2.1.7.json 56 条剧场提示词**：与本地精细人设冲突且 `sf-web-trss-web` 无酒馆前端脚本/正则层。
- **把 Gemini 客户端改成 SSE 流式参数（`streamFunctionCallArguments`）**：当前插件与 `sf-web-trss-web` 均走非流式 `:generateContent`，本次不做。

## 现场状态

- 工作区已有**未提交**的本 feature 文档产出：`GLOSSARY.md`（修改）、`docs/adr/0017-reply-channel-projection.md`、`.scratch/gemini-reply-channel/spec.md`、`.scratch/gemini-reply-channel/issues/`（01–04 票）、`.scratch/research-vertex-streaming-anti-truncation.md`。不要还原、不要顺手提交，commit 由用户明示。
- 四张票全部 `Status: ready-for-agent` 未开工，**01 是当前 frontier**。
- `temp/cankaoproject/星璃.md` 的微调另行处理，不在本 feature 范围内。
