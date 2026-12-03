# 01: 新模块 entryImport 与两个追加函数

Status: done（2026-11-08：`test:entryImport` 46 例全绿，`npm run check` EXIT=0）
Blocked by: 无
涉及：`utils/entryImport.js`（新增）、`utils/mcpServersGuoba.js`、`utils/hookServersGuoba.js`

## 做什么

1. **新增 `utils/entryImport.js`**，导出 `importEntries(existingRows, text)`：
   - `existingRows`：`{ mcpServers?: 行数组, hookServers?: 行数组 }`，缺项按 `[]`。
   - `text` 空白（`undefined` / `null` / 纯空白）→ 返回 `{}`，不抛错、不产生副作用。
   - `text.length > 65536` → 抛错，消息含「导入内容过大」。
   - `JSON.parse` 失败 → 抛错，消息以「不是合法的 JSON：」开头并保留原始细节。
   - 顶层为数组 → 只当 `hookServers`。
   - 顶层为对象：
     - 含 `hookServers` → 该值必须是数组，否则抛「hookServers 必须是数组…」；
     - 含 `mcpServers` → 该值必须是对象（非数组），否则抛「mcpServers 必须是对象…」；
     - 两者都含 → 两段都导（注入条目的 `server` 可引用同批导入的服务器）；
     - 都不含 → 整个对象当作 `mcpServers`（裸映射兼容）。
   - 顶层为 `null` 或标量 → 抛「粘贴内容必须是 JSON 对象或数组」。
   - 空段不产生回写：解析后为空的段从返回值里省略；两段都空 → 抛「未解析到任何 MCP 服务器或上下文注入条目」。
   - 任一段校验失败即整体抛错。
   - 返回值：`{ mcpServers?, hookServers?, importedMcpServers, importedHookCount, ignoredKeys }`；`ignoredKeys` 去重排序。
2. **`utils/mcpServersGuoba.js`**：
   - `appendMcpServersImport(existingRows, servers)` 的第二参由文本改为**已解析的 `名字 → 条目` 映射**；解析、体积上限、JSON 报错上移到 `entryImport`。
   - 原有校验逐条保留：名字 trim 非空、重名、单服务器形状提示、`type` 合法、按最终类型校验必填字段与类型不匹配字段。
   - 新增返回 `ignoredKeys`：条目里不在 `MCP_SERVER_FIELD_KEYS` 内的键。
   - `env`（stdio）与 `headers`（http/sse）使用 `utils/guobaKeyValue.js` 的 `normalizeKeyValueMap` 做卫生检查：空键丢弃，键含 `=`、键或值含换行报错点名条目名。
   - 「单服务器形状」的报错末尾补一句提示：若这是上下文注入条目，请改成数组形式 `[ { "url": "..." } ]`。
3. **`utils/hookServersGuoba.js`**：新增 `appendHookServersImport(existingRows, entries, { mcpServerNames } = {})` → `{ rows, imported: number, ignoredKeys }`：
   - 每条必须是普通对象（非数组、非 null），否则点名「第 N 条」。
   - `url` 与 `server`（trim 后）至少一个，否则点名。
   - `server` 不在 `mcpServerNames` 里 → 抛错点名，并说明需先添加该服务器或在同一次粘贴里一起导入。
   - `when` 缺省 `turn`；写了必须是 `turn` / `session`。
   - `timeout` / `maxChars`：写了必须是正数（`Number.isFinite` 且 `> 0`）；不写则不落键。
   - `headers`：写了必须是键值对象（非数组）；空键丢弃；键不能含 `=`，键与值都不能含换行（面板按每行 `KEY=value` 存，否则保存链路会二次解析拆坏）。
   - 重复判定：`url` 与 `server`（trim 后）两个身份都参与，任一与现有行或本批前序条目相同 → 抛错点名（同时填写时也要比 server，否则同一引用换 url 就能重复导入）。
   - 未知键（不在 `enabled/url/server/headers/timeout/maxChars/when` 内）进 `ignoredKeys`。
   - 生成的行使 `formatHookServersForGuoba`，现有行在前、导入行按粘贴顺序追加。

## 验收要点

- `importEntries` 是纯函数：不 import 宿主、不读 `Config`、不写盘、无全局状态。
- 只有粘贴里出现的段才出现在返回值里；未出现的段字段不存在（不是 `undefined` 占位）。
- 校验顺序：先整段结构校验，再逐条校验，最后才生成行——任何一条不合法都不产生半截导入。
- 注入条目的 `server` 引用集合 = 现有 MCP 行名 ∪ 同批导入的服务器名，二者都要能通过。
- 未知键只记录不抛错；已知但对当前类型无效的字段（MCP 侧 `type`/`url`/`command`/`args`/`env`/`headers` 组合）仍抛错，行为不变。
- `node --check` 三个文件通过。
