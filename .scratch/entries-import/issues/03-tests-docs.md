# 03: 测试改名与扩充、文档同步

Status: done（2026-11-08：改名与扩充完成，`npm run check` EXIT=0）
Blocked by: 01, 02
涉及：`test/entryImport.test.mjs`、`test/entryImportSave.test.mjs`、`package.json`、`docs/agent-guides/configuration.md`

## 做什么

1. **测试文件改名**（文件名不能跟着旧键名撒谎）：
   - `mcpServersImport.test.mjs` → `entryImport.test.mjs`
   - `mcpServersImportSave.test.mjs` → `entryImportSave.test.mjs`
   - `package.json`：`test:mcpServersImport` → `test:entryImport`（同一行指向新文件），`test:config` 里的保存链路文件同步改名，`check` 链里的脚本名同步。
2. **纯函数测试**在原有 19 例 MCP 断言基础上补：
   - 五种粘贴形状（`{"mcpServers"}` / `{"hookServers"}` / 两者混合 / 裸映射 / 裸数组）
   - 混合时注入条目用 `server` 引用同批导入的服务器（应通过）
   - `server` 引用不存在的名字 → 点名报错
   - 注入条目：缺 `url` 与 `server`、`when` 非法、`timeout`/`maxChars` 非正数、`headers` 不是对象、同址与现有行重复、本批内两条同址
   - `hookServers` 值不是数组、两段皆空、`null` / 标量输入
   - 未知键分别出现在 MCP 条目与注入条目时都进 `ignoredKeys`
   - 空白输入无副作用、超 64KB 报错（沿用既有断言，路径改为经 `importEntries`）
3. **保存链路测试**在原有 4 例基础上补：
   - 只贴注入条目：`config.json` 的 `hookServers` 出现该条目且 `when`/字段落库正确，`getConfigData()` 读回的行对得上
   - 只贴注入条目且传入空的 `mcpServers: []`：写盘后服务器列表仍为空（不复活）
   - 混合导入：服务器与注入条目一次都落库
   - 注入条目同址重复：`Result.error`、配置文件不变
   - `entriesImport` 不落盘、`getConfigData()` 回空串（原断言改名）
4. **`docs/agent-guides/configuration.md`** 那条瞬时段说明改写为两类共用：字段名换成 `entriesImport`、支持两类片段、只写回粘贴里出现的段（含「删光服务器行后只贴注入条目不得复活」这一条不变式）、重名/同址报错、未知键在成功提示里列出；路径指针里的测试文件名同步改名。
5. **`.scratch/mcp-servers-import/spec.md`** 顶部补一行指向本 spec（范围扩展），避免后人以为它仍是全部。

## 验收要点

- 每个 `test:*` 都被 `check` 调用，脚本里引用的文件都真实存在（风格检查规则 3/4/5）。
- 测试只断言外部行为：`importEntries` 的返回值、写盘内容、`getConfigData()` 的回填值；不断言内部辅助函数。
- 原有 MCP 断言一条都不许删；改名只是换文件与脚本名。
- `npm run test:entryImport` 与 `npm run check` 全绿；面板视觉渲染不做自动化，交付说明里标注未验证。

## 第二轮评审后补的用例

- 单段为空（`{"mcpServers": {}}`、`{"hookServers": []}`）各自报错，覆盖没有被「两段皆空」吞掉
- `mcpServers` 值不是对象（数组 / 标量）
- `env`/`headers` 卫生：空键丢弃、键含 `=` 拒绝、键值含换行拒绝（MCP 与注入条目两侧）
- `timeout`/`maxChars` 传布尔或数组必须拒绝（`Number()` 会把它们变成 1）
- 注入条目的 `url`/`server` 落表前去首尾空白
- 保存链路：表单没带 `mcpServers` 键时只导注入条目，服务器表保持原样（既不清空也不重建）
