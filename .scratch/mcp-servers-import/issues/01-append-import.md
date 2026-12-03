# 01: 追加纯函数 appendMcpServersImport 与 urlType 推断选项

Status: done（2026-11-08：test:mcpServersImport 18/18，npm run check 全绿）
Blocked by: 无
涉及：`utils/mcpServersGuoba.js`、`test/entryImport.test.mjs`、`package.json`

## 做什么

1. `formatMcpServersForGuoba(value, options = {})` 增加具名选项 `urlType`：仅当条目缺合法 `type` **且**有 `url` 时决定推断值；默认 `MCP_DEFAULT_URL_TYPE`（`'sse'`，既有兜底），非法值回退该默认。现有唯一调用方（`getConfigData`）行为不得变化。`stringifyMcpServersFromGuoba` 里同样的 `sse` 兜底收敛到同一个常量。
2. 新增导出 `appendMcpServersImport(existingRows, importText)` → `{ rows, imported }`（名字用「追加」而非「合并」：它从不覆盖）：
   - `importText` 空白（含纯空白、`undefined`、`null`）→ 原样返回 `existingRows`（非数组按 `[]` 处理），`imported: []`，不抛错。
   - `importText.length > 65536` → 抛错，消息含「导入内容过大」。
   - 解析复用 `parseMcpServersConfig(importText, true)`，兼容 `{ "mcpServers": {…} }` 与裸 `{ "box": {…} }`；解析器的英文报错外面补一层中文定位。
   - 解析后没有任何条目 → 抛错；解析结果是「整段单服务器对象」（所有键都是服务器字段名）→ 抛错提示要自己加名字作为键。
   - 条目名 trim 后判空、判重，并以 trim 后的形态落进配置。
   - 逐条目校验，任一不合法即整批抛错点名：值为普通对象；`type` 若写了必须是 stdio/http/sse；按最终类型校验必填字段（stdio 要 `command`、http/sse 要 `url`）；与最终类型不匹配的已知字段拒绝（stdio 的 `headers`、http/sse 的 `args`/`env`），否则会显示在面板里却在保存时被丢弃。
   - 与现有行 `name`（trim 后）或同批前序条目重名 → 抛错，消息点名该条目并说明「已取消导入」。
   - 通过校验 → 现有行在前、导入行按粘贴顺序追加；导入行由 `formatMcpServersForGuoba({ mcpServers: … }, { urlType: 'http' })` 生成。
3. 测试 `test/entryImport.test.mjs` 覆盖：包裹形状、裸映射、缺 `type`→`http`、显式 `type: 'stdio'` 优先且 `args`/`env` 落成换行文本、`headers` 落成换行文本、重名抛错且消息含条目名（含带空格的键）、空白输入无副作用、非法 JSON 抛错带中文定位、整段单服务器对象报错、条目值非对象报错、`type` 非法报错、缺 `url`/`command` 报错、超 64KB 抛错、追加顺序、`existingRows` 传 `undefined` 不炸、不传 `urlType` 时仍 `sse`。
4. `package.json` 增 `test:entryImport`（`node --test --test-force-exit test/entryImport.test.mjs`），并接进 `check` 链（放在 `test:mcpToolFilter` 之后）。

## 验收要点

- 现有 `getConfigData` 的显示行为不变：不传 `urlType` 时 url-only 条目仍显示 `sse`（顺序：先取显式 `type`，再按 `urlType` 推断，最后 `stdio`）。
- 重名检查在**生成导入行之前**完成，保证抛错时没有任何部分导入产物。
- 抛错消息是中文，与既有 `MCP row N: …` 风格共存但可读。
- 文件里不得出现 `console.log`（`utils/` 不在禁列，但沿用 `logger`/纯函数风格）。
- 测试全部通过；`node test/lint.check.mjs` 无新增违规（测试已挂脚本、脚本已接 `check`）。
