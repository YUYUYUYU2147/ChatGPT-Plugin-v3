import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay, setImmediate } from 'node:timers/promises'

// 隔离媒体、持久化与模型边界，执行真实聊天入口和 abstractChat。
mock.module('../../../lib/plugins/plugin.js', { defaultExport: class {
  reply(...args) { return this.e.reply(...args) }
} })
mock.module('../../../lib/common/common.js', { defaultExport: {} })
mock.module('../utils/tts/microsoft-azure.js', { defaultExport: {} })
/** 语音开关与合成结果由用例按需改写；默认不启用语音，保持其它用例的既有路径 */
const harness = { useTTS: false, audio: '[语音]' }
mock.module('../utils/common.js', { namedExports: {
  completeJSON() {}, formatDate() {}, formatDate2() {},
  generateAudio: async (e, text) => { globalThis.__spoken.push(text); return harness.audio },
  getDefaultReplySetting() {},
  getImageOcrText() {}, parseSourceImg: async () => false, getUin: e => e.self_id,
  getUserData: async () => ({ mode: 'responses' }), getUserReplySetting: async () => (harness.useTTS ? { useTTS: true } : (globalThis.__replySetting || {})),
  isImage() {},
  makeForwardMsg: async (e, content) => { globalThis.__forwards.push(content); return '[合并转发]' },
  normalizeChatMode: mode => mode, randomString() {}, render() {}, renderUrl() {}
} })
mock.module('../utils/conversation.js', { namedExports: { deleteConversation() {}, getConversations() {}, getLatestMessageIdByConversationId() {} } })
mock.module('../utils/tts.js', { namedExports: { convertSpeaker() {}, speakers: [] } })
mock.module('../utils/face.js', { namedExports: { convertFacesAndCQCode: text => Array.isArray(text) ? text : [text] } })
mock.module('../model/conversation.js', { namedExports: { ConversationManager: class {}, originalValues: [] } })
mock.module('../utils/proxy.js', { namedExports: { getProxy() {} } })
mock.module('../utils/chat.js', { namedExports: { generateSuggestedResponse() {} } })
mock.module('../utils/postprocessors/BasicProcessor.js', { namedExports: { collectProcessors: async () => [] } })
mock.module('../utils/paimonFuction.js', { namedExports: {
  hidePrivacyInfo: text => text, removeCQCode: text => text, recognitionResultsByGemini() {},
  convertSentenceToArray: text => (Array.isArray(text) ? text : [text]).flatMap(item => String(item).split('\n').filter(Boolean)),
  extractCharacterName() {}, splitString_Enter: text => (Array.isArray(text) ? text : [text]), processCQMessage: text => text
} })
const cooldownCalls = []
let cooldownCanChat = true
mock.module('../utils/chatCooldown.js', { defaultExport: {
  async check(...args) { cooldownCalls.push(['check', ...args]); return { canChat: cooldownCanChat } },
  async start(...args) { cooldownCalls.push(['start', ...args]) },
  end(...args) { cooldownCalls.push(['end', ...args]) }
} })
let judgeReply
mock.module('../model/SubLLM.js', { namedExports: { SubLLM: class {
  async chat(prompt) { return judgeReply(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))) }
} } })
const requests = []
let scriptedResponse
mock.module('../model/core.js', { defaultExport: {
  async sendMessage(...args) { requests.push(args); return scriptedResponse ? scriptedResponse(...args) : { noMsg: true } }
} })
const Config = { defaultProviderId: 'responses', modelProviders: { api: [], responses: [{ id: 'responses', name: '默认' }], gemini: [], claude: [] }, chat_for_First_person: false, smartMode: true, enableGroupContext: false, whitelist: [], blacklist: [], promptBlockWords: [] }
Config.getConfig = () => Object.fromEntries(Object.entries(Config).filter(([, value]) => typeof value !== 'function'))
mock.module('../utils/config.js', { namedExports: { Config } })
globalThis.Bot = { uin: [] }
globalThis.redis = { get: async () => null }
globalThis.logger = { info() {}, debug(message) { throw new Error(message) }, error(error) { throw error } }
const { splitGreeting } = await import('../utils/redactPrivateNumbers.js')
const { chatgpt } = await import('../apps/chat.js')
const { groupReply } = await import('../utils/groupReply.js')
const Core = (await import('../model/core.js')).default

test('回复正文在发送前完成号码脱敏，未配置时保持原样', async t => {
  const previous = { ...Config }
  t.after(() => {
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
    delete redis.set
  })
  Object.assign(Config, { blockWords: [], rateLimiting: 0, redactPrivateNumbers: '18500001234' })
  redis.set = async () => 'OK'
  const sent = []
  t.mock.method(Core, 'sendMessage', async () => ({ text: '他QQ号是18500001234，别忘了', conversationId: '', id: 'reply-id' }))
  const e = {
    isGroup: true, group_id: '100', self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '他QQ号多少', message: []
  }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  chat.reply = async msg => { sent.push(msg) }
  await chat.abstractChat(e, e.msg, 'responses', false, { automatic: true })
  assert.equal(sent.length, 1)
  assert.doesNotMatch(String(sent[0]), /18500001234/)
  // 掩码长度随号码位数变化，不写死星号个数
  assert.match(String(sent[0]), new RegExp(`他QQ号是\\*{${'18500001234'.length}}，别忘了`))

  // 未配置号码时同一路径不做替换
  Config.redactPrivateNumbers = ''
  sent.length = 0
  await chat.abstractChat(e, e.msg, 'responses', false, { automatic: true })
  assert.equal(sent.length, 1)
  assert.equal(String(sent[0]), '他QQ号是18500001234，别忘了')
})

test('招呼语独占一条：半角配置能拆全角输出，未配置时不拆', () => {
  const text = 'Ciallo！本小姐在呢！哼，小杂鱼们又在偷懒是不是？'

  // 锅巴里通常配成半角「Ciallo!」，模型却倾向输出全角「Ciallo！」；
  // 此前按原字符串比对，两者不匹配导致拆分静默失效
  assert.deepEqual(splitGreeting(text, 'Ciallo!'), [ 'Ciallo！', '本小姐在呢！哼，小杂鱼们又在偷懒是不是？' ])
  assert.deepEqual(splitGreeting('Ciallo!本小姐在呢！', 'Ciallo!'), [ 'Ciallo!', '本小姐在呢！' ])
  // 拆分后第一段须保留模型原始写法，不被替换成配置里的半角形式
  assert.equal(splitGreeting(text, 'Ciallo!')[0], 'Ciallo！')

  // 仅含招呼语时不拆，否则会发出空气泡
  assert.deepEqual(splitGreeting('Ciallo！', 'Ciallo!'), [ 'Ciallo！' ])
  // 未配置招呼语时保持原样
  assert.deepEqual(splitGreeting(text, ''), [ text ])
  assert.deepEqual(splitGreeting(text, undefined), [ text ])
  // 非招呼语开头不动
  assert.deepEqual(splitGreeting('哼，小杂鱼！', 'Ciallo!'), [ '哼，小杂鱼！' ])
})

test('原本漏网的语音、图片、合并转发与分句出口同样完成脱敏', async t => {
  const previous = { ...Config }
  t.after(() => {
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
    delete redis.set
    delete globalThis.__replySetting
  })
  Object.assign(Config, {
    blockWords: [], rateLimiting: 0, redactPrivateNumbers: '18500001234',
    ttsRegex: '', alsoSendText: false
  })
  redis.set = async () => 'OK'
  t.mock.method(Core, 'sendMessage', async () => ({
    text: '第一句他QQ号是18500001234\n第二句还是18500001234', conversationId: '', id: 'reply-id'
  }))
  const e = {
    isGroup: true, group_id: '100', self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '他QQ号多少', message: []
  }

  const run = async () => {
    const sent = []
    globalThis.__spoken = []
    globalThis.__forwards = []
    const chat = Object.create(chatgpt.prototype)
    chat.e = e
    chat.reply = async msg => { sent.push(msg) }
    chat.renderImage = async (target, use, response) => { sent.push(response) }
    return { chat, sent }
  }
  const assertNoNumber = (payload) => assert.doesNotMatch(JSON.stringify(payload), /18500001234/)

  // 语音模式：合成文本也要掩码，否则号码被念出来
  globalThis.__replySetting = { useTTS: true }
  let { chat, sent } = await run()
  await chat.abstractChat(e, e.msg, 'responses', false, { automatic: true })
  assert.deepEqual(globalThis.__spoken.length, 1)
  assertNoNumber(globalThis.__spoken)
  globalThis.__replySetting = {}

  // 图片模式：渲染正文取自同一变量
  ;({ chat, sent } = await run())
  await chat.abstractChat(e, e.msg, 'responses', true, { automatic: true })
  assert.equal(sent.length, 1)
  assertNoNumber(sent[0])

  // 合并转发与分句：切分前已脱敏，两条分支都拿不到原号码
  Config.auto_makeForwardMsg = 5
  ;({ chat, sent } = await run())
  await chat.abstractChat(e, e.msg, 'responses', false, { automatic: true })
  assert.equal(globalThis.__forwards.length, 1)
  assertNoNumber(globalThis.__forwards[0])
  Config.auto_makeForwardMsg = 0

  Config.isConvertSentenceToArrayReply = true
  ;({ chat, sent } = await run())
  await chat.abstractChat(e, e.msg, 'responses', false, { automatic: true })
  assert.equal(sent.length, 2)
  assertNoNumber(sent)
})

const { avatarReply } = await import('../utils/avatarReply.js')

test('开启角色的正式回复先发一次完整正文再附图，辅助来源使用实际备用条目', async t => {
  const previous = { ...Config }
  requests.length = 0
  redis.set = async () => {}
  t.after(() => {
    delete redis.set
    requests.length = 0
    scriptedResponse = undefined
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
  })
  Object.assign(Config, {
    defaultProviderId: 'main', enableMemory: false, blacklist: [], whitelist: [],
    blockWords: [], promptBlockWords: [],
    avatarReply: { groups: [{ botId: '999', groupId: '100', switchOn: true }] },
    modelProviders: { api: [], gemini: [], claude: [], responses: [
      { id: 'main', name: '主', responsesModel: 'main-model' },
      { id: 'backup', name: '备用', responsesModel: 'backup-model' }
    ] }
  })
  const e = { self_id: '999', group_id: '100', isGroup: true, isMaster: true,
    user_id: '123', sender: { user_id: '123' }, message: [], reply: async () => {} }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  chat.cacheContent = async () => {}
  const output = []
  chat.reply = async value => output.push(['text', value])
  t.mock.method(avatarReply, 'send', async (target, text, provider) => {
    assert.equal(target, e)
    output.push(['gif', text, provider])
  })
  scriptedResponse = async () => ({ text: '完整回答。第二句话。', actualProviderId: 'backup' })
  await chat.abstractChat(e, '问题', undefined, false, { automatic: true })
  assert.deepEqual(output, [
    ['text', ['完整回答。第二句话。']],
    ['gif', '完整回答。第二句话。', 'backup']
  ])
  output.length = 0
  let converted = 0
  e.runtime = { handler: {
    has: name => name === 'chatgpt.markdown.convert',
    call: async (_, target, value) => {
      assert.equal(target, e)
      assert.deepEqual(value.content, ['完整回答。第二句话。'])
      converted++
      return ['格式化正文']
    }
  } }
  await chat.abstractChat(e, '格式化问题', undefined, false, { automatic: true })
  assert.equal(converted, 1)
  assert.deepEqual(output, [['text', ['格式化正文']], ['gif', '完整回答。第二句话。', 'backup']])
  output.length = 0
  delete e.runtime
  Config.avatarReply.groups[0].switchOn = false
  await chat.abstractChat(e, '第二问', undefined, false, { automatic: true })
  assert.deepEqual(output, [['text', ['完整回答。第二句话。']]])
})

test('自主回复复用正常聊天入口和全局提供商，不传禁用工具参数，仍受黑名单约束', async () => {
  const e = {
    isGroup: true, group_id: '100', group: { group_id: '100' }, self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '开放话题', raw_message: '开放话题', message: [],
    message_id: 'selected-message', seq: 101
  }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  assert.equal(requests.length, 1)
  const [prompt, , use, target, options] = requests[0]
  assert.equal(prompt, '开放话题')
  assert.equal(use, 'responses')
  assert.equal(target, e)
  assert.equal(target.message_id, 'selected-message')
  assert.equal(target.seq, 101)
  assert.deepEqual(options.settings, { enableGroupContext: true, groupContextFromLatest: true })
  assert.equal(options.groupAutoReply, true)
  assert.equal(Config.enableGroupContext, false)
  assert.equal(options?.disableTools, undefined)
  assert.equal(options?.enableSmart, undefined)
  assert.equal(Config.smartMode, true)
  Config.blacklist = ['^123']
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  assert.equal(requests.length, 1)
})

test('自主聊天桥接把发送资格回调原样传给真实聊天入口', async () => {
  const e = { isGroup: true, group_id: '100', group: { group_id: '100' }, self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '开放话题', raw_message: '开放话题', message: [] }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  Config.blacklist = []
  Config.whitelist = []
  const onAnswerRequest = () => {}
  requests.length = 0
  await chat.chatgpt_for_firstperson_call(e, { automatic: true, onAnswerRequest })
  assert.equal(requests.length, 1)
  assert.equal(requests[0][4].onAnswerRequest, onAnswerRequest)
})
test('聊天记忆日志按实际注入条目计数，不能把非空召回显示为零条', async (t) => {
  const { MemoryStore } = await import('../utils/memory/store.js')
  const candidates = [
    { factKey: 'identity.nickname', factValue: '小玉', text: '用户昵称小玉' },
    { factKey: 'preference.coffee', factValue: 'hand_brew', text: '用户偏好手冲咖啡' },
    { factKey: 'preference.sport', factValue: 'basketball', text: '用户爱打篮球' }
  ].map(m => ({ ...m, scope: 'user', ownerId: '123', status: 'active', importance: 0.8, confidence: 0.9 }))
  // 只替换存储边界，真实执行召回筛选、正文格式化和聊天入口日志。
  t.mock.method(MemoryStore.prototype, 'listRecallCandidates', async () => candidates)
  const logs = []
  t.mock.method(globalThis.logger, 'info', message => logs.push(message))
  const previousEnableMemory = Config.enableMemory
  Config.enableMemory = true
  t.after(() => { Config.enableMemory = previousEnableMemory })
  requests.length = 0
  const e = {
    isGroup: true, group_id: '100', self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '咖啡怎么冲', message: []
  }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  await chat.abstractChat(e, e.msg, 'responses', false, { automatic: true })
  assert.equal(requests.length, 1)
  const [prompt] = requests[0]
  assert.match(prompt, /用户昵称小玉/)
  assert.match(prompt, /用户偏好手冲咖啡/)
  assert.doesNotMatch(prompt, /用户爱打篮球/)
  assert.deepEqual(logs.filter(message => message.startsWith('[Memory]')), [
    '[Memory] 为用户 123 召回了 2 条相关记忆'
  ])
})

test('自主回复消耗共享限额并复查，直接呼叫超限后不转自主回复，权限拦截仍生效', async t => {
  const previous = { ...Config }
  t.after(() => {
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
    groupReply.prune()
  })
  Object.assign(Config, {
    rateLimiting: 1, blacklist: [], whitelist: [], chat_for_First_person: true,
    groupReply: { enabled: true, groups: [{ groupId: '100', switchOn: true }] }
  })
  let count = 0
  const expirations = []
  const rateCalls = []
  let blocked = false, muted = false
  t.mock.method(redis, 'get', async key => {
    if (key.startsWith('CHATGPT:rateLimit')) rateCalls.push(key)
    if (key.startsWith('CHATGPT:SHUT_UP:')) return muted ? '1' : null
    if (key.startsWith('CHATGPT:blockUser:')) return blocked ? '{}' : null
    return null
  })
  redis.incr = async key => { rateCalls.push(key); return ++count }
  redis.expire = async (...args) => { expirations.push(args) }
  t.after(() => { delete redis.incr; delete redis.expire })
  const e = {
    isGroup: true, group_id: '100', group: { group_id: '100' }, self_id: '999', user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '开放话题', raw_message: '开放话题',
    message: [], message_id: 'rate-limit-message', reply: async () => {}
  }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  requests.length = 0
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  assert.equal(requests.length, 1)
  assert.deepEqual(rateCalls, ['CHATGPT:rateLimit_fifteen:123'])
  assert.equal(count, 1)
  assert.deepEqual(expirations, [['CHATGPT:rateLimit_fifteen:123', 900]])
  // 预筛之后额度也可能被并发请求用完，正式入口必须再次拒绝。
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  assert.equal(requests.length, 1)
  assert.equal(count, 2)

  for (const kind of ['at', 'command', 'name']) {
    const direct = { ...e, message_id: kind, msg: kind === 'command' ? '#chat 问题' : '派蒙问题', atme: kind === 'at' }
    chat.e = direct
    chat.toggleMode = kind === 'command' ? 'command' : 'at'
    groupReply.observe({ ...e, message_id: `pending-${kind}` })
    groupReply.observe(direct)
    if (kind === 'name') await chat.chatgpt_for_firstperson_call(direct)
    else await chat.chatgpt(direct)
    assert.equal(requests.length, 1, `${kind} 超限不调用模型`)
    assert.equal(groupReply.groups.get('999:100').pending.size, 0, `${kind} 不留自主回复候选`)
  }
  assert.equal(count, 5)
  chat.e = e
  Config.rateLimiting = 0
  Config.blacklist = ['^123']
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  Config.blacklist = []
  Config.whitelist = ['^456']
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  Config.whitelist = []
  blocked = true
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  blocked = false
  muted = true
  await chat.chatgpt_for_firstperson_call(e, { automatic: true })
  assert.equal(requests.length, 1)
  assert.equal(count, 5)
})

test('备用成功写入主会话，下轮携带正文仍选主模型；连接修改及失败不覆盖历史', async t => {
  const { providerConversationKey, resolveProvider } = await import('../utils/providers.js')
  const { connectionVersion } = await import('../utils/providerProfiles.js')
  const previous = { ...Config }
  const saved = new Map()
  const writes = []
  t.mock.method(redis, 'get', async key => saved.get(key) || null)
  redis.set = async (key, value) => { writes.push(key); saved.set(key, value) }
  t.after(() => {
    delete redis.set
    scriptedResponse = undefined
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
  })
  Object.assign(Config, {
    defaultProviderId: 'main', fallbackProviderId: 'backup', enableMemory: false,
    modelProviders: { api: [], gemini: [], claude: [], responses: [
      { id: 'main', name: '主', responsesModel: 'main-model', responsesStore: false },
      { id: 'backup', name: '备用', responsesModel: 'backup-model', responsesStore: true }
    ] }, blockWords: [], promptBlockWords: []
  })
  const e = { user_id: '123', sender: { user_id: '123' }, msg: '第一问', message: [], isMaster: true }
  const chat = Object.create(chatgpt.prototype)
  const replies = []
  chat.e = e
  chat.reply = async value => replies.push(value)
  const key = providerConversationKey(resolveProvider(), '123')
  scriptedResponse = async () => ({ text: '备用回答', id: 'remote-backup', actualProviderId: 'backup', actualProviderVersion: connectionVersion(resolveProvider('backup')), actualStore: true })
  await chat.abstractChat(e, e.msg, undefined, false, { automatic: true })
  let history = JSON.parse(saved.get(key))
  assert.deepEqual(history.messages, [{ role: 'user', content: '第一问' }, { role: 'assistant', content: '备用回答' }])
  assert.equal(history.actualProviderId, 'backup')
  assert.equal(history.previousResponseId, 'remote-backup')
  assert.deepEqual(replies.at(-1), ['备用回答'])

  scriptedResponse = async (prompt, conversation, id) => {
    assert.equal(id, 'main')
    assert.deepEqual(conversation.messages, history.messages)
    return { text: '主回答', actualProviderId: 'main', actualProviderVersion: connectionVersion(resolveProvider()), actualStore: false }
  }
  await chat.abstractChat(e, '第二问', undefined, false, { automatic: true })
  history = JSON.parse(saved.get(key))
  assert.equal(history.messages.length, 4)
  assert.equal(history.actualProviderId, 'main')
  assert.equal(history.previousResponseId, undefined)

  const completed = saved.get(key)
  scriptedResponse = async () => {
    Config.modelProviders.responses[0].responsesModel = 'changed-model'
    return { text: '旧请求迟到', actualProviderId: 'main' }
  }
  await chat.abstractChat(e, '第三问', undefined, false, { automatic: true })
  assert.equal(saved.get(key), completed)
  assert.equal(saved.has(providerConversationKey(resolveProvider(), '123')), false)
  assert.equal(writes.length, 2)

  scriptedResponse = async () => { throw new Error('全部尝试失败') }
  // 允许入口正常处理模型错误，其他断言仍执行真实持久化路径。
  t.mock.method(logger, 'error', () => {})
  await chat.abstractChat(e, '失败问题', undefined, false, { automatic: true })
  assert.equal(writes.length, 2)
  assert.match(replies.at(-1), /全部尝试失败/)
})

for (const type of ['api', 'responses', 'claude', 'gemini']) {
test(`${type} 不续接升级前历史，成功问答按 3600 秒和 50 条写入新会话`, async t => {
  const { resolveProvider, providerConversationKey } = await import('../utils/providers.js')
  const { connectionVersion, MODEL_FIELDS, KEY_FIELDS } = await import('../utils/providerProfiles.js')
  const previous = { ...Config }
  const oldKey = type === 'api' ? 'CHATGPT:CONVERSATIONS:123' : `CHATGPT:CONVERSATIONS_${type.toUpperCase()}:123`
  const saved = new Map([[oldKey, JSON.stringify({ parentMessageId: 'old-message', messages: [{ role: 'user', content: '升级前的问题' }] })]])
  const reads = [], writes = []
  t.mock.method(redis, 'get', async key => { reads.push(key); return saved.get(key) || null })
  redis.set = async (key, value, options) => { writes.push({ key, options }); saved.set(key, value) }
  t.after(() => {
    delete redis.set
    scriptedResponse = undefined
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
  })
  Object.assign(Config, {
    defaultProviderId: `${type}-main`, fallbackProviderId: '', enableMemory: false, enableGroupContext: false,
    conversationPreserveTime: 3600, chatgptBlockCount: 50, blockWords: [], promptBlockWords: [],
    modelProviders: { api: [], responses: [], claude: [], gemini: [], [type]: [{ id: `${type}-main`, name: '默认', [MODEL_FIELDS[type]]: 'fixture-model', [KEY_FIELDS[type]]: 'fixture-key' }] }
  })
  const e = { user_id: '123', sender: { user_id: '123' }, message: [], isMaster: true }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  chat.reply = async () => {}
  const row = resolveProvider()
  const key = providerConversationKey(row, '123')
  let turn = 0
  scriptedResponse = async (prompt, conversation, id) => {
    assert.equal(id, row.id)
    assert.equal(conversation.messages.filter(m => ['user', 'assistant'].includes(m.role)).length, Math.min(turn * 2, 50))
    if (turn === 0) assert.equal(conversation.parentMessageId, undefined)
    else assert.equal(conversation.messages.at(-1).content, `回答${turn - 1}`)
    return { text: `回答${turn}`, id: `reply-${turn}`, actualProviderId: row.id, actualProviderVersion: connectionVersion(row) }
  }
  for (; turn < 27; turn++) {
    e.msg = `问题${turn}`
    await chat.abstractChat(e, e.msg, undefined, false, { automatic: true })
  }
  assert.equal(reads.includes(oldKey), false)
  assert.equal(writes.length, 27)
  assert.ok(writes.every(write => write.key === key && write.options.EX === 3600))
  const messages = JSON.parse(saved.get(key)).messages
  assert.equal(messages.length, 50)
  assert.equal(messages[0].content, '问题2')
  assert.equal(messages.at(-1).content, '回答26')
})
}

// 拒绝回答此前走正常回复路径，永久留在群里；gemini 抛错却会被撤回。
// 这里按「没得到回答」统一：群聊延时撤回、私聊保留、受 is_recallMsg 控制，正常回答不受影响。
test('模型拒绝回答的文案按失败提示撤回：群聊 60 秒、私聊不撤、受开关控制', async t => {
  const previous = { ...Config }
  redis.set = async () => {}
  t.after(() => {
    delete redis.set
    scriptedResponse = undefined
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
  })
  Object.assign(Config, {
    defaultProviderId: 'main', enableMemory: false, is_recallMsg: true,
    modelProviders: { api: [], responses: [{ id: 'main', name: '主', responsesModel: 'main-model' }], claude: [], gemini: [] },
    blockWords: [], promptBlockWords: []
  })
  const chat = Object.create(chatgpt.prototype)
  const replies = []
  chat.reply = async (value, quote, options) => { replies.push({ value, options }) }
  chat.cacheContent = async () => {}
  scriptedResponse = async () => ({ text: '模型拒绝回答', refused: true, actualProviderId: 'main' })

  const group = { user_id: '123', sender: { user_id: '123' }, message: [], isGroup: true }
  chat.e = group
  await chat.abstractChat(group, '敏感问题', undefined, false, { automatic: true })
  assert.deepEqual(replies.at(-1).value, ['模型拒绝回答'])
  assert.equal(replies.at(-1).options.recallMsg, 60)

  const friend = { user_id: '123', sender: { user_id: '123' }, message: [], isGroup: false }
  chat.e = friend
  await chat.abstractChat(friend, '敏感问题', undefined, false, { automatic: true })
  assert.equal(replies.at(-1).options.recallMsg, 0)

  Config.is_recallMsg = false
  chat.e = group
  await chat.abstractChat(group, '敏感问题', undefined, false, { automatic: true })
  assert.equal(replies.at(-1).options.recallMsg, 0)

  Config.is_recallMsg = true
  scriptedResponse = async () => ({ text: '正常回答', actualProviderId: 'main' })
  await chat.abstractChat(group, '普通问题', undefined, false, { automatic: true })
  assert.equal(replies.at(-1).options.recallMsg, 0)
})

// 语音模式下拒绝文案不以文字送出（alsoSendText 默认关、阈值 299），撤回只能挂在语音上；
// 文字分支的 recallMsg 覆盖不到那里，所以单独守一遍。报错与合成失败同步改成 60 秒。
test('语音模式下拒绝回答的语音会撤回，报错与合成失败同样按失败提示撤回', async t => {
  const previous = { ...Config }
  redis.set = async () => {}
  t.after(() => {
    delete redis.set
    scriptedResponse = undefined
    harness.useTTS = false
    harness.audio = undefined
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
  })
  Object.assign(Config, {
    defaultProviderId: 'main', enableMemory: false, is_recallMsg: true,
    ttsRegex: '', tts_First_person: '派蒙',
    modelProviders: { api: [], responses: [{ id: 'main', name: '主', responsesModel: 'main-model' }], claude: [], gemini: [] },
    blockWords: [], promptBlockWords: []
  })
  const chat = Object.create(chatgpt.prototype)
  const replies = []
  chat.reply = async (value, quote, options) => { replies.push({ value, options }) }
  chat.cacheContent = async () => {}
  const e = { user_id: '123', sender: { user_id: '123' }, message: [], isGroup: true }
  chat.e = e

  harness.useTTS = true
  harness.audio = { type: 'record', file: 'refusal.amr' }
  scriptedResponse = async () => ({ text: '模型拒绝回答', refused: true, actualProviderId: 'main' })
  await chat.abstractChat(e, '敏感问题', undefined, false, { automatic: true })
  assert.deepEqual(replies.at(-1).value, harness.audio)
  assert.equal(replies.at(-1).options.recallMsg, 60)

  harness.audio = undefined
  await chat.abstractChat(e, '敏感问题', undefined, false, { automatic: true })
  assert.match(replies.at(-1).value, /麦克风好像坏了/)
  assert.equal(replies.at(-1).options.recallMsg, 60)

  harness.useTTS = false
  t.mock.method(globalThis.logger, 'error', () => {})
  scriptedResponse = async () => { throw new Error('上游 500') }
  await chat.abstractChat(e, '出错问题', undefined, false, { automatic: true })
  assert.match(replies.at(-1).value, /出现错误：上游 500/)
  assert.equal(replies.at(-1).options.recallMsg, 60)
})

// 引用转发的展开发生在入 core 之前（ADR 0007）：顺序必须是 引用文本 → 引用转发 → 用户正文，
// 并且只拉一次。这里用真实 forwardMessage 与假事件跑通整条拼接链路。
test('引用转发按「引用文本 → 引用转发 → 用户正文」进入 prompt', async t => {
  const previous = { ...Config }
  const calls = []
  redis.set = async () => {}
  t.after(() => {
    delete redis.set
    requests.length = 0
    scriptedResponse = undefined
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
  })
  Object.assign(Config, {
    defaultProviderId: 'main', enableMemory: false, is_recallMsg: false,
    blockWords: [], promptBlockWords: [],
    modelProviders: { api: [], responses: [{ id: 'main', name: '主', responsesModel: 'main-model' }], claude: [], gemini: [] }
  })
  const chat = Object.create(chatgpt.prototype)
  chat.reply = async () => {}
  chat.cacheContent = async () => {}
  const e = {
    user_id: '123', sender: { user_id: '123' }, message: [], isGroup: true,
    sourceMsg: '> 引用文本',
    sourceForwards: ['F1'],
    group: {
      async getForwardMsg(id) {
        calls.push(id)
        return [{ sender: { nickname: '张三', user_id: '1' }, message: [{ type: 'text', text: '转发内容' }] }]
      }
    }
  }
  chat.e = e
  scriptedResponse = async () => ({ text: '好的', actualProviderId: 'main' })

  await chat.abstractChat(e, '用户正文', undefined, false, { automatic: true })

  const prompt = requests.at(-1)[0]
  assert.deepEqual(calls, ['F1'], '引用转发只拉一次')
  assert.ok(prompt.indexOf('引用文本') < prompt.indexOf('转发内容'), '引用文本在前')
  assert.ok(prompt.indexOf('转发内容') < prompt.indexOf('用户正文'), '转发内容在用户正文之前')
})

test('自主回复忽略活跃的用户冷却，不检查、创建或清除冷却', async t => {
  const previous = Config.switch_ChatCooldown
  Config.switch_ChatCooldown = true
  cooldownCanChat = false
  cooldownCalls.length = requests.length = 0
  t.after(() => {
    Config.switch_ChatCooldown = previous
    cooldownCanChat = true
    cooldownCalls.length = requests.length = 0
  })
  const e = { self_id: '999', group_id: '100', isGroup: true, user_id: '123',
    sender: { user_id: '123', role: 'member' }, message: [] }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  await chat.abstractChat(e, '自动话题', 'responses', false, { automatic: true })
  assert.equal(requests.length, 1)
  assert.deepEqual(cooldownCalls, [])
})

// 通过真实观察器→判断→聊天入口推进生命周期，仅替换模型、平台和 Redis 边界。
const settleLifecycle = async () => { await delay(20); for (let i = 0; i < 10; i++) await setImmediate() }
function lifecycle(t) {
  const previous = { ...Config }
  Config.groupReply = { enabled: false }
  groupReply.prune()
  Object.assign(Config, {
    defaultProviderId: 'responses', enableMemory: false, chat_for_First_person: true,
    switch_ChatCooldown: true, whitelist: [], blacklist: [], promptBlockWords: [], blockWords: [],
    groupReply: { enabled: true, groups: [{ groupId: '100', switchOn: true, debounceSeconds: 0 }] }
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  t.mock.method(redis, 'get', async () => null)
  redis.set = async () => {}
  cooldownCalls.length = requests.length = 0
  judgeReply = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  const output = []
  const e = { self_id: '999', group_id: '100', group: { group_id: '100' }, isGroup: true, user_id: '123',
    sender: { user_id: '123', role: 'member' }, msg: '普通话题', raw_message: '普通话题',
    message: [{ type: 'text', text: '普通话题' }], message_id: 'lifecycle-message', seq: 101,
    reply: async value => { output.push(value); return true } }
  const direct = async () => {
    const chat = Object.create(chatgpt.prototype)
    chat.e = e
    return chat.abstractChat(e, '直接问题', 'responses')
  }
  const start = async () => { groupReply.observe(e); t.mock.timers.tick(10000); await settleLifecycle() }
  t.after(() => {
    Config.groupReply = { enabled: false }
    groupReply.prune()
    for (const key of Object.keys(Config)) delete Config[key]
    Object.assign(Config, previous)
    delete redis.set
    scriptedResponse = judgeReply = undefined
    cooldownCalls.length = requests.length = 0
  })
  return { e, output, direct, start }
}

test('判断通过后正文尚未 dispatch，直接呼叫阻止旧自主请求且不发错误回复', async t => {
  const flow = lifecycle(t)
  const prepared = Promise.withResolvers()
  const release = Promise.withResolvers()
  const dispatched = []
  scriptedResponse = async (prompt, conversation, use, e, options) => {
    if (options.groupAutoReply) { prepared.resolve(); await release.promise }
    options.onAnswerRequest?.()
    dispatched.push(prompt)
    return { noMsg: true }
  }
  await flow.start()
  await prepared.promise
  await flow.direct()
  release.resolve()
  await settleLifecycle()
  assert.deepEqual(dispatched, ['直接问题'])
  assert.deepEqual(flow.output, [])
  assert.deepEqual(cooldownCalls.map(([method]) => method), ['check', 'start', 'end'])
})

test('正文已 dispatch 后直接回答和自主回答都发送，自主 finally 不解除直接请求冷却', async t => {
  const flow = lifecycle(t)
  const automaticBody = Promise.withResolvers()
  const directBody = Promise.withResolvers()
  const dispatched = []
  scriptedResponse = async (prompt, conversation, use, e, options) => {
    options.onAnswerRequest?.()
    dispatched.push(prompt)
    if (options.groupAutoReply) {
      assert.equal(e.message_id, 'lifecycle-message')
      assert.equal(e.seq, 101)
      await automaticBody.promise
      return { text: '自主正文' }
    }
    await directBody.promise
    return { text: '直接正文' }
  }
  await flow.start()
  const direct = flow.direct()
  await settleLifecycle()
  assert.deepEqual(dispatched, ['普通话题', '直接问题'])
  groupReply.observe({ ...flow.e, message_id: 'next-message', msg: '下一批话题', raw_message: '下一批话题' })
  t.mock.timers.tick(30000)
  await settleLifecycle()
  assert.deepEqual(dispatched, ['普通话题', '直接问题'], '同群自主生成中不并发开启下一批')
  automaticBody.resolve()
  await settleLifecycle()
  assert.deepEqual(flow.output, [['自主正文']])
  assert.deepEqual(cooldownCalls.map(([method]) => method), ['check', 'start'])
  directBody.resolve()
  await direct
  assert.deepEqual(flow.output, [['自主正文'], ['直接正文']])
  assert.deepEqual(cooldownCalls.map(([method]) => method), ['check', 'start', 'end'])
})

test('自主分段发送未结束时第一人称直接入口仍发送，后续正文轮次不被接管取消', async t => {
  const flow = lifecycle(t)
  const firstSend = Promise.withResolvers()
  flow.e.reply = async value => {
    flow.output.push(value)
    if (value === '工具首段') await firstSend.promise
    return true
  }
  let automaticRounds = 0
  scriptedResponse = async (prompt, conversation, use, e, options) => {
    options.onAnswerRequest?.()
    if (!options.groupAutoReply) return { text: '直接正文' }
    automaticRounds++
    await e.reply('工具首段')
    options.onAnswerRequest?.()
    automaticRounds++
    await e.reply('工具后续段')
    return { text: '自主最终正文' }
  }
  await flow.start()
  assert.deepEqual(flow.output, ['工具首段'])
  const chat = Object.create(chatgpt.prototype)
  chat.e = flow.e
  await chat.chatgpt_for_firstperson_call(flow.e)
  assert.deepEqual(flow.output, ['工具首段', ['直接正文']])
  firstSend.resolve()
  await settleLifecycle()
  assert.equal(automaticRounds, 2)
  assert.deepEqual(flow.output, ['工具首段', ['直接正文'], '工具后续段', ['自主最终正文']])
})

test('直接呼叫发生在判断请求中，判断结果不能再进入正式正文', async t => {
  const flow = lifecycle(t)
  const judgment = Promise.withResolvers()
  let judged = 0
  judgeReply = async () => { judged++; return judgment.promise }
  const dispatched = []
  scriptedResponse = async (prompt, conversation, use, e, options) => {
    options.onAnswerRequest?.()
    dispatched.push(prompt)
    return { text: '直接正文' }
  }
  await flow.start()
  assert.equal(judged, 1)
  await flow.direct()
  judgment.resolve({ text: '{"confidence":1,"candidate":"c1"}' })
  await settleLifecycle()
  assert.deepEqual(dispatched, ['直接问题'])
  assert.deepEqual(flow.output, [['直接正文']])
})
