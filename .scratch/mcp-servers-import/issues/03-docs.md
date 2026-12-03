# 03: 配置指南记录「瞬时 UI 字段」例外

Status: done（2026-11-08：已按评审修正「sse 兜底」的归属，见 ticket 01 的评审记录）
Blocked by: 02
涉及：`docs/agent-guides/configuration.md`

## 做什么

在该文档「配置系统」小节补一条 bullet（与既有 GSubForm 规则相邻），内容必须覆盖：

- `mcpServersImport` 是**瞬时 UI 字段**：不进 `defaultConfig`、不写盘、`getConfigData()` 恒返回空串（前端保存成功后重新拉配置并回填，空串即清空输入框）。
- 明确它是「新增面板字段必须同步 schema / `getConfigData()` / `setConfigData()` 三处」那条规则的例外，后续整理不要把它「补全」成持久化键。
- 导入在 `setConfigData` 主循环之前预扫并直接改写待序列化的行数组，**不依赖 `Object.entries` 的字段顺序**（面板里换位置就失效）。
- 重名不覆盖：抛错即整次保存失败，无部分导入。
- 缺 `type` 且有 `url` 时按 `http` 推断（生态约定），面板手工新增行的 `sse` 默认不变——两处默认值不同是刻意的。

## 验收要点

- 只加这一条，不顺手改邻近条文。
- 文中引用的仓库内路径必须真实存在（`test/lint.check.mjs` 规则 7 会报错）。
