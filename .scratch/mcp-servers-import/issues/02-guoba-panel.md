# 02: 锅巴面板加「粘贴导入」输入框并接上保存链路

Status: done（2026-11-08：接线完成，`node --check` 与 `npm run check` 通过；面板交互未在真实宿主点验）
Blocked by: 01
涉及：`guoba.support.js`

## 做什么

1. **schema**：在 `mcpServers` 的 `GSubForm` 之后、`enableHooks` 之前插入
   `field: 'mcpServersImport'`、`component: 'InputTextArea'`、label「粘贴导入 MCP 服务器」。
   - `bottomHelpMessage` 必须写到：贴整段 `mcpServers` 片段（含外层大括号）→ 保存后自动并入上表并清空本框；重名不覆盖、直接报错；条目未写 `type` 但填了 `url` 时按 Streamable HTTP（http）导入；需同时开启上方「通用 MCP 协议」；修改后需重启生效。
   - `componentProps.placeholder` 用 `{ "mcpServers": { "box": { "url": "https://mcp.box.simular.ai/mcp" } } }` 的格式化版本。
2. **`getConfigData()`**：`configObj.mcpServersImport = ''`（与 `mcpServers`/`hookServers` 的格式化赋值相邻）。这是清空的唯一机制。
3. **`setConfigData()`**：
   - 在 `Object.entries(data)` 循环**之前**做导入预扫：`data.mcpServersImport` trim 后非空 → 基底取 `Array.isArray(data.mcpServers) ? data.mcpServers : formatMcpServersForGuoba(candidate.mcpServers)`，调用 `mergeMcpServersImport`，把 `rows` 写回 `data.mcpServers`；抛错则 `return Result.error(\`MCP 服务器导入失败: \${err.message}\`)`。
   - 主循环里 `keyPath === 'mcpServersImport'` → `continue`（不 `lodash.set`，不写盘）。
   - 成功返回改为：有导入时 `Result.ok({}, \`保存成功~（已导入 MCP 服务器：\${names.join('、')}）\`)`，否则维持 `Result.ok({}, '保存成功~')`。
4. `import` 行补 `mergeMcpServersImport`。

## 验收要点

- 顺序：预扫先于主循环；主循环里 `mcpServers` 分支照旧对已合并的行调用 `stringifyMcpServersFromGuoba`（要求 import 写回的是**行数组**，不是 JSON 字符串）。
- 作用域边界：`mcpServersImport` 不得出现在 `candidate` 上，也不得进 `config.json`；`Config.commit` 前不得有任何 `lodash.set(candidate, 'mcpServersImport', …)`。
- 导入失败必须整次保存失败（`Result.error`），不得出现「其余字段已保存、导入被忽略」。
- 不触碰 `enableMcp`、不自动补 `headers`。
- `node --check guoba.support.js` 通过；`node test/lint.check.mjs` 无新增违规（注释里的仓库内路径引用须真实存在）。
