# 02: 锅巴面板字段改名并接上两类导入

Status: done（2026-11-08：`test/entryImportSave.test.mjs` 10 例全绿，字段渲染未在真实宿主点验）
Blocked by: 01
涉及：`guoba.support.js`

## 做什么

1. **schema**：把现有 `field: 'mcpServersImport'` 改成 `field: 'entriesImport'`，label 改成「粘贴导入」，位置不动（`mcpServers` 的 GSubForm 之后、`enableHooks` 之前）。
   - `bottomHelpMessage` 必须写到：支持 MCP 服务器与上下文注入条目两类片段；可一次粘两者；保存后自动并入对应表格并清空本框；服务器重名、注入条目同址都不覆盖、直接报错；需开启上方对应开关（「通用 MCP 协议」/「启用上下文注入」）；修改后需重启生效。
   - `componentProps.placeholder` 同时给出两种形状，例如 `{ "mcpServers": { "box": { "url": "..." } }, "hookServers": [ { "url": "...", "when": "turn" } ] }` 的格式化版本。
2. **`getConfigData()`**：`configObj.entriesImport = ''`（替换原 `mcpServersImport`）。
3. **`setConfigData()`**：
   - 预扫（仍在 `Object.entries(data)` 循环之前）：`data.entriesImport` trim 后非空 → 组装 `existingRows`（`data.mcpServers` / `data.hookServers` 为数组则直接用，否则从 `candidate` 用对应 `format*ForGuoba` 回退），调用 `importEntries`；返回值里出现了哪段就写回 `data.mcpServers` / `data.hookServers`（**不得凭空写未出现的段**）；抛错则 `return Result.error(\`粘贴导入失败: ${err.message}\`)`。
   - 主循环：`keyPath === 'entriesImport'` → `continue`。
   - 成功返回：有导入时把摘要拼进提示——服务器名字列表、注入条目条数、被忽略的未知键；全无则维持 `Result.ok({}, '保存成功~')`。
4. import 行改为引入 `importEntries`；`appendMcpServersImport` 若不再被本文件直接调用则一并清理。

## 验收要点

- 顺序：预扫先于主循环；写回的必须是**行数组**，由主循环里既有的 `stringifyMcpServersFromGuoba` / `stringifyHookServersFromGuoba` 照常序列化。
- 作用域边界：`entriesImport` 不得出现在 `candidate` 上，也不得进 `config.json`。
- 只贴注入条目时 `data.mcpServers` 保持调用方原值（含「用户已删光所有行」的 `[]`），不得按旧配置复活服务器行。
- 导入失败必须整次保存失败（`Result.error`），不得出现「其余字段已保存、导入被忽略」。
- 不触碰 `enableMcp` / `enableHooks`；不自动补 `headers`。
- `node --check guoba.support.js` 通过；`node test/lint.check.mjs` 无新增违规。
