# `vertex-streaming-anti-truncation` 实现原理调研与方案对比

> 调研对象：`temp/cankaoproject/vertex-streaming-anti-truncation`（一手仓库源码）
> 调研问题：
> 1. 开启抗截断后，“模型把正文写进工具参数，酒馆扩展或独立网关再把它还原成文字；上游支持流式函数参数时，读者可以在回复写完前看到第一段”具体是如何实现的？
> 2. 该项目的实现方式与“妮莎娜薇琳斯”描述的方案是否一致？

---

## 一、核心结论

1. **实现原理**：该项目在请求侧向 `tools` 注入（或复用预设的）正文传输工具（默认 `router_emit`），强制模型把正文写进工具的 `content` 字符串参数；要实现“回复写完前看到第一段”，关键在于**切换到 Vertex 原生接口并开启 `streamFunctionCallArguments: true`**，再通过**两级流式状态机**（`partialArgs` JSONPath 增量转译 + 零全文缓冲的流式 JSON 字符串解码器 `ContentDecoder`）实时剥壳还原为普通文本增量，而不是等整段工具调用 JSON 收完再解析。
2. **与妮莎娜薇琳斯描述的对比**：**前半段核心思路一致，但整体实现并不一样。**
   - **相同点**：都属于“注入自定义正文工具 + 强制 `tool_choice` + 响应侧把工具参数还原为普通文本”的路线（该项目 `README.md:74` 注明参考了 [Xeltra233/Antigravity-gateway](https://github.com/Xeltra233/Antigravity-gateway)）。
   - **关键不同点（历史消息改写）**：妮莎娜薇琳斯提到的“把用户输入和上下文包装成工具调用结果”“将特定的助手/用户消息根据规则转换成工具调用”，**`vertex-streaming-anti-truncation` 本身并没有做**。其默认模式完全不改写历史对话角色或把用户输入塞进 `role: "tool"` / `functionResponse`，只在消息末尾追加一条简短的 `user` 传输指令。它仅在开启 Meowssiah 兼容模式（`src/meow-compat.mjs`）时，**被动适配**第三方预设已经构造好的 `context` / `soliumbra_reply` 历史。
   - **工程复杂度差异（真流式参数还原）**：简单按“注入工具 + 设 `tool_choice` + 还原参数”写出的普通 OpenAI 中转，在 Vertex AI 上默认只能拿到整包 `fc.args`（必须等全文生成完毕才能还原显示）。该项目为了做到**真流式逐段吐字**，额外实现了 Vertex 原生参数流协议适配、流式 JSON 状态机、多工具共存与 `thoughtSignature` 保留、协议完整性校验以及三端部署适配（独立网关 / SillyTavern 插件 / TauriTavern 扩展）。

---

## 二、`vertex-streaming-anti-truncation` 的完整实现链路

### 1. 请求侧：工具注入与强制调用（`src/anti-truncation.mjs`）

在 `prepareAntiTruncation()`（`src/anti-truncation.mjs:29-102`）中，分为两种模式：

- **默认内置工具模式**（未填写预设正文工具名）：
  - 工具名默认为 `router_emit`（`src/transport-tool-name.mjs:1`）；若与客户端已有工具名前缀冲突，自动生成随机名 `router_<24位hex>`（`src/anti-truncation.mjs:72-74`）。
  - 向 `tools` 数组追加一个单字段函数声明（`src/anti-truncation.mjs:92-97`）：
    - 参数 Schema 为 `{ type: "object", properties: { content: { type: "string", ... } }, required: ["content"], additionalProperties: false }`。
  - 设置 `tool_choice`（`src/anti-truncation.mjs:75-76, 98-99`）：
    - 若无其他客户端工具：`tool_choice: { type: "function", function: { name: toolName } }`，并设 `parallel_tool_calls: false`。翻译到 Vertex 原生格式时对应 `toolConfig.functionCallingConfig = { mode: "ANY", allowedFunctionNames: [toolName] }`（`src/vertex-native.mjs:174-176`）。
    - 若客户端自身带有其他工具（`callable === true`）：设为 `tool_choice: "required"`（原生 `mode: "ANY"`），允许模型按需同时调用真实工具与 `router_emit`。
  - 在 `messages` 末尾追加一条 `role: "user"` 传输格式说明（`src/anti-truncation.mjs:84-91`），要求模型将全部可见正文写入 `router_emit` 的 `content` 字符串参数中，且不改变原任务。
  - **不改写任何已有历史消息**；若请求包含旧式 `role: "function"` 或 `function_call` 历史，甚至会直接跳过抗截断（`src/anti-truncation.mjs:36`）。
- **复用预设正文工具模式**（如 `game_content` 或 Meowssiah 2.1.0 的 `soliumbra_reply`）：
  - 不注入 `router_emit`，直接接管预设已声明的正文工具（`src/anti-truncation.mjs:47-69, 92`）。
  - 若为多字段的 `soliumbra_reply`（含 `think_nya`、`game_content`、`options`、`summary`、`comment` 等），走专用多字段流式拼装器（`src/soliumbra.mjs`），把各字符串字段按优先级实时渲染并包裹对应 XML 标签。

### 2. 开启上游“流式函数参数”：为什么能提前看到第一段？

Google Vertex AI 的普通工具调用默认在整段参数生成完毕后才返回一个完整的 `functionCall.args` 对象。要让模型边写参数边输出，必须在 Vertex 原生 `streamGenerateContent?alt=sse` 请求中显式启用实验性参数流开关（协议依据：[Google 参数流说明](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/tools/function-calling#streaming_function_call_arguments)）：

```json
{
  "toolConfig": {
    "functionCallingConfig": {
      "mode": "ANY",
      "allowedFunctionNames": ["router_emit"],
      "streamFunctionCallArguments": true
    }
  }
}
```

项目中三处入口均在开启“流式抗截断”时写入该字段：
- **独立网关**：`buildNativeTextBody()`（`src/vertex-native.mjs:268-272`）与 `src/gateway.mjs:302`
- **SillyTavern 服务端插件**：`prepareSillyTavernRequest()`（`src/sillytavern.mjs:91`）
- **TauriTavern 前端扩展**：`prepareTauriTavernRequest()`（`src/tauritavern.mjs:42-45`，经由 `custom_include_body` 透传给 TT 的 Rust 后台）

> 若通过第三方 OpenAI 兼容中转（如 `bad-woman/vertex2openai`）连接，因为中转内部默认未开启 `stream_function_call_arguments` 且只读整包 `fc.args`，读者仍需等全文写完；因此仓库额外提供了 `patches/vertex2openai/stream-function-arguments.patch` 补丁，实测开启后首段文字可比流结束提前 1.53–2.42 秒到达（`patches/vertex2openai/README.md:44-49`）。

### 3. 响应侧：两级流式状态机逐段还原正文

收到上游 SSE 流后，数据经过两层流式转换，**全程不等待完整 JSON 到达**：

1. **第一层：Vertex 原生 `partialArgs` 增量转译（`src/vertex-text-stream.mjs`）**
   - 开启 `streamFunctionCallArguments: true` 后，Vertex SSE 返回的每个 `functionCall` 帧携带 `partialArgs` 数组，元素形式为 `{ jsonPath: "$.content", stringValue: "...", willContinue: true }`，字符串结束时可发送不含 `stringValue` 的闭合标记（`src/vertex-text-stream.mjs:68-78`）。
   - `wrapNativeTextStream()` 识别出传输工具 `router_emit` 后，每收到一段 `$.content` 的 `stringValue`，立刻将其 JSON 转义片段包装成 OpenAI `delta.tool_calls[].function.arguments` 增量分片向下游 `emit`；遇到 `willContinue !== true` 时补发闭合引号和 `}`（`src/vertex-text-stream.mjs:75-84`）。
   - 对于同请求中的**真实客户端工具**，则使用 `NativePartialArgs`（`src/vertex-partial-args.mjs:34-79`）按 JSONPath 完整组装后再整包输出，并在传输工具被剥离时保留或补全 `thoughtSignature`（`skip_thought_signature_validator`）与 Gemini 4 原生 call ID（`src/vertex-text-stream.mjs:39-61`）。
   - （若是 `soliumbra_reply` 多字段模式，则直接由 `nativeSoliumbra()` 在原生帧层把 `partialArgs` 转为普通 `{ text }` 增量，`src/soliumbra.mjs:110-182`。）

2. **第二层：流式 JSON 解码与去壳（`src/anti-truncation.mjs`）**
   - `wrapAntiTruncationStream()` 驱动 `StreamRestorer` 与 `ContentDecoder`（`src/anti-truncation.mjs:106-250, 291-476`）。
   - `ContentDecoder` 是一个**零全文缓冲的流式 JSON 语法状态机**：只保存语法栈、短 key 名、未闭合转义符（如跨分片的 `\uXXXX`）及 UTF-16 高代理项 `high`，不累积原始 `arguments` 字符串。
   - 一旦解析进入顶层 `"content"` 字段的字符串值，每到来一个字符片段便实时解码转义并写入 `delta.content` 发给客户端；同时从 `delta.tool_calls` 中移除 `router_emit`、重排剩余真实工具的 `index`，并在流结束时将 `finish_reason: "tool_calls"` 还原为 `"stop"`（`src/anti-truncation.mjs:318-422`）。
   - 随后再经过 `guardCompletionStream()`（`src/completion-integrity.mjs:80-182`）做协议完整性校验，防止上游静默断流或未闭合 JSON 被误判为正常结束。

### 4. 三种运行形态的对接差异

| 形态 | 关键源码 | 请求发送与响应还原位置 |
| --- | --- | --- |
| 独立网关 | `src/gateway.mjs` | 对外提供 OpenAI 兼容 `/v1/chat/completions`，对内发 Vertex 原生 `streamGenerateContent?alt=sse`，还原为标准 OpenAI SSE 返回给客户端 |
| SillyTavern 扩展 + 服务端插件 | `integrations/sillytavern/server.mjs`、`src/sillytavern.mjs` | 复用酒馆凭据与 prompt 转换，在 Node 服务端插件直连 Vertex 并用 `toSillyTavernStream()` 转回酒馆期待的 `candidates[].content.parts` SSE |
| TauriTavern (TT) 扩展 | `src/tauritavern.mjs`、`integrations/sillytavern/index.js` | TT 后端是 Rust 无法运行 Node 服务端插件，扩展在 WebView 劫持 `fetch`，通过 `custom_include_body` 注入原生 `tools`/`toolConfig`，在浏览器端执行同一套流式还原管线 |

---

## 三、与“妮莎娜薇琳斯”描述的逐项对比

妮莎娜薇琳斯的原话可拆为 4 个技术主张，与本项目源码逐一核对如下：

| 维度 | 妮莎娜薇琳斯的描述 | `vertex-streaming-anti-truncation` 实际实现 | 是否一致 |
| --- | --- | --- | --- |
| **1. 注入自定义正文工具 + `tool_choice` 强制调用** | 注入自定义工具，描述为把正文写成工具参数，设定 `tool_choice` 为该工具 | 默认注入 `router_emit({ content: string })`，无其他工具时强制指定该工具（有其他工具时设 `required`），并在末尾加一条 `user` 传输说明（`src/anti-truncation.mjs:71-101`） | **一致** |
| **2. 收到回应后将参数还原为普通文本** | 收到回应后再把参数还原为普通文本（注：原话首句“回复也让写成工具调用结果”有术语口误，模型输出的是工具调用参数而非 tool result，后句表述正确） | 缓冲模式直接解码完整 `arguments`；流式模式通过 `streamFunctionCallArguments: true` + `wrapNativeTextStream` + `ContentDecoder` 逐分片流式解码为 `delta.content` 并修正 `finish_reason` | **大方向一致，但流式实现远比描述复杂** |
| **3. 将用户输入和上下文包装成工具调用结果（`tool` / `functionResponse`）** | “可以把用户输入和上下文包装成工具调用结果” | **没有这么做**。普通 `messages` 保持原本的 `system`/`user`/`assistant` 角色，不包装成 `functionResponse` | **不一致** |
| **4. 将特定助手/用户消息按规则转换成工具调用** | “还需要将特定的助手/用户消息根据规则转换成工具调用” | **没有这么做**。项目不重写历史普通消息为 `tool_calls`。仅在 `meowCompat` 模式下被动识别 Meowssiah 2.1.0 预设**自己已经生成好**的 `call_sync_final` / `context` / `soliumbra_reply` 消息，并对字段名做排序前缀别名映射（`src/meow-compat.mjs:15-85`） | **不一致** |

### 为什么容易把两种方案混为一谈？

- **“纯传输层工具壳” vs “全上下文工具化（如猫神/部分酒馆预设）”**：
  - `vertex-streaming-anti-truncation` 走的是**纯传输层路线**：尽量不侵入对话历史与角色结构，只把“当前这一轮的输出通道”套进 `router_emit(content=...)`，靠 Vertex 原生 `streamFunctionCallArguments: true` 拿到真正的逐段流式输出。
  - 妮莎娜薇琳斯描述的则是把**纯传输层工具壳**和**上下文角色伪装（把历史消息/用户输入也改写成工具调用与工具结果）**合在一起的思路——后者常见于某些酒馆预设脚本（例如本项目在 `src/meow-compat.mjs` 里专门兼容的 Meowssiah `context` + `soliumbra_reply` 机制）。
- **为什么“随便 vibe coding 一个中转网关”往往达不到本项目的效果**：
  - 如果只写一个普通 OpenAI 中转注入工具并设 `tool_choice`，Vertex 上游默认不会流式吐出工具参数，客户端必须等全文生成完毕才能看到第一段字；
  - 真正让“回复写完前看到第一段”成立的核心，是 **Vertex 原生 `streamFunctionCallArguments: true` + `partialArgs` JSONPath 增量转译 + 流式 JSON 状态机去壳**，外加与客户端真实工具共存时的索引重排、`thoughtSignature` 兼容、防静默截断完整性校验等工程细节。

---

## 四、主要一手源码与文档来源

- `temp/cankaoproject/vertex-streaming-anti-truncation/README.md`（项目概述、部署形态、参考来源 `Antigravity-gateway`）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/anti-truncation.mjs`（`prepareAntiTruncation` 工具注入、`ContentDecoder` 流式 JSON 状态机、`StreamRestorer`、`wrapAntiTruncationStream`）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/vertex-native.mjs`（`buildNativeTextBody` 开启 `streamFunctionCallArguments: true`、`toolConfig` 翻译）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/vertex-text-stream.mjs`（`wrapNativeTextStream` 处理 Vertex `partialArgs`、`willContinue`、`thoughtSignature`）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/vertex-partial-args.mjs`（`NativePartialArgs` JSONPath 组装器）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/soliumbra.mjs` & `src/meow-compat.mjs`（多字段 `soliumbra_reply` 流式渲染与 Meowssiah 2.1.0 被动兼容逻辑）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/gateway.mjs`、`src/sillytavern.mjs`、`src/tauritavern.mjs`（独立网关、SillyTavern 服务端插件、TauriTavern WebView 扩展三端接入实现）
- `temp/cankaoproject/vertex-streaming-anti-truncation/src/completion-integrity.mjs`（流与完整回复的完整性校验）
- `temp/cankaoproject/vertex-streaming-anti-truncation/patches/vertex2openai/README.md`（Google 参数流协议说明及云端实测提前到达数据）
- 外部协议参考（引自仓库文档）：[Google 参数流说明](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/tools/function-calling#streaming_function_call_arguments)
