# 从 7bb8b3b0 恢复 token 预算与压缩重试链改动

Status: ready-for-human

来源：`v2-bak-20261125` 的提交 `7bb8b3b0`（`perf(chat): 移除压缩重试链，token 预算改用字符估算`）
基线：`v2` @ `04621f8a`，工作区干净

## Problem Statement

`v2` 被回退到 `04621f8a` 后，长会话的 token 预算守卫又回到「每轮把全部历史逐字 BPE 编码」的实现：历史越长越慢，且每轮重复编码整段历史。超限时也没有可用的会话重置路径——旧代码删的是早已无人写入的键，下一轮仍会撞同一堵墙。

## Solution

把 `7bb8b3b0` 的功能面手工移植到当前基线：预算判断改用保守字符估算，删掉两处「超限 → 递减群记录窗口重试」循环，超限清会话改用与落盘一致的 V2 键，并同步测试与文档。不恢复被回退的缓存布局（`2600356f`）。

## User Stories

1. 作为部署者，我希望长会话每轮不再把所有历史逐字编码，这样回复不会随历史增长明显变慢。
2. 作为部署者，我希望预算估算偏保守，这样不会放行超预算请求再撞上游报错。
3. 作为群成员，我希望上下文超限时机器人明确结束本次对话，而不是用不同窗口反复重试同一请求。
4. 作为部署者，我希望超限时清掉的是真正在用的会话键，这样下一轮不会继续超限。（已知限制：生产入口恒传 `allowFallback: true`，本次恢复后该路径仍不会触发；要生效需另恢复 `6d97b523`。）
5. 作为维护者，我希望条数上限与截断原因的日志可直接读懂，不靠猜。
6. 作为维护者，我希望这次只恢复性能改动，不把刚被回退的缓存布局重新带回来。

## 背景

`v2` 被强制回退到 `04621f8a`；`v2-bak-20261125` 比它多 4 个提交。本次只恢复第 2 个 `7bb8b3b0`，不恢复：

- `2600356f` 提示词缓存布局（回退原因：缓存命中一直是 0）
- `6d97b523` 外层超限重置
- `25635ed7` 群记录零滞后

`7bb8b3b0` 的父提交是 `2600356f`。它的 `core.js` / 测试依赖父提交引入的 `turnContext`、`collectGroupContext`、`groupSnapshot` 测试夹具与 `cacheUsage`，当前基线都没有，所以不能 cherry-pick，只能手工移植并剥掉这些依赖。

## 决策（已确认）

1. **范围**：恢复整提交的功能面——字符估算、条数上限判断、删两处压缩重试链、超限按 V2 键清会话、注释/ADR/测试。
2. **超限重置照原样移植**：`apps/chat.js:1070` 恒传 `allowFallback: true`，所以重试链与清会话在生产都不会触发；本次保持原样，不在本提交里改成外层重置（那属于 `6d97b523`）。
3. **缓存命中 0 不在本轮范围**：本提交不含缓存字段或前缀布局改动，恢复它不会改变命中数。
4. **只改工作区，不提交**：跑完检查后交 diff 摘要，等明确指令再 commit。

## 两个已核对的事实

- 生产入口 `apps/chat.js:1070` 恒传 `allowFallback: true`。`model/core.js` 里所有 `!opt.allowFallback` 分支（两处重试链、两处 Chat 超限 catch、Responses 超限 catch）在仓内生产路径都不会命中；`runProviderFallback` 只提供主通道原地一次重试。
- 条数上限 `>=` → `>` 保留的**条数上限**不变：普通消息场景按两版循环条件模拟 `block=1/2/3/5/50`，两版都保留 N 条。实际差异有三处：新版达到上限后多读一条父消息、多算一次估算；`attemptedHistory = N+1`、`kept = N`，使 `trimmed = true`，**只要还能读到父消息**，达到上限后每轮都会打一条 `history trimmed`（`droppedHistory` 恒为 1，无法区分真正截断与多读的一条）；工具链一次跨过上限时会丢掉整条链，保留数小于 N（仍不超过上限）。因此代码照移，但提交说明里不再写「原来只保留 N-1 条」。

## 逐文件改动

### `model/core.js`

- `utils/providers.js` 导入增加 `providerConversationKey`；`utils/quotedImage.js` 导入去掉 `appendMediaFailureHint`（删掉重试链后无其他使用点）。
- 删除 `getRetryGroupContextLengths`。
- `sendWithProvider` 开头新增 `clearOverflowConversation`：scope 用 `e.isGroup && Config.groupMerge ? String(e.group_id) : e.sender.user_id`，删 `providerConversationKey(Config, scope)` 与 `CHATGPT:WRONG_EMOTION:<uin>`；`redis.del` 失败只记 warn，不能顶掉原始超限错误。
- Responses 分支：`buildResponsesInstructions()` 去掉 `groupContextLength` 参数，改 `handleSystem(..., opt.settings)`；删除 `sendResponsesWithContextFallback`，改为 `sendResponses`（保留官网内置工具 `opt.onToolStart()` 记账）；三处调用点同步；超限 catch 加 `clearOverflowConversation()`。
- Chat 分支：`buildOpenAISystem()` 去掉参数；删除 `sendOpenAIWithContextFallback`，改为 `sendOpenAI`（`resolveTurnSystem(..., { useCache: true })` 后直接 `chatGPTApi.sendMessage`）；三处调用点同步；两处超限 catch 统一 `includes` 并加 `clearOverflowConversation()`。
- 保留 `!opt.allowFallback` 条件原样。

### `utils/openai/chatgpt-api.js` / `.ts`

- 删 `tokenizer` 导入、`USER_LABEL_DEFAULT` 等标签常量、`_getMessageTokenEstimate`、`_getTokenCount`。
- 新增 `estimatePromptTokens` / `estimateMessageTokens`（中文 1.2 token/字、其余 4 字符/token；图片 1500、音频 1000、每条消息 4；`name` 与未知 part 按 JSON 字符估算；工具字段单独累加）。
- `_buildMessages`：去掉 `functionToken`；`reachedBlockLimit` 用 `>`；预算判断 `estimate * 1.2 > promptBudget`；`trimInfo` 增加 `blockLimit`。
- `history trimmed` 日志去掉 `finalTokens`，增加 `blockLimit`；`reason=block_count_reached` 用「条数上限属正常截断」提示，其余 reason 保留原来的 `apiMaxToken` / `maxModelTokens` 指引。
- 删除 `token 配置边界过紧` 的 warning。
- 当前基线没有 `turnContext`，不新增 `turnContextTokens`；`.ts` 与 `.js` 同步。

### `test/groupReplyCore.test.mjs`

- 原「上下文超限重试仍读取最新记录」用例改为「只请求一次 + 清该通道 V2 键 + 告知用户结束」。
- 用例内挂 `redis.del` 桩并记录 key；用 `core.sendMessage.call({ reply }, ...)`，传 `allowFallback: false`，保留 `groupContextFromLatest: true`。
- 断言：返回 `null`、请求数 1、群记录只读一次、回复含「字数超限」、删除两条键且第一条匹配 `CHATGPT:CONVERSATIONS_V2:<provider>:<version>:123`。
- 原用例里依赖多轮重试的 system 断言随重试链删除。
- 另加一条：`Config.groupMerge = true` 时删除的键以群号结尾，锁住 scope 分支。

### `utils/quotedImage.js`

- `useCache` 注释从「上下文压缩重试」改为「跳过缓存，强制以本次传入的 system 为准」。

### `docs/adr/0015-surface-injection-into-system.md`

- 删除「上下文超限重建路径」的接入点描述；claude/gemini 的失效行号改成函数名引用（删除重试链后行号已漂移）。
- 「后果」一节改为：instructions 在工具收集后会重建一次；2026-11-25 起超限不再触发重建。

### `utils/tokenEstimate.js`

- 文件头注释原称「全仓唯一的近似 token 估算」，与新增的预算守卫估算冲突；改为「分块与记忆炼制共用」，并注明 API 预算守卫是另一份更保守的口径。

### 不动的文件

- `utils/providerFallback.js`：原提交改的是 `2600356f` 引入的新版 `trimConversation` 注释，当前基线没有对应文本。
- ADR 0017（提示词缓存布局）：当前基线不存在。
- `utils/openai/tokenizer.js/.ts`：删引用后无人使用，但原提交没删，清理属单独议题。
- `package.json`：`js-tiktoken` 仍被 `utils/alibaba/tokenizer.*` 与测试使用。

## 验证

### 结果（2026-11-25）

- `node --check model/core.js`、`node --check utils/openai/chatgpt-api.js`、`node --check test/groupReplyCore.test.mjs`：通过。
- `npm run test:group-reply`：92 用例，0 失败。
- `npm run test:providers`：74 用例，0 失败。
- `npm run check:fast`：语法预检、路径卫生、风格检查全部通过。
- `npm run check`：EXIT=0；所有套件 0 失败（116 例的套件为 113 通过 / 3 跳过，与本次改动无关）。
- 受版本控制的 js/ts/mjs 中 `getRetryGroupContextLengths` / `sendOpenAIWithContextFallback` / `sendResponsesWithContextFallback` / `_getTokenCount` / `_getMessageTokenEstimate` 引用：0 处（`temp/` 下被忽略的临时副本不计）。
- `git diff --check`：无空白错误。

## Out of Scope

- 缓存命中恒为 0 的排查与修复（被回退的 `2600356f`）。
- `6d97b523` 的外层超限重置与 `apps/chat.js` 对 null 的统一处理。
- `25635ed7` 的群记录零滞后。
- 删除已无人引用的 `utils/openai/tokenizer.js` / `.ts`。
- 参考提交里的死代码清理、PERF 埋点、Gemini 连接重试 60s→2s。

## 风险

- 当前基线的 `core.js` 与提交父版本结构不同，手工移植可能漏掉某个调用点；靠第 4 步的全仓引用检查兜底。
- 测试桩 `globalThis.redis` 只有 `get` / `set`，`redis.del` 必须在用例内挂载并在 `t.after` 还原，避免污染其他用例。
- 字符估算比 tiktoken 保守（再乘 1.2），长历史会更早截断；这是提交本身的取舍，不在本次调整。
- 群合并时会话键按群维度，情绪键仍按用户维度删除（原提交行为）；可能清掉该用户在其他群的情绪标记，本次不改。

## 评审未采纳

- 不删 `resolveTurnSystem` 的 `useCache` 参数：它是既有 helper 的公开选项，删除属于单独清理；`{ useCache: true }` 显式写法保留可读性。
- 不合并三处超限 catch：逻辑分散在不同 provider 分支，抽 helper 会改变错误处理层级；重复体只有 3 行。
- 不改 `chatgpt-api` 无 `usage` 时用估算冒充 `prompt_tokens`：这是基线已有行为，不在本次 diff 范围。
- 不调整 `reachedBlockLimit` 与 `overBudget` 的判定顺序：两者同时成立时仍先报 `budget`，预算比条数上限更硬，保留原顺序。
