import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const url = new URL('../utils/config.js', import.meta.url).href

function createConfigSandbox(t, input, prefix = 'provider-config-') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const dir = path.join(cwd, 'plugins/chatgpt-plugin/config')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify(input))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  return { cwd, dir, file }
}

function fixture(t, input) {
  const { cwd, dir, file } = createConfigSandbox(t, input, 'provider-config-')
  return { file, dir, run: (action = '') => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    globalThis.logger = { info() {}, error() {}, warn() {} }
    globalThis.redis = { get: async () => 'gemini' }
    const { Config, providerDefaults } = await import(${JSON.stringify(url)})
    ${action}
    process.stdout.write(JSON.stringify(Config.getConfig()))
  `], { cwd, encoding: 'utf8', timeout: 10000 })) }
}

test('旧配置备份落盘、专用模型拆分、重启稳定；旧失败回退只留备份', t => {
  const old = { geminiKey: 'fixture-key', geminiModel: 'main', gemini_vqa_model: 'small', geminiSearchModel: 'small', gemini_fallbackModel: 'old-backup', translateSource: 'gemini', groupReply: { provider: 'current', model: 'old-judge' }, responsesStore: false }
  const f = fixture(t, old)
  const first = f.run()
  const second = f.run()
  assert.deepEqual(first, second)
  assert.equal(first.modelProviders.gemini.length, 2)
  assert.equal(first.modelProviders.gemini[0].name, '默认')
  assert.equal(first.modelProviders.gemini[1].name, '默认-内容识别与搜索')
  assert.equal(first.defaultProviderId, first.modelProviders.gemini[0].id)
  assert.equal(first.imageProviderId, first.translateSource)
  assert.equal(first.imageProviderId, first.videoProviderId)
  assert.equal(first.imageProviderId, first.geminiSearchProviderId)
  assert.equal(first.fallbackProviderId, '')
  assert.equal(first.groupReply.provider, 'current')
  assert.equal(first.groupReply.model, undefined)
  assert.equal(first.avatarReply.provider, 'current')
  assert.equal(first.geminiKey, undefined)
  const backups = fs.readdirSync(f.dir).filter(name => name.includes('providers-backup'))
  assert.equal(backups.length, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, backups[0]), 'utf8')), old)
  assert.equal(first.modelProviders.responses[0].responsesStore, false)
})

test('固定判断模型迁移；改名保留引用，同类重名与跨协议备用拒绝且不部分保存', t => {
  const f = fixture(t, { groupReply: { provider: 'responses', model: 'judge' } })
  const state = f.run(`
    const saved = structuredClone(Config.getConfig())
    const invalid = structuredClone(saved)
    invalid.defaultProviderId = invalid.modelProviders.api[0].id
    invalid.fallbackProviderId = invalid.modelProviders.gemini[0].id
    assert.throws(() => Config.commit(invalid), /同一协议/)
    assert.deepEqual(Config.getConfig(), saved)
    const candidate = structuredClone(saved)
    candidate.modelProviders.gemini[0].name = '我的账号'
    Config.commit(candidate)
    const duplicate = structuredClone(candidate)
    duplicate.modelProviders.gemini.push({ ...duplicate.modelProviders.gemini[0], id: 'another-id' })
    assert.throws(() => Config.commit(duplicate), /重复/)
    const removed = structuredClone(candidate)
    removed.modelProviders.responses = []
    assert.throws(() => Config.commit(removed), /先改选/)
  `)
  assert.equal(state.modelProviders.responses.find(row => row.id === state.groupReply.provider).responsesModel, 'judge')
  assert.equal(f.run().modelProviders.gemini[0].name, '我的账号')
})

test('记忆召回判断已引用的模型不能删除，解除引用才可删', t => {
  const f = fixture(t, {})
  const result = f.run(`
    const candidate = structuredClone(Config.getConfig())
    candidate.memoryRecallProvider = candidate.modelProviders.claude[0].id
    Config.commit(candidate)
    const invalid = structuredClone(candidate)
    invalid.modelProviders.claude = []
    assert.throws(() => Config.commit(invalid), /记忆召回判断引用的模型提供商不存在/)
    assert.equal(Config.getConfig().memoryRecallProvider, candidate.memoryRecallProvider)
    invalid.memoryRecallProvider = ''
    Config.commit(invalid)
  `)
  assert.equal(result.memoryRecallProvider, '')
  assert.equal(result.modelProviders.claude.length, 0)
})

test('解除引用后可清空，保存失败不改变内存或磁盘', t => {
  const f = fixture(t, {})
  f.run(`
    const candidate = structuredClone(Config.getConfig())
    candidate.defaultProviderId = candidate.imageProviderId = candidate.videoProviderId = candidate.geminiSearchProviderId = candidate.translateSource = ''
    candidate.modelProviders = { api: [], responses: [], claude: [], gemini: [] }
    Config.commit(candidate)
    const before = fs.readFileSync('plugins/chatgpt-plugin/config/config.json', 'utf8')
    const rename = fs.renameSync
    fs.renameSync = () => { throw new Error('模拟磁盘故障') }
    assert.throws(() => Config.commit({ ...candidate, debug: !candidate.debug }), /保存失败/)
    fs.renameSync = rename
    assert.equal(Config.debug, candidate.debug)
    assert.equal(fs.readFileSync('plugins/chatgpt-plugin/config/config.json', 'utf8'), before)
  `)
  assert.deepEqual(f.run().modelProviders, { api: [], responses: [], claude: [], gemini: [] })
})

test('迁移备份失败时不覆盖原配置', t => {
  const f = fixture(t, { geminiKey: 'fixture-secret' })
  const before = fs.readFileSync(f.file, 'utf8')
  // 同名备份文件无法预知时间，使用只读配置路径上的 copyFile 边界故障。
  const code = `import fs from 'node:fs'; globalThis.logger={error(){},warn(){},info(){}}; globalThis.redis={get:async()=> 'gemini'}; fs.copyFileSync=()=>{throw new Error('backup-failed')}; await import(${JSON.stringify(url)})`
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: path.resolve(f.dir, '../../..'), stdio: 'pipe' }), /backup-failed/)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
})

test('已有表单但缺少版本时不补回旧来源或默认条目，显式开启官网续聊保留', t => {
  const modelProviders = { api: [], responses: [{ id: 'my-responses', name: '我的账号', responsesStore: true }], claude: [], gemini: [] }
  const f = fixture(t, { modelProviders, defaultProviderId: 'my-responses' })
  const first = f.run()
  assert.equal(first.providerConfigVersion, 1)
  assert.equal(first.defaultProviderId, 'my-responses')
  assert.equal(first.translateSource, '')
  assert.deepEqual(first.modelProviders.gemini, [])
  assert.equal(first.modelProviders.responses[0].responsesStore, true)
  assert.deepEqual(f.run(), first)
})

test('角色动图引用的提供商未解除前不能删除', t => {
  const f = fixture(t, {})
  const state = f.run(`
    const candidate = structuredClone(Config.getConfig())
    candidate.avatarReply = { ...candidate.avatarReply, provider: candidate.modelProviders.claude[0].id }
    Config.commit(candidate)
    const removed = structuredClone(candidate)
    removed.modelProviders.claude = []
    assert.throws(() => Config.commit(removed), /角色动图引用的模型提供商不存在/)
  `)
  assert.equal(state.avatarReply.provider, state.modelProviders.claude[0].id)
})

test('Gemini 提供商默认补齐回复通道三态字段，旧双键丢弃后回落 off，非法值不打开协议且不改写 thinkingLevel', t => {
  const modelProviders = {
    api: [],
    responses: [],
    claude: [],
    gemini: [
      { id: 'gemini-legacy', name: '旧条目', geminiKey: 'k1', geminiModel: 'gemini-2.5-pro', geminiThinkingLevel: 'high' },
      // 合并前的双键形态：不做等价映射，两个旧键都不许漏进重建后的行
      { id: 'gemini-old-keys', name: '旧双键', geminiKey: 'k2', geminiModel: 'gemini-2.5-flash', geminiReplyChannel: true, geminiReplyChannelStyle: 'neutral', geminiThinkingLevel: 'medium' },
      { id: 'gemini-bad-mode', name: '非法三态', geminiKey: 'k3', geminiModel: 'gemini-2.5-flash', geminiReplyChannelMode: 'invalid-mode' },
      { id: 'gemini-bool-mode', name: '布尔三态', geminiKey: 'k4', geminiModel: 'gemini-2.5-flash', geminiReplyChannelMode: true }
    ]
  }
  const f = fixture(t, { providerConfigVersion: 1, modelProviders, defaultProviderId: 'gemini-legacy' })
  const loaded = f.run()
  const legacy = loaded.modelProviders.gemini.find(row => row.id === 'gemini-legacy')
  const oldKeys = loaded.modelProviders.gemini.find(row => row.id === 'gemini-old-keys')
  const badMode = loaded.modelProviders.gemini.find(row => row.id === 'gemini-bad-mode')
  const boolMode = loaded.modelProviders.gemini.find(row => row.id === 'gemini-bool-mode')

  assert.equal(legacy.geminiReplyChannelMode, 'off')
  assert.equal(legacy.geminiThinkingLevel, 'high')

  assert.equal(oldKeys.geminiReplyChannelMode, 'off')
  assert.equal(Object.hasOwn(oldKeys, 'geminiReplyChannel'), false)
  assert.equal(Object.hasOwn(oldKeys, 'geminiReplyChannelStyle'), false)
  assert.equal(oldKeys.geminiThinkingLevel, 'medium')

  assert.equal(badMode.geminiReplyChannelMode, 'off')
  // 布尔不是三态的合法值：旧开关值即使被写进新键也不能把协议打开
  assert.equal(boolMode.geminiReplyChannelMode, 'off')

  const updated = f.run(`
    const candidate = structuredClone(Config.getConfig())
    const first = candidate.modelProviders.gemini.find(row => row.id === 'gemini-legacy')
    const second = candidate.modelProviders.gemini.find(row => row.id === 'gemini-old-keys')
    first.geminiReplyChannelMode = 'neutral'
    second.geminiReplyChannelMode = 'unknown'
    Config.commit(candidate)
  `)
  const firstAfter = updated.modelProviders.gemini.find(row => row.id === 'gemini-legacy')
  const secondAfter = updated.modelProviders.gemini.find(row => row.id === 'gemini-old-keys')
  assert.equal(firstAfter.geminiReplyChannelMode, 'neutral')
  assert.equal(firstAfter.geminiThinkingLevel, 'high')
  assert.equal(secondAfter.geminiReplyChannelMode, 'off')
  assert.equal(secondAfter.geminiThinkingLevel, 'medium')
  // 重载幂等
  assert.deepEqual(f.run(), updated)

  // 旧键随整行写盘消失：只在内存里重建不算数，磁盘上的条目也不能留旧字段
  const onDisk = JSON.parse(fs.readFileSync(f.file, 'utf8'))
  const diskRow = onDisk.modelProviders.gemini.find(row => row.id === 'gemini-old-keys')
  assert.equal(Object.hasOwn(diskRow, 'geminiReplyChannel'), false)
  assert.equal(Object.hasOwn(diskRow, 'geminiReplyChannelStyle'), false)
})

const moduleUrl = relativePath => new URL(relativePath, import.meta.url).href

function runGuoba(t, input) {
  const { cwd, file } = createConfigSandbox(t, input, 'provider-guoba-')

  const run = (code = '') => {
    const script = `
      import { mock } from 'node:test'
      globalThis.logger = { info() {}, warn() {}, error() {} }
      globalThis.redis = { get: async () => null }
      mock.module(${JSON.stringify(moduleUrl('../utils/tts.js'))}, {
        namedExports: { speakers: [], vits_emotion_map: [] }
      })
      mock.module(${JSON.stringify(moduleUrl('../utils/tts/microsoft-azure.js'))}, {
        namedExports: { supportConfigurations: [] }
      })
      const { supportGuoba } = await import(${JSON.stringify(moduleUrl('../guoba.support.js'))})
      const guoba = supportGuoba().configInfo
      const Result = {
        ok: (result, message) => ({ ok: true, message }),
        error: message => ({ ok: false, message })
      }
      const returned = await (async () => {
        ${code}
      })()
      const geminiForm = guoba.schemas.find(s => s.field === 'modelProviders.gemini')
      const topFields = guoba.schemas.map(s => s.field).filter(Boolean)
      process.stdout.write(JSON.stringify({
        returned,
        topFields,
        geminiSchemas: geminiForm?.componentProps?.schemas || [],
        displayed: await guoba.getConfigData()
      }))
      process.exit(0)
    `
    return JSON.parse(execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
      cwd, encoding: 'utf8', timeout: 20000
    }))
  }
  return { file, run }
}

test('锅巴 Gemini 子表单只暴露单个回复通道三态下拉，不加全局开关，保存与重载幂等', t => {
  const initial = {
    providerConfigVersion: 1,
    modelProviders: {
      api: [],
      responses: [],
      claude: [],
      gemini: [
        { id: 'g-roleplay', name: '角色对话', geminiKey: 'k1', geminiModel: 'gemini-2.5-pro', geminiThinkingLevel: 'high' },
        { id: 'g-vision', name: '普通识图', geminiKey: 'k2', geminiModel: 'gemini-2.5-flash', geminiThinkingLevel: '' }
      ]
    },
    defaultProviderId: 'g-roleplay',
    imageProviderId: 'g-vision',
    videoProviderId: 'g-vision',
    geminiSearchProviderId: 'g-vision',
    translateSource: 'g-vision'
  }
  const g = runGuoba(t, initial)
  const before = g.run()

  assert.equal(before.topFields.includes('geminiReplyChannelMode'), false)

  const modeField = before.geminiSchemas.find(s => s.field === 'geminiReplyChannelMode')
  assert.ok(modeField, 'Gemini 子表单应暴露 geminiReplyChannelMode')
  assert.equal(modeField.component, 'Select')
  assert.equal(modeField.defaultValue, 'off')
  assert.match(modeField.bottomHelpMessage || '', /思考程度.*low/)
  assert.match(modeField.bottomHelpMessage || '', /原生搜索.*代码执行.*旁路/)
  assert.match(modeField.bottomHelpMessage || '', /关闭时按普通 Gemini 请求发送/)
  assert.match(modeField.bottomHelpMessage || '', /只影响协议外壳/)
  assert.match(modeField.bottomHelpMessage || '', /敏感词检测/)
  assert.match(modeField.bottomHelpMessage || '', /SoliUmbra/)
  // 合并后不能再留「依赖另一个控件才生效」的措辞
  assert.doesNotMatch(modeField.bottomHelpMessage || '', /仅在开启回复通道协议时生效/)
  assert.deepEqual(
    (modeField.componentProps?.options || []).map(o => [o.value, o.label]),
    [['off', '关闭'], ['meow', '猫神原味（meow）'], ['neutral', '中性通道（neutral）']]
  )
  // 旧的两个控件不能再出现在子表单里，否则用户会看到两个入口写同一件事
  assert.equal(
    before.geminiSchemas.some(s => s.field === 'geminiReplyChannel' || s.field === 'geminiReplyChannelStyle'),
    false
  )

  const saved = g.run(`
    const current = await guoba.getConfigData()
    const nextGemini = structuredClone(current.modelProviders.gemini)
    nextGemini[0].geminiReplyChannelMode = 'neutral'
    nextGemini[1].geminiReplyChannelMode = 'off'
    return await guoba.setConfigData({ 'modelProviders.gemini': nextGemini }, { Result })
  `)
  assert.equal(saved.returned.ok, true)
  assert.equal(saved.displayed.modelProviders.gemini[0].geminiReplyChannelMode, 'neutral')
  assert.equal(saved.displayed.modelProviders.gemini[0].geminiThinkingLevel, 'high')
  assert.equal(saved.displayed.modelProviders.gemini[1].geminiReplyChannelMode, 'off')

  const reloaded = g.run()
  assert.deepEqual(reloaded.displayed.modelProviders.gemini, saved.displayed.modelProviders.gemini)
})
