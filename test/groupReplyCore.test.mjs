import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createToolForwardMock } from './fixtures/toolForwardMock.mjs'

// 隔离工具、框架和 provider 边界；实际执行 Core 的各 provider 请求组装与 SubLLM 调用。
// 按 import 列表提供未使用工具的桩，避免导入整个宿主；这里不是源码断言。
const source = fs.readFileSync(new URL('../model/core.js', import.meta.url), 'utf8')
const defaultMessageTriggerArgs = []
for (const [, name, path] of source.matchAll(/import \{ (\w+) \} from '(\.\.\/utils\/(?:tools|anythingllm)\/[^']+)'/g)) {
  if (name === 'mergeTrustedToolArgs' || name === 'DefaultMessageTriggerTool' || name === 'APTool') continue
  mock.module(path, { namedExports: { [name]: class { constructor() { throw new Error(`不应收集工具 ${name}`) } } } })
}
mock.module('../utils/tools/APTool.js', { namedExports: { APTool: class {
  constructor() { this.name = 'draw'; this.description = '绘图'; this.parameters = { type: 'object', properties: {} } }
  function() { return { name: this.name, description: this.description, parameters: this.parameters } }
} } })
mock.module('../utils/tools/DefaultMessageTriggerTool.js', { namedExports: { DefaultMessageTriggerTool: class {
  constructor() {
    this.name = 'triggerDefaultMessage'
    this.description = '测试工具'
    this.parameters = { type: 'object', properties: {} }
    this.allowedKeywords = new Set(['测试关键词'])
    this.func = async args => { defaultMessageTriggerArgs.push(args); return '已触发' }
  }
  function() { return { name: this.name, description: this.description, parameters: this.parameters } }
} } })
mock.module('../utils/common.js', { namedExports: {
  extractContentFromFile() {}, formatDate: () => '现在', parseSourceImg() {}, getMasterQQ: async () => [],
  getUin: e => e.self_id, getUserData: async () => ({}), normalizeChatMode: mode => mode, sleep: async () => {}
} })
mock.module('../../../lib/common/common.js', { defaultExport: { sleep: async () => {} } })
mock.module('../utils/mcp.js', { defaultExport: {} })
// toolForward 统一测试桩（fixtures/toolForwardMock.mjs）
const toolForwardMock = createToolForwardMock()
mock.module('../utils/toolForward.js', { namedExports: toolForwardMock.namedExports })
mock.module('../utils/proxy.js', { namedExports: { async newFetch() { return { ok: true } } } })
mock.module('../utils/hostedTools.js', { namedExports: { getEnabledHostedBuiltinTools: () => [{ requestTool: { type: 'web_search', name: 'web_search' } }] } })
const requests = []
let remainingContextFailures = 0
let scriptedReply
for (const [path, name, provider] of [
  ['../utils/openai/chatgpt-api.js', 'ChatGPTAPI', 'api'],
  ['../utils/openai/responses-api.js', 'ResponsesAPI', 'responses'],
  ['../client/ClaudeAPIClient.js', 'ClaudeAPIClient', 'claude'],
  ['../client/CustomGoogleGeminiClient.js', 'CustomGoogleGeminiClient', 'gemini']
]) {
  mock.module(path, { namedExports: { [name]: class {
    constructor(options) { this.options = options; this.tools = [] }
    addTools(tools) { this.tools.push(...tools) }
    async sendMessage(prompt, options) {
      requests.push({ provider, prompt, options: { ...options }, clientOptions: this.options, tools: this.tools })
      if (scriptedReply) { await this.options.fetch('https://fixture.invalid', {}); return scriptedReply(this.options, options, provider) }
      if (remainingContextFailures > 0) {
        remainingContextFailures--
        throw new Error('请求失败：context_length_exceeded')
      }
      return { text: '正常回复', id: 'id' }
    }
  } } })
}
globalThis.logger = { info() {}, debug() {}, warn() {}, error() {}, mark() {} }
globalThis.redis = { get: async () => null, set: async () => 'OK' }
const { Config, providerDefaults } = await import('../utils/config.js')
Object.assign(Config.getConfig(), {
  tts_First_person: '测试称呼', smartMode: true, debug: false, enableGroupContext: false, claudeApiKey: 'test-key',
  geminiEnableGoogleSearch: true, geminiEnableCodeExecution: true, groupContextLength: 20
})
Object.assign(Config.getConfig(), {
  modelProviders: Object.fromEntries(Object.entries(providerDefaults).map(([type, fields]) => [type, [{ ...fields, id: type, name: type, claudeApiKey: 'test-key', geminiKey: 'test-key', apiKey: 'test-key', responsesApiKey: 'test-key' }]])),
  defaultProviderId: 'api'
})
Object.assign(Config.getConfig().modelProviders.gemini[0], { geminiEnableGoogleSearch: true, geminiEnableCodeExecution: true })
const { default: core } = await import('../model/core.js')
const { SubLLM } = await import('../model/SubLLM.js')
const { msgHistoryMgr } = await import('../model/Onebot11_MessageHistoryManager.js')
const event = { isGroup: true, group_id: '100', self_id: '999', user_id: '123', sender: { user_id: '123', role: 'member' }, reply() {} }

function groupHistoryFixture() {
  const historyCalls = []
  const selected = { ...event, message_id: 'selected-message', seq: 101, time: 1, raw_message: '你们知道啥情况吗' }
  // 被选消息已落在最新窗口之外，仍应完整读取最新窗口，不能挤掉新消息来补旧事件。
  const latest = Array.from({ length: Config.groupContextLength }, (_, index) => ({
    message_id: `latest-${index}`, time: index + 2, sender: { ...event.sender }, raw_message: `最近消息${index}`
  }))
  latest.at(-2).raw_message = '蓝牙耳机'
  latest.at(-1).raw_message = '打游戏突然没声音了，但是麦克风还能用'
  selected.group = {
    group_id: selected.group_id, name: '测试群', pickMember: () => ({ card: '派蒙' }),
    async getChatHistory(seq, count) {
      historyCalls.push({ seq, count })
      if (seq === 0) return latest.slice(-count)
      return Array.from({ length: count }, (_, index) => ({
        message_id: `old-${index}`, time: 0, sender: { ...event.sender }, raw_message: '之前的无关话题'
      }))
    }
  }
  return { selected, latest, historyCalls }
}

const groupAutoReplyPrompt = `【群聊自主回复】
本次不是答题，而是群里的插话：下面这条消息不是发给你的，没有 @ 你，没有人问你，也没有人在等你的回答，它只是群里刚出现、值得接一句的话。
- 把它当你开口的由头，不要当问题回答。不要解释自己知不知道、玩没玩过、在不在场；不要为被讨论的人或事物辩解、澄清、下结论。
- 不要复述原话，也不要用「你说得对／你说错了」这类对着它表态的句式；直接说自己的看法。
- 不要用「你」去承接这句话，要指代时用「你们」「大家」。引用只是标出你在接哪一句，不代表对方在跟你说话。
- 像普通群友插话：可以说自己的看法、喜好、吐槽、联想，也可以顺着话题向群里抛一句问题；一到两句，别写成解答。
- 拿不准是谁在跟谁说话时，当作旁听到的闲聊。如果消息里明确叫了你的名字，才按正常对话回应。不要提到这条说明，也不要输出判断过程。`

for (const provider of ['api', 'responses', 'claude', 'gemini']) {
  test(`${provider} 仅群聊自主回复在系统提示词末尾附加交流对象说明`, async () => {
    const { selected } = groupHistoryFixture()
    await core.sendMessage(selected.raw_message, {}, provider, selected, {
      enableSmart: false, groupAutoReply: true,
      settings: { enableGroupContext: true, groupContextFromLatest: true }
    })
    const system = requests.at(-1).options.system || requests.at(-1).options.systemMessage || requests.at(-1).options.instructions
    assert.ok(system.endsWith(groupAutoReplyPrompt))
    assert.equal(system.split('【群聊自主回复】').length - 1, 1)
    assert.match(system, /最近消息/)
    // 自主回复不能再断言「现在问你的人就是 TA」，否则与末尾的插话说明互相矛盾
    assert.doesNotMatch(system, /who asks you now is/)
    assert.match(system, /latest message is from .*not necessarily addressed to you/)
    // 一对一的群上下文提示语（「回答问题」「不要把我和其他人弄混」）不适用于插话
    assert.doesNotMatch(system, /回答问题的时候要主动参考/)
    assert.match(system, /只用来理解大家在聊什么/)

    await core.sendMessage(selected.raw_message, {}, provider, selected, {
      enableSmart: false, settings: { enableGroupContext: true, groupContextFromLatest: true }
    })
    const normalSystem = requests.at(-1).options.system || requests.at(-1).options.systemMessage || requests.at(-1).options.instructions
    assert.doesNotMatch(normalSystem, /【群聊自主回复】/)
    // 普通对话保持原措辞与提示语
    assert.match(normalSystem, /who asks you now is/)
    assert.match(normalSystem, /不要把我和其他人弄混/)
    assert.doesNotMatch(normalSystem, /只用来理解大家在聊什么/)
  })

  test(`${provider} 自主回复使用群内最新补充信息，普通回复仍从原消息读取记录`, async () => {
    const { selected, latest, historyCalls } = groupHistoryFixture()
    await core.sendMessage(selected.raw_message, {}, provider, selected, {
      enableSmart: false, settings: { enableGroupContext: true, groupContextFromLatest: true }
    })
    const request = requests.at(-1)
    const system = request.options.system || request.options.systemMessage || request.options.instructions
    assert.deepEqual(request.prompt, provider === 'responses' ? [{ role: 'user', content: selected.raw_message }] : selected.raw_message)
    assert.match(system, /蓝牙耳机/)
    assert.match(system, /打游戏突然没声音了，但是麦克风还能用/)
    assert.match(system, /messageId: latest-0/)
    assert.doesNotMatch(system, /messageId: selected-message/)
    assert.deepEqual(historyCalls, [{ seq: 0, count: latest.length }])
    assert.equal(selected.message_id, 'selected-message')
    assert.equal(selected.seq, 101)

    await core.sendMessage(selected.raw_message, {}, provider, selected, {
      enableSmart: false, settings: { enableGroupContext: true }
    })
    const normalRequest = requests.at(-1)
    const normalSystem = normalRequest.options.system || normalRequest.options.systemMessage || normalRequest.options.instructions
    assert.match(normalSystem, /messageId: selected-message/)
    assert.doesNotMatch(normalSystem, /蓝牙耳机/)
    assert.deepEqual(historyCalls.at(-1), { seq: 101, count: latest.length - 1 })
  })

  test(`${provider} 显式禁用本地和内置 tools，保留普通提示词与模型参数`, async () => {
    const geminiRow = Config.getConfig().modelProviders.gemini[0]
    const prevReplyChannelMode = geminiRow.geminiReplyChannelMode
    if (provider === 'gemini') geminiRow.geminiReplyChannelMode = 'meow'
    try {
      const result = await core.sendMessage('问题', {}, provider, event, { disableTools: true })
      assert.equal(result.text, '正常回复')
      const request = requests.at(-1)
      assert.deepEqual(request.tools, [])
      assert.equal(request.options.completionParams?.tools, undefined)
      assert.equal(request.options.search || false, false)
      assert.equal(request.options.codeExecution || false, false)
      if (provider === 'gemini') assert.equal(request.options.geminiReplyChannel, false)
      assert.equal(Config.smartMode, true)
      if (provider === 'api') assert.match(request.options.systemMessage, /^You are 测试称呼 /)
      assert.ok(request.options.system || request.options.systemMessage || request.options.instructions)
    } finally {
      geminiRow.geminiReplyChannelMode = prevReplyChannelMode
    }
  })

  test(`${provider} 判断使用独立系统提示词且不带 tools`, async () => {
    await new SubLLM({ provider, model: 'judge-model', apiKey: 'test-key', systemPrompt: '只做判断' }).chat('记录')
    const request = requests.at(-1)
    assert.deepEqual(request.tools, [])
    assert.equal(request.options.completionParams?.tools, undefined)
    assert.equal(request.options.search || false, false)
    assert.equal(request.options.codeExecution || false, false)
    assert.equal(request.options.system || request.options.instructions || request.clientOptions.systemMessage, '只做判断')
  })
}

test('最新群记录为空或条数为零时，不把被引用的旧消息补进上下文', async () => {
  const { selected, historyCalls } = groupHistoryFixture()
  assert.deepEqual(await msgHistoryMgr.getGroupHistoryContext(selected, 0, { fromLatest: true }), [])
  assert.deepEqual(historyCalls, [])
  selected.group.getChatHistory = async () => []
  assert.deepEqual(await msgHistoryMgr.getGroupHistoryContext(selected, 20, { fromLatest: true }), [])
  assert.equal(selected.message_id, 'selected-message')
})

test('群聊合成事件没有消息标识时，仍能读取群历史且不把提醒当历史条目', async () => {
  const { latest } = groupHistoryFixture()
  // 定时提醒 / 戳一戳这类合成事件不是群里的真实消息：没有 message_id、seq、raw_message。
  // 历史接口返回的消息这些字段是齐的（NapCat 必填），缺字段的只有我们拼的 e，
  // 所以它既不能当翻页起点，也不能作为历史条目渲染——曾经 raw_message.startsWith
  // 直接抛错，整段群历史被 catch 丢弃，日志只剩「获取群聊聊天记录失败」。
  const reminder = {
    isGroup: true, group_id: '100', self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member', nickname: '定时任务' },
    message: [], reply() {},
    group: {
      group_id: '100', name: '测试群', pickMember: () => ({ card: '派蒙' }),
      async getChatHistory(seq, count) {
        return seq === 0 ? latest.slice(-count) : []
      }
    }
  }
  await core.sendMessage('叮！您设定的定时提醒：', {}, 'api', reminder, {
    enableSmart: false, settings: { enableGroupContext: true }
  })
  const system = requests.at(-1).options.systemMessage
  assert.match(system, /蓝牙耳机/)
  assert.match(system, /打游戏突然没声音了，但是麦克风还能用/)
  assert.doesNotMatch(system, /说：undefined/)
  assert.doesNotMatch(system, /messageId: undefined/)
})

test('没有消息标识的合成事件不进入群历史', async () => {
  const { selected, latest, historyCalls } = groupHistoryFixture()
  const synthetic = { ...selected, message_id: undefined, seq: undefined, time: undefined, raw_message: undefined }

  const chats = await msgHistoryMgr.getGroupHistoryContext(synthetic, 20)

  // 没有 seq 就走最新一页（message_seq 传 0），并取满整个窗口
  assert.deepEqual(historyCalls, [{ seq: 0, count: 20 }])
  assert.equal(chats.length, latest.length)
  assert.ok(!chats.includes(synthetic))
  assert.ok(chats.every(chat => typeof chat.raw_message === 'string'))
  assert.deepEqual(await msgHistoryMgr.getGroupHistoryContext({ ...synthetic, group: undefined }, 20), [])
})

for (const provider of ['api', 'responses']) {
  test(`${provider} 上下文超限不再压缩重试：只请求一次，清该通道会话并结束对话`, async t => {
    const { selected, historyCalls } = groupHistoryFixture()
    const deleted = []
    const previousDel = globalThis.redis.del
    globalThis.redis.del = async key => { deleted.push(String(key)); return 1 }
    t.after(() => {
      if (previousDel) globalThis.redis.del = previousDel
      else delete globalThis.redis.del
      remainingContextFailures = 0
    })
    remainingContextFailures = 2
    const requestStart = requests.length
    const replies = []
    // sendMessage 的 this 是插件实例（负责真正发消息）；测试里只提供 reply 即可
    const owner = { reply: async text => { replies.push(String(text)) } }

    // 已对用户明说「本次对话结束」，因此不抛错、也不再回退重试，直接返回 null
    const result = await core.sendMessage.call(owner, selected.raw_message, {}, provider, selected, {
      allowFallback: false, enableSmart: false, settings: { enableGroupContext: true, groupContextFromLatest: true }
    })
    assert.equal(result, null)

    assert.equal(requests.length - requestStart, 1, '超限后不再按递减窗口重试')
    assert.equal(historyCalls.length, 1, '不再用不同窗口长度重建群记录')
    assert.ok(replies.some(text => text.includes('字数超限')), '要告知用户本次对话已结束')
    // 删的必须是 apps/chat.js 落盘用的那套 V2 键：旧格式早已无人写入，删了等于没删
    assert.equal(deleted.length, 2, `预期删会话与情绪两条键，实际 ${deleted.join(', ')}`)
    assert.match(deleted[0], new RegExp(`^CHATGPT:CONVERSATIONS_V2:${provider}:.+:123$`))
    assert.equal(deleted[1], 'CHATGPT:WRONG_EMOTION:123')
  })
}

test('群合并开启时超限清的是群维度会话键', async t => {
  const { selected } = groupHistoryFixture()
  const deleted = []
  const previousDel = globalThis.redis.del
  const cfg = Config.getConfig()
  const previousMerge = cfg.groupMerge
  globalThis.redis.del = async key => { deleted.push(String(key)); return 1 }
  cfg.groupMerge = true
  t.after(() => {
    if (previousDel) globalThis.redis.del = previousDel
    else delete globalThis.redis.del
    cfg.groupMerge = previousMerge
    remainingContextFailures = 0
  })
  remainingContextFailures = 1
  const replies = []
  const result = await core.sendMessage.call({ reply: async text => { replies.push(String(text)) } }, selected.raw_message, {}, 'api', selected, {
    allowFallback: false, enableSmart: false, settings: { enableGroupContext: true }
  })
  assert.equal(result, null)
  assert.match(deleted[0], /^CHATGPT:CONVERSATIONS_V2:api:.+:100$/)
  assert.equal(deleted[1], 'CHATGPT:WRONG_EMOTION:123')
  assert.ok(replies.some(text => text.includes('字数超限')))
})

test('显式禁用工具后，正常调用仍可使用原有 provider 内置工具', async () => {
  for (const provider of ['responses', 'claude', 'gemini']) {
    await core.sendMessage('问题', {}, provider, event, { enableSmart: false })
    const request = requests.at(-1)
    if (provider === 'responses') assert.equal(request.options.completionParams.tools[0].type, 'web_search')
    if (provider === 'claude') assert.equal(request.tools[0].type, 'web_search')
    if (provider === 'gemini') {
      assert.equal(request.options.search, true)
      assert.equal(request.options.codeExecution, true)
    }
  }
})

test('私聊工具上下文缺少 group_id 时使用发送者 ID，不传字面 undefined', async t => {
  const config = Config.getConfig()
  const keys = [
    'enableDefaultMessageTriggerTool', 'serpSourceArr', 'toolDefaultArr', 'toolGameQueryArr',
    'drawToolsArr', 'enableMcp', 'toolGroupAdminArr', 'disable_sendMessage_tool', 'disable_SendAvatarTool',
    'switch_atOtherUserTool', 'poke_userIDs', 'agent_MarkmapToolSwitch', 'agent_SandboxSwitch',
    'agent_LocalSandboxSwitch', 'agent_RemoteSandboxSwitch', 'agent_VercelSandboxSwitch', 'getPixivTool',
    'switch_EmojiTool', 'enableMemory', 'enableEmojiLikeTool', 'mediaRecognitionGeminiTool',
    'viewForwardMsgTool', 'ScheduleTask_Tool', 'TTSAudio_Tool', 'generateMathRender_ToolSwitch',
    'generateHtml_ToolSwitch', 'generateGraphCalculator_ToolSwitch', 'anythingllm_enable'
  ]
  const previous = Object.fromEntries(keys.map(key => [key, config[key]]))
  t.after(() => {
    Object.assign(config, previous)
    scriptedReply = undefined
    defaultMessageTriggerArgs.length = 0
  })

  Object.assign(config, {
    enableDefaultMessageTriggerTool: true,
    serpSourceArr: [], toolDefaultArr: [], toolGameQueryArr: [], drawToolsArr: [],
    enableMcp: false, toolGroupAdminArr: [], disable_sendMessage_tool: true, disable_SendAvatarTool: true,
    switch_atOtherUserTool: false, poke_userIDs: '', agent_MarkmapToolSwitch: false,
    agent_SandboxSwitch: false, agent_LocalSandboxSwitch: false, agent_RemoteSandboxSwitch: false,
    agent_VercelSandboxSwitch: false, getPixivTool: false, switch_EmojiTool: false, enableMemory: false,
    enableEmojiLikeTool: false, mediaRecognitionGeminiTool: false, viewForwardMsgTool: false,
    ScheduleTask_Tool: false, TTSAudio_Tool: false, generateMathRender_ToolSwitch: false,
    generateHtml_ToolSwitch: false, generateGraphCalculator_ToolSwitch: false, anythingllm_enable: false
  })
  defaultMessageTriggerArgs.length = 0
  let modelToolArguments = '{}'
  scriptedReply = (_client, options) => options.appendMessages?.some(message => message.role === 'tool')
    ? { text: '完成', id: 'finished' }
    : { toolCalls: [{ id: 'tool-call', function: { name: 'triggerDefaultMessage', arguments: modelToolArguments } }], id: 'tool-request' }

  const privateEvent = {
    isGroup: false,
    user_id: '18500001234',
    sender: { user_id: '18500001234', role: 'member' },
    reply() {}
  }
  await core.sendMessage.call({ reply: async () => {} }, '执行工具', {}, 'api', privateEvent, { enableSmart: true })

  assert.equal(defaultMessageTriggerArgs.length, 1)
  assert.equal(defaultMessageTriggerArgs[0].groupId, '18500001234')

  modelToolArguments = JSON.stringify({ groupId: '123abc' })
  privateEvent.group_id = ''
  await core.sendMessage.call({ reply: async () => {} }, '执行工具', {}, 'api', privateEvent, { enableSmart: true })

  assert.equal(defaultMessageTriggerArgs.length, 2)
  assert.equal(defaultMessageTriggerArgs[1].groupId, '18500001234')
})

for (const type of ['api', 'responses', 'claude', 'gemini']) {
  test(`${type} 同协议备用使用独立连接和生成参数，沿用主提示词并携带本地历史`, async () => {
    const { MODEL_FIELDS, KEY_FIELDS, URL_FIELDS, PROMPT_FIELDS } = await import('../utils/providerProfiles.js')
    const raw = Config.getConfig()
    const primary = raw.modelProviders[type][0]
    const backup = { ...primary, id: `${type}-backup`, name: '备用', [MODEL_FIELDS[type]]: 'backup-model', [KEY_FIELDS[type]]: 'backup-key', [URL_FIELDS[type]]: 'https://backup.invalid/v1', [PROMPT_FIELDS[type]]: '不应采用的备用人设' }
    raw.modelProviders[type].push(backup)
    raw.fallbackProviderId = backup.id
    const before = requests.length
    scriptedReply = (client, options) => {
      const model = client.model || client.completionParams?.model || options.completionParams?.model
      if (model !== 'backup-model') throw new Error('账号额度不足')
      return { text: '备用完成', id: 'backup-response' }
    }
    try {
      const result = await core.sendMessage('接着说', { messages: [{ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧回答' }], previousResponseId: 'main-remote-id', actualProviderId: primary.id }, primary.id, event, { enableSmart: false, allowFallback: true, groupAutoReply: true })
      assert.equal(result.actualProviderId, backup.id)
      const attempts = requests.slice(before)
      assert.equal(attempts.length, 3)
      const last = attempts.at(-1)
      assert.equal(last.clientOptions.apiKey || last.clientOptions.key, 'backup-key')
      assert.equal(last.clientOptions.apiBaseUrl || last.clientOptions.baseUrl, 'https://backup.invalid/v1')
      const system = request => request.options.system || request.options.systemMessage || request.options.instructions
      assert.equal(system(last), system(attempts[0]))
      assert.ok(system(last).endsWith(groupAutoReplyPrompt))
      assert.equal(system(last).split('【群聊自主回复】').length - 1, 1)
      assert.doesNotMatch(system(last), /不应采用/)
      if (type === 'responses') {
        assert.equal(last.options.previousResponseId, undefined)
        assert.equal(last.prompt[1].content, '旧回答')
      } else {
        const history = await last.clientOptions.getMessageById(last.options.parentMessageId)
        assert.equal(history.text, '旧回答')
      }
    } finally {
      scriptedReply = undefined
      raw.modelProviders[type].pop()
      raw.fallbackProviderId = ''
    }
  })
}

test('并发请求各用自己的账号快照，不受期间全局切换影响', async () => {
  const raw = Config.getConfig()
  const original = structuredClone(raw.modelProviders.api)
  const oldDefault = raw.defaultProviderId
  raw.modelProviders.api[0].model = 'first-model'
  raw.modelProviders.api[0].apiKey = 'first-key'
  raw.modelProviders.api.push({ ...raw.modelProviders.api[0], id: 'second', name: '第二账号', model: 'second-model', apiKey: 'second-key' })
  let unblock, started
  const waiting = new Promise(resolve => { started = resolve })
  const barrier = new Promise(resolve => { unblock = resolve })
  scriptedReply = async client => {
    const model = client.completionParams.model
    if (model === 'first-model') { started(); await barrier }
    return { text: `${model}/${client.apiKey}` }
  }
  try {
    const first = core.sendMessage('甲', {}, 'api', event, { enableSmart: false })
    await waiting
    raw.defaultProviderId = 'second'
    raw.modelProviders.api[0].apiKey = 'changed-key'
    const second = await core.sendMessage('乙', {}, 'second', event, { enableSmart: false })
    unblock()
    assert.equal((await first).text, 'first-model/first-key')
    assert.equal(second.text, 'second-model/second-key')
  } finally {
    unblock()
    scriptedReply = undefined
    raw.modelProviders.api = original
    raw.defaultProviderId = oldDefault
  }
})

test('Responses 关闭官网续聊时传本地历史，开启时仅复用同条目同连接版本的 ID', async () => {
  const { connectionVersion } = await import('../utils/providerProfiles.js')
  const row = Config.getConfig().modelProviders.responses[0]
  const oldStore = row.responsesStore
  const conversation = { messages: [{ role: 'user', content: '前一问' }, { role: 'assistant', content: '前一答' }], actualProviderId: row.id, actualProviderVersion: connectionVersion({ ...row, type: 'responses' }), previousResponseId: 'remote-id' }
  try {
    row.responsesStore = true
    await core.sendMessage('新问题', conversation, row.id, event, { disableTools: true })
    assert.equal(requests.at(-1).options.previousResponseId, 'remote-id')
    assert.equal(requests.at(-1).prompt, '新问题')
    await core.sendMessage('新问题', { ...conversation, actualProviderVersion: '旧连接' }, row.id, event, { disableTools: true })
    assert.equal(requests.at(-1).options.previousResponseId, undefined)
    assert.equal(requests.at(-1).prompt[1].content, '前一答')
    row.responsesStore = false
    await core.sendMessage('新问题', conversation, row.id, event, { disableTools: true })
    assert.equal(requests.at(-1).options.store, false)
    assert.equal(requests.at(-1).options.previousResponseId, undefined)
    assert.equal(requests.at(-1).prompt[1].content, '前一答')
  } finally { row.responsesStore = oldStore }
})

test('主条目缺少密钥在请求前失败，不尝试备用；Responses 内置工具执行后不重试空回复', async () => {
  const row = Config.getConfig().modelProviders.responses[0]
  const key = row.responsesApiKey
  const before = requests.length
  try {
    row.responsesApiKey = ''
    await assert.rejects(core.sendMessage('问题', {}, row.id, event, { allowFallback: true, enableSmart: false }), /尚未配置密钥/)
    assert.equal(requests.length, before)
    row.responsesApiKey = key
    scriptedReply = () => ({ text: '', responseOutput: [{ type: 'web_search_call', status: 'completed' }] })
    await core.sendMessage('搜索', {}, row.id, event, { allowFallback: true, enableSmart: false })
    assert.equal(requests.length, before + 1)
  } finally { row.responsesApiKey = key; scriptedReply = undefined }
})

// ===== 引用图接线：图进模型、失败提示只进 system =====
const TINY_GIF = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

function systemOf (request) {
  return request.options.system || request.options.systemMessage || request.options.instructions || ''
}

for (const provider of ['api', 'responses', 'claude', 'gemini']) {
  test(`${provider} 引用图进入本次请求，且不把图挂进用户文本`, async () => {
    const cfg = Config.getConfig()
    const previous = cfg.mediaRecognitionSource
    cfg.mediaRecognitionSource = 'Orignal'
    try {
      const e = { ...event, img: [`base64://${TINY_GIF}`] }
      const result = await core.sendMessage('这是什么', {}, provider, e, { enableSmart: false })
      assert.equal(result.text, '正常回复')
      const request = requests.at(-1)
      if (provider === 'claude' || provider === 'gemini') {
        assert.equal(request.options.medias?.length, 1, `${provider} 应通过 opt.medias 携带图片`)
      } else {
        assert.match(JSON.stringify(request.prompt), /image_url|input_image/, `${provider} 应把图拼进多模态 content`)
      }
      assert.doesNotMatch(systemOf(request), /引用的图片获取失败/)
      // 图不能拼进用户文本：prompt 里只应有原文
      assert.ok(!JSON.stringify(request.prompt).includes('iVBORw0KGgo'), `${provider} 不应把 base64 写进文本`)
    } finally {
      cfg.mediaRecognitionSource = previous
    }
  })

  test(`${provider} 取图失败时提示只进 system，不进用户文本`, async () => {
    const cfg = Config.getConfig()
    const previous = cfg.mediaRecognitionSource
    cfg.mediaRecognitionSource = 'Orignal'
    try {
      const e = { ...event, img: ['base64://不是图片'] }
      await core.sendMessage('这是什么', {}, provider, e, { enableSmart: false })
      const request = requests.at(-1)
      assert.match(systemOf(request), /引用的图片获取失败/)
      assert.ok(!JSON.stringify(request.prompt).includes('引用的图片获取失败'), `${provider} 提示不得写进用户消息`)
    } finally {
      cfg.mediaRecognitionSource = previous
    }
  })
}

test('Core 进入 Gemini 路径按命中条目透传回复通道协议配置且不改写 thinkingLevel，非 Gemini 不受影响', async () => {
  const cfg = Config.getConfig()
  const originalGemini = structuredClone(cfg.modelProviders.gemini)
  cfg.modelProviders.gemini.push({
    ...providerDefaults.gemini,
    id: 'gemini-channel',
    name: 'gemini-channel',
    geminiKey: 'test-key',
    geminiModel: 'gemini-2.5-pro',
    geminiThinkingLevel: 'high',
    geminiReplyChannelMode: 'neutral'
  }, {
    ...providerDefaults.gemini,
    id: 'gemini-channel-meow',
    name: 'gemini-channel-meow',
    geminiKey: 'test-key',
    geminiModel: 'gemini-2.5-pro',
    geminiThinkingLevel: 'low',
    geminiReplyChannelMode: 'meow'
  })
  try {
    await core.sendMessage('你好', {}, 'gemini-channel', event, { enableSmart: false })
    const onReq = requests.at(-1)
    assert.equal(onReq.options.geminiReplyChannel, true)
    assert.equal(onReq.options.geminiReplyChannelStyle, 'neutral')
    assert.equal(onReq.options.thinkingLevel, 'high')

    // 开启态的另一种风格也要各自成对透传，且不互相串用
    await core.sendMessage('你好', {}, 'gemini-channel-meow', event, { enableSmart: false })
    const meowReq = requests.at(-1)
    assert.equal(meowReq.options.geminiReplyChannel, true)
    assert.equal(meowReq.options.geminiReplyChannelStyle, 'meow')
    assert.equal(meowReq.options.thinkingLevel, 'low')

    await core.sendMessage('你好', {}, 'gemini-channel', event, { enableSmart: false, disableTools: true })
    const bypassedReq = requests.at(-1)
    assert.equal(bypassedReq.options.geminiReplyChannel, false)
    assert.equal(bypassedReq.options.thinkingLevel, 'high')

    await core.sendMessage('你好', {}, 'gemini', event, { enableSmart: false })
    const offReq = requests.at(-1)
    assert.equal(offReq.options.geminiReplyChannel, false)
    assert.equal(offReq.options.geminiReplyChannelStyle, 'meow')

    for (const provider of ['api', 'responses', 'claude']) {
      await core.sendMessage('你好', {}, provider, event, { enableSmart: false })
      const otherReq = requests.at(-1)
      assert.equal(Object.hasOwn(otherReq.options, 'geminiReplyChannel'), false, `${provider} 不应接收 geminiReplyChannel`)
      assert.equal(Object.hasOwn(otherReq.options, 'geminiReplyChannelStyle'), false, `${provider} 不应接收 geminiReplyChannelStyle`)
    }
  } finally {
    cfg.modelProviders.gemini = originalGemini
  }
})

test('Core Gemini 开启回复通道协议时将 session 与 turn 上下文注入下沉为独立选项，关闭或旁路及非 Gemini 维持原行为', async t => {
  const cfg = Config.getConfig()
  const originalGemini = structuredClone(cfg.modelProviders.gemini)
  const prevEnableHooks = cfg.enableHooks
  const prevHookServers = cfg.hookServers
  const prevFetch = globalThis.fetch

  const hookUrlSession = 'http://hook.local/session'
  const hookUrlTurn = 'http://hook.local/turn'
  globalThis.fetch = async url => {
    if (String(url) === hookUrlSession) return new Response('【会话首轮注入】欢迎来到测试世界', { status: 200 })
    if (String(url) === hookUrlTurn) return new Response('【每轮注入】当前天气晴', { status: 200 })
    throw new Error(`未预期的 fetch: ${url}`)
  }
  cfg.enableHooks = true
  cfg.hookServers = JSON.stringify([
    { enabled: true, url: hookUrlSession, when: 'session' },
    { enabled: true, url: hookUrlTurn, when: 'turn' }
  ])
  cfg.modelProviders.gemini.push(
    {
      ...providerDefaults.gemini,
      id: 'gemini-sink-on',
      name: 'gemini-sink-on',
      geminiKey: 'test-key',
      geminiModel: 'gemini-2.5-pro',
      geminiPrompt: '固定静态设定',
      geminiEnableGoogleSearch: false,
      geminiEnableCodeExecution: false,
      geminiReplyChannelMode: 'meow'
    },
    {
      ...providerDefaults.gemini,
      id: 'gemini-sink-search',
      name: 'gemini-sink-search',
      geminiKey: 'test-key',
      geminiModel: 'gemini-2.5-pro',
      geminiPrompt: '固定静态设定',
      geminiEnableGoogleSearch: true,
      geminiEnableCodeExecution: false,
      geminiReplyChannelMode: 'meow'
    },
    {
      ...providerDefaults.gemini,
      id: 'gemini-sink-code',
      name: 'gemini-sink-code',
      geminiKey: 'test-key',
      geminiModel: 'gemini-2.5-pro',
      geminiPrompt: '固定静态设定',
      geminiEnableGoogleSearch: false,
      geminiEnableCodeExecution: true,
      geminiReplyChannelMode: 'meow'
    }
  )

  t.after(() => {
    cfg.modelProviders.gemini = originalGemini
    cfg.enableHooks = prevEnableHooks
    cfg.hookServers = prevHookServers
    globalThis.fetch = prevFetch
  })

  const expectedFullInjection = '【会话首轮注入】欢迎来到测试世界\n\n【每轮注入】当前天气晴'

  // 1) 开启协议且无旁路：整份注入（含 session + turn）走 option.contextInjection，不进 option.system
  await core.sendMessage('你好', { isNewConversation: true }, 'gemini-sink-on', event, { enableSmart: false })
  const onReq = requests.at(-1)
  assert.equal(onReq.options.contextInjection, expectedFullInjection)
  assert.ok(!onReq.options.system.includes('【会话首轮注入】'), '开启协议时 session 注入不得拼进 option.system')
  assert.ok(!onReq.options.system.includes('【每轮注入】'), '开启协议时 turn 注入不得拼进 option.system')

  // 2) disableTools / search / codeExecution 旁路与协议关闭：照常追加进 option.system，不设 option.contextInjection
  await core.sendMessage('你好', { isNewConversation: true }, 'gemini-sink-on', event, { enableSmart: false, disableTools: true })
  const disableToolsReq = requests.at(-1)
  assert.equal(disableToolsReq.options.contextInjection, undefined)
  assert.ok(disableToolsReq.options.system.includes(expectedFullInjection), 'disableTools 旁路时注入应保留在 option.system')

  await core.sendMessage('你好', { isNewConversation: true }, 'gemini-sink-search', event, { enableSmart: false })
  const searchBypassReq = requests.at(-1)
  assert.equal(searchBypassReq.options.contextInjection, undefined)
  assert.ok(searchBypassReq.options.system.includes(expectedFullInjection), 'search 旁路时注入应保留在 option.system')

  await core.sendMessage('你好', { isNewConversation: true }, 'gemini-sink-code', event, { enableSmart: false })
  const codeBypassReq = requests.at(-1)
  assert.equal(codeBypassReq.options.contextInjection, undefined)
  assert.ok(codeBypassReq.options.system.includes(expectedFullInjection), 'codeExecution 旁路时注入应保留在 option.system')

  await core.sendMessage('你好', { isNewConversation: true }, 'gemini', event, { enableSmart: false })
  const offReq = requests.at(-1)
  assert.equal(offReq.options.contextInjection, undefined)
  assert.ok(offReq.options.system.includes(expectedFullInjection), '关闭协议时注入应保留在 option.system')

  // 3) 非 Gemini 提供商不受影响
  for (const provider of ['api', 'responses', 'claude']) {
    await core.sendMessage('你好', { isNewConversation: true }, provider, event, { enableSmart: false })
    const otherReq = requests.at(-1)
    assert.equal(Object.hasOwn(otherReq.options, 'contextInjection'), false)
    assert.ok(systemOf(otherReq).includes(expectedFullInjection), `${provider} 应照常把上下文注入追加到系统提示`)
  }
})

test('Core Gemini 主备回退（开↔关回复通道协议混用）不通过 prepared.system 串用或丢失上下文注入，且一轮只拉取一次', async t => {
  const cfg = Config.getConfig()
  const originalGemini = structuredClone(cfg.modelProviders.gemini)
  const prevFallback = cfg.fallbackProviderId
  const prevEnableHooks = cfg.enableHooks
  const prevHookServers = cfg.hookServers
  const prevFetch = globalThis.fetch

  let fetchCount = 0
  const hookUrl = 'http://hook.local/fallback'
  globalThis.fetch = async url => {
    if (String(url) === hookUrl) {
      fetchCount++
      return new Response('【主备测试注入】动态记忆片段', { status: 200 })
    }
    throw new Error(`未预期的 fetch: ${url}`)
  }
  cfg.enableHooks = true
  cfg.hookServers = JSON.stringify([{ enabled: true, url: hookUrl, when: 'turn' }])
  cfg.modelProviders.gemini.push(
    {
      ...providerDefaults.gemini,
      id: 'gemini-fb-on',
      name: 'gemini-fb-on',
      geminiKey: 'key-on',
      geminiModel: 'model-on',
      geminiPrompt: '主静态设定',
      geminiEnableGoogleSearch: false,
      geminiEnableCodeExecution: false,
      geminiReplyChannelMode: 'meow'
    },
    {
      ...providerDefaults.gemini,
      id: 'gemini-fb-off',
      name: 'gemini-fb-off',
      geminiKey: 'key-off',
      geminiModel: 'model-off',
      geminiPrompt: '主静态设定',
      geminiEnableGoogleSearch: false,
      geminiEnableCodeExecution: false,
      geminiReplyChannelMode: 'off'
    }
  )

  t.after(() => {
    scriptedReply = undefined
    cfg.modelProviders.gemini = originalGemini
    cfg.fallbackProviderId = prevFallback
    cfg.enableHooks = prevEnableHooks
    cfg.hookServers = prevHookServers
    globalThis.fetch = prevFetch
  })

  // 方向 1：主开协议 -> 失败回退 -> 备关协议（备不得漏掉上下文注入）
  fetchCount = 0
  cfg.fallbackProviderId = 'gemini-fb-off'
  const beforeOnToOff = requests.length
  scriptedReply = client => {
    if (client.model === 'model-on') throw new Error('主线路暂时不可用')
    return { text: '备用关闭协议完成', id: 'fb-off-id' }
  }
  const resOnToOff = await core.sendMessage('测试开转关', {}, 'gemini-fb-on', event, { enableSmart: false, allowFallback: true })
  assert.equal(resOnToOff.actualProviderId, 'gemini-fb-off')
  assert.equal(fetchCount, 1, '开→关主备回退一轮只应拉取一次上下文注入')
  const onToOffAttempts = requests.slice(beforeOnToOff)
  const primaryOn = onToOffAttempts[0]
  const backupOff = onToOffAttempts.at(-1)
  assert.equal(primaryOn.options.contextInjection, '【主备测试注入】动态记忆片段')
  assert.equal(primaryOn.options.geminiReplyChannel, true)
  assert.equal(primaryOn.options.geminiReplyChannelStyle, 'meow')
  assert.ok(!primaryOn.options.system.includes('【主备测试注入】'), '主开协议时注入不得进 option.system')
  assert.equal(backupOff.options.contextInjection, undefined)
  assert.equal(backupOff.options.geminiReplyChannel, false)
  assert.ok(backupOff.options.system.includes('【主备测试注入】动态记忆片段'), '备关协议回退时不得因 prepared.system 漏掉上下文注入')

  // 方向 2：主关协议 -> 失败回退 -> 备开协议（备不得把注入串进 option.system）
  fetchCount = 0
  cfg.fallbackProviderId = 'gemini-fb-on'
  const beforeOffToOn = requests.length
  scriptedReply = client => {
    if (client.model === 'model-off') throw new Error('主线路暂时不可用')
    return { text: '备用开启协议完成', id: 'fb-on-id' }
  }
  const resOffToOn = await core.sendMessage('测试关转开', {}, 'gemini-fb-off', event, { enableSmart: false, allowFallback: true })
  assert.equal(resOffToOn.actualProviderId, 'gemini-fb-on')
  assert.equal(fetchCount, 1, '关→开主备回退一轮只应拉取一次上下文注入')
  const offToOnAttempts = requests.slice(beforeOffToOn)
  const primaryOff = offToOnAttempts[0]
  const backupOn = offToOnAttempts.at(-1)
  assert.equal(primaryOff.options.contextInjection, undefined)
  assert.equal(primaryOff.options.geminiReplyChannel, false)
  assert.ok(primaryOff.options.system.includes('【主备测试注入】动态记忆片段'), '主关协议时注入应在 option.system')
  assert.equal(backupOn.options.contextInjection, '【主备测试注入】动态记忆片段')
  assert.equal(backupOn.options.geminiReplyChannel, true)
  assert.equal(backupOn.options.geminiReplyChannelStyle, 'meow')
  assert.ok(!backupOn.options.system.includes('【主备测试注入】'), '备开协议回退时不得因 prepared.system 串入上下文注入')
})
