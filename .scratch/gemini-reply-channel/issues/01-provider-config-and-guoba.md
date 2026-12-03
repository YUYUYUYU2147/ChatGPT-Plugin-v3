# 01: 提供商配置与锅巴面板接入（`geminiReplyChannel` 与 `geminiReplyChannelStyle`）

**What to build:** 在 Gemini 提供商条目级配置（`modelProviders.gemini`）与锅巴子表单中新增**回复通道协议**开关与风格选择，并将配置安全透传至 Gemini 客户端构造/调用入口，使 Bot 主人能够按单个 Gemini 提供商条目独立启停和切换风格，而不影响识图、原生搜索或其他普通 Gemini 条目。

**Blocked by:** None（可立即开工）

**Status:** done

## Acceptance Checklist

- [x] `modelProviders.gemini` 的提供商默认字段与规范化逻辑新增 `geminiReplyChannel`（Boolean，默认 `false`）与 `geminiReplyChannelStyle`（`'meow' | 'neutral'`，默认 `'meow'`）；非法的风格值在加载/规范化时回退为 `'meow'`。
- [x] `guoba.support.js` 的 `modelProviders.gemini` 子表单暴露上述两个字段（不作为全局对话开关，也不新增深度思考开关）；`geminiReplyChannel` 的帮助文案明确提示「开启后推荐将上方思考程度设为 `low`」。
- [x] 开启 `geminiReplyChannel` 时，运行时**不**自动覆盖或改写用户已配置的 `geminiThinkingLevel`。
- [x] `Core` 在进入 Gemini 路径时，将当前命中提供商条目的 `geminiReplyChannel` 与 `geminiReplyChannelStyle` 传入 Gemini 客户端选项；非 Gemini 提供商（OpenAI / Responses / Claude）不受任何影响。
- [x] 复用配置与锅巴测试缝隙（参照 `test/providerConfig.test.js`）验证：旧配置加载自动补齐默认值、锅巴 schema 包含两项字段、保存与重载幂等、多 Gemini 提供商条目间配置互不串扰；新增或更新的测试接入对应 `test:*` 脚本且 `node test/lint.check.mjs` 通过。

## Comments

- 验收 1：`test/providerConfig.test.js` — `Gemini 提供商默认补齐回复通道协议字段，非法风格回退为 meow，多条目互不串扰且不改写 thinkingLevel`
- 验收 2：`test/providerConfig.test.js` — `锅巴 Gemini 子表单暴露回复通道协议开关与风格，不加全局开关，保存与重载幂等`
- 验收 3：`test/providerConfig.test.js` 上述两条用例 + `test/groupReplyCore.test.mjs` — `Core 进入 Gemini 路径按命中条目透传回复通道协议配置且不改写 thinkingLevel，非 Gemini 不受影响`
- 验收 4：`test/groupReplyCore.test.mjs` — `Core 进入 Gemini 路径按命中条目透传回复通道协议配置且不改写 thinkingLevel，非 Gemini 不受影响`
- 验收 5：`npm.cmd run check` 全绿（含 `checkSyntax.mjs`、`pathLeak.check.mjs`、`lint.check.mjs`、`test:config`、`test:group-reply` 等全部 13 个套件）

## References

- 父规格：`.scratch/gemini-reply-channel/spec.md`
- 架构决策：`docs/adr/0017-reply-channel-projection.md`
- 术语定义：`GLOSSARY.md`

## 后续变更

- 上文两个字段已合并为单个三态字段 `geminiReplyChannelMode`（`'off' | 'meow' | 'neutral'`，默认 `'off'`），旧键不迁移、回落关闭。本节之前的勾选项与验收记录保留为当时的实现记录，当前口径见 `.scratch/gemini-reply-channel-mode/spec.md`。
