import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createAttemptHistory } from '../utils/providerFallback.js'
import { createToolForwardMock } from './fixtures/toolForwardMock.mjs'

// 仅替换宿主、合并转发和网络边界，通过 CustomGoogleGeminiClient.sendMessage 公开缝隙验证回复通道协议。
const Config = { geminiMaxOutputTokens: 1024, gemini_temperature: 0.3, llm_maxToolRounds: 3 }
mock.module('../utils/config.js', { namedExports: { Config } })
mock.module('../utils/common.js', { namedExports: { makeForwardMsg() {} } })
mock.module('../utils/paimonFuction.js', { namedExports: { splitString_Enter() {} } })
const toolForwardMock = createToolForwardMock()
const toolCallForwardCalls = []
mock.module('../utils/toolForward.js', {
  namedExports: {
    ...toolForwardMock.namedExports,
    sendToolCallForwardMsg(e, records, title) {
      toolCallForwardCalls.push({ records, title })
    }
  }
})
mock.module('../utils/face.js', { namedExports: { convertFacesAndCQCode: text => [text] } })
mock.module('../utils/proxy.js', { namedExports: { newFetch() { throw new Error('不应请求真实网络') } } })

const warnLogs = []
globalThis.logger = {
  info() {},
  warn(...args) { warnLogs.push(args.map(String).join(' ')) },
  error() {},
  debug() {},
  mark() {}
}

const { CustomGoogleGeminiClient } = await import('../client/CustomGoogleGeminiClient.js')

const SKIP_SIG = 'skip_thought_signature_validator'

function makeSoliumbraResponse({ thinkNya = '简短思考', gameContent = '正式回复', extraParts = [] } = {}) {
  return Response.json({
    candidates: [{
      finishReason: 'STOP',
      content: {
        role: 'model',
        parts: [
          ...extraParts,
          {
            functionCall: {
              name: 'soliumbra_reply',
              args: { think_nya: thinkNya, game_content: gameContent }
            }
          }
        ]
      }
    }]
  })
}

async function collectStoredChain(history, startId) {
  const chain = []
  let cursor = startId
  while (cursor) {
    const message = await history.getMessageById(cursor)
    if (!message) break
    chain.push(message)
    cursor = message.parentMessageId
  }
  return chain.reverse()
}

function makeTool({ name, isMcpTool = true, paramName = 'uri', func }) {
  return {
    name,
    isMcpTool,
    function: () => ({
      name,
      description: `测试工具 ${name}`,
      parameters: {
        type: 'object',
        properties: { [paramName]: { type: 'string' } },
        required: [paramName]
      }
    }),
    func
  }
}

function createReplyChannelClient({ history, fetch, tools = [], config = Config, onToolStart, userId = 10001 } = {}) {
  const client = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config,
    e: { sender: { role: 'member', user_id: userId } },
    ...history,
    ...(onToolStart ? { onToolStart } : {}),
    fetch
  })
  if (tools.length > 0) client.addTools(tools)
  return client
}

test('开启回复通道协议：发包投影静态基线、顶层 thoughtSignature、工具声明与解包落库纯对话，跨轮基线逐字节一致', async () => {
  toolForwardMock.forwardCalls.length = 0
  toolCallForwardCalls.length = 0
  const history = createAttemptHistory('gemini')
  const requests = []
  let toolStartCount = 0

  const client = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config: Config,
    ...history,
    onToolStart: () => { toolStartCount++ },
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      if (requests.length === 1) {
        return makeSoliumbraResponse({
          thinkNya: '第一轮外置思考',
          gameContent: '<game>\n<think>野生思考</think>\n你好，我是角色正文。\n</game>'
        })
      }
      if (requests.length === 2) {
        return makeSoliumbraResponse({
          thinkNya: '第二轮外置思考',
          gameContent: '第二轮纯净回复。'
        })
      }
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '普通模式续聊成功' }] } }]
      })
    }
  })

  // 第 1 轮：无历史，开启协议
  const first = await client.sendMessage('你好呀', {
    system: '你是测试角色小派，请保持温柔语气。',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'meow'
  })

  assert.equal(toolStartCount, 0, '仅调用 soliumbra_reply 不得触发 onToolStart')
  assert.equal(toolCallForwardCalls.length, 0, '不得触发外部工具转发卡片')
  assert.equal(toolForwardMock.forwardCalls.length, 0, '不得触发工具轮文本转发卡片')
  assert.equal(first.text, '你好，我是角色正文。')
  assert.match(first.thinking_text, /第一轮外置思考/)
  assert.match(first.thinking_text, /野生思考/)

  const req1 = requests[0]
  assert.equal(req1.system_instruction.parts[0].text, 'SPECIAL INSTRUCTION: think silently if needed. EFFORT LEVEL: 0.')
  assert.deepEqual(req1.toolConfig.functionCallingConfig, {
    mode: 'ANY',
    allowedFunctionNames: ['soliumbra_reply']
  })

  const decls = req1.tools.flatMap(t => t.functionDeclarations || [])
  const replyDecl = decls.find(d => d.name === 'soliumbra_reply')
  const contextDecl = decls.find(d => d.name === 'context')
  assert.ok(replyDecl, '必须声明 soliumbra_reply')
  assert.ok(contextDecl, '必须声明 context')
  assert.deepEqual(replyDecl.parameters.required, ['think_nya', 'game_content'])
  assert.deepEqual(replyDecl.parameters.propertyOrdering, ['think_nya', 'game_content'])
  assert.ok(!replyDecl.parameters.properties.think_nya.description.includes('\n'), 'think_nya 描述须为单行')

  // 静态基线（前 3 轮）+ 末尾同步节点（后 2 轮）
  assert.equal(req1.contents.length, 5)
  assert.equal(req1.contents[0].role, 'user')
  assert.equal(req1.contents[1].role, 'model')
  const initCallPart = req1.contents[1].parts.find(p => p.functionCall)
  assert.equal(initCallPart.functionCall.name, 'context')
  assert.deepEqual(initCallPart.functionCall.args, { query: 'init_world' })
  assert.equal(initCallPart.thoughtSignature, SKIP_SIG, 'thoughtSignature 必须在 Part 顶层')
  assert.equal(initCallPart.functionCall.thoughtSignature, undefined, '严禁写入 functionCall 内部')

  assert.equal(req1.contents[2].role, 'user')
  const initRespPart = req1.contents[2].parts[0]
  assert.equal(initRespPart.functionResponse.name, 'context')
  assert.equal(initRespPart.functionResponse.thoughtSignature, undefined, '严禁写入 functionResponse 内部')
  assert.match(JSON.stringify(initRespPart.functionResponse.response), /你是测试角色小派/)

  // 末尾同步节点包含首轮 user_input
  assert.equal(req1.contents[3].role, 'model')
  const syncCallPart1 = req1.contents[3].parts.find(p => p.functionCall)
  assert.equal(syncCallPart1.functionCall.name, 'context')
  assert.deepEqual(syncCallPart1.functionCall.args, { query: 'sync' })
  assert.equal(syncCallPart1.thoughtSignature, SKIP_SIG)
  assert.equal(syncCallPart1.functionCall.thoughtSignature, undefined)
  assert.equal(req1.contents[4].role, 'user')
  assert.equal(req1.contents[4].parts[0].functionResponse.response.content.user_input, '你好呀')

  // 所有 contents 项只含 role/parts，且不含历史内部字段
  assert.ok(req1.contents.every(c => Object.keys(c).every(k => ['role', 'parts'].includes(k))))

  // 第 2 轮：带历史，开启协议
  const storedBeforeSecond = await collectStoredChain(history, first.id)
  const storedSnapshot = structuredClone(storedBeforeSecond)
  assert.equal(storedBeforeSecond.length, 2)
  assert.equal(storedBeforeSecond[0].role, 'user')
  assert.equal(storedBeforeSecond[0].parts[0].text, '你好呀')
  assert.equal(storedBeforeSecond[1].role, 'model')
  assert.equal(storedBeforeSecond[1].parts[0].text, '你好，我是角色正文。')
  assert.ok(!JSON.stringify(storedBeforeSecond).includes('soliumbra_reply'), '落库历史不得包含协议结构')

  const second = await client.sendMessage('今天天气怎么样', {
    parentMessageId: first.id,
    system: '你是测试角色小派，请保持温柔语气。',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'meow'
  })
  assert.equal(second.text, '第二轮纯净回复。')
  assert.equal(toolStartCount, 0)

  // 原有历史对象未被原地修改（id/parentMessageId 与内容均完整）
  const storedAfterSecondPrefix = (await collectStoredChain(history, second.id)).slice(0, 2)
  assert.deepEqual(storedAfterSecondPrefix, storedSnapshot, '不得原地修改本地 history 条目')

  const req2 = requests[1]
  // 静态基线（前 3 轮）跨轮逐字节一致
  assert.equal(JSON.stringify(req2.contents.slice(0, 3)), JSON.stringify(req1.contents.slice(0, 3)), '未开群上下文时静态基线必须跨轮逐字节一致')
  // 历史助手正文投影为 soliumbra_reply，后续用户文本投影为 functionResponse(soliumbra_reply)
  const histModelCall = req2.contents[5].parts.find(p => p.functionCall)
  assert.equal(req2.contents[5].role, 'model')
  assert.equal(histModelCall.functionCall.name, 'soliumbra_reply')
  assert.equal(histModelCall.functionCall.args.game_content, '你好，我是角色正文。')
  assert.equal(histModelCall.thoughtSignature, SKIP_SIG)
  assert.equal(histModelCall.functionCall.thoughtSignature, undefined)

  assert.equal(req2.contents[6].role, 'user')
  assert.equal(req2.contents[6].parts[0].functionResponse.name, 'soliumbra_reply')
  assert.equal(req2.contents[6].parts[0].functionResponse.response.content.user_input, '今天天气怎么样')

  // 第 3 轮：关闭协议，同一会话直接以普通 Gemini 模式无缝续聊
  const third = await client.sendMessage('继续聊天', {
    parentMessageId: second.id,
    system: '普通系统提示',
    geminiReplyChannel: false
  })
  assert.equal(third.text, '普通模式续聊成功')
  const req3 = requests[2]
  assert.equal(req3.system_instruction.parts[0].text, '普通系统提示')
  assert.deepEqual(req3.contents.map(c => c.parts[0].text), ['你好呀', '你好，我是角色正文。', '今天天气怎么样', '第二轮纯净回复。', '继续聊天'])
})

test('客户端旁路门控：disableTools / search / codeExecution 任一为真时自动旁路协议，开启协议时跳过 syncInnerOs', async () => {
  for (const bypassOpt of [{ disableTools: true }, { search: true }, { codeExecution: true }]) {
    const history = createAttemptHistory('gemini')
    let capturedBody
    const client = new CustomGoogleGeminiClient({
      key: 'fixture-key',
      model: 'fixture-model',
      config: Config,
      ...history,
      fetch: async (url, options) => {
        capturedBody = JSON.parse(options.body)
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '普通响应' }] } }]
        })
      }
    })
    const res = await client.sendMessage('你好', {
      system: '原始系统提示',
      geminiReplyChannel: true,
      ...bypassOpt
    })
    assert.equal(res.text, '普通响应')
    assert.equal(capturedBody.system_instruction.parts[0].text, '原始系统提示', `旁路条件 ${JSON.stringify(bypassOpt)} 应保留原始 system`)
    assert.equal(capturedBody.contents.length, 1, `旁路条件 ${JSON.stringify(bypassOpt)} 不得投影协议历史`)
    assert.equal(capturedBody.contents[0].parts[0].text, '你好')
    const declNames = (capturedBody.tools || []).flatMap(t => (t.functionDeclarations || []).map(d => d.name))
    assert.ok(!declNames.includes('soliumbra_reply'), `旁路条件 ${JSON.stringify(bypassOpt)} 不得注入 soliumbra_reply`)
  }

  // 开启回复通道协议时跳过 syncInnerOs，不原地改写并持久化首条 user 消息
  const history = createAttemptHistory('gemini', [
    { role: 'user', content: '原始第一条消息' },
    { role: 'assistant', content: '原始回复' }
  ])
  const client = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config: Config,
    ...history,
    fetch: async () => makeSoliumbraResponse({ gameContent: '收到' })
  })
  await client.sendMessage('第二条消息', {
    parentMessageId: history.parentMessageId,
    system: '角色设定',
    geminiReplyChannel: true,
    paimon_globalInnerOs: 'GLOBAL-INNER-OS-BLOCK'
  })
  const stored = await collectStoredChain(history, history.parentMessageId)
  assert.equal(stored[0].parts[0].text, '原始第一条消息', '开启协议时不得通过 syncInnerOs 改写并持久化首条 user 消息')
})

test('内联图片挂载在独立 user 媒体轮且不混入 functionResponse，无外部工具时仍支持 turnParts 回填与媒体占位落库', async () => {
  const IMAGE_BYTES = 'iVBORw0KGgo='
  const history = createAttemptHistory('gemini')
  const requests = []
  const client = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config: Config,
    ...history,
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      return makeSoliumbraResponse({ gameContent: `看到了第${requests.length}张图` })
    }
  })

  // 首轮带图
  const first = await client.sendMessage('看这张图', {
    system: '测试设定',
    geminiReplyChannel: true,
    medias: [{ mimeType: 'image/png', data: IMAGE_BYTES }]
  })
  assert.equal(first.text, '看到了第1张图')
  const req1 = requests[0]
  assert.equal(req1.contents.length, 6)
  // 第 5 轮是 user(functionResponse: context)，第 6 轮是独立 user 媒体轮
  assert.ok(req1.contents[4].parts.every(p => !p.inline_data), 'functionResponse 轮严禁混入 inline_data')
  assert.equal(req1.contents[5].role, 'user')
  assert.deepEqual(req1.contents[5].parts, [{ inline_data: { mime_type: 'image/png', data: IMAGE_BYTES } }])

  // 落库历史中无 base64，仅保留媒体占位
  const stored1 = await collectStoredChain(history, first.id)
  assert.ok(stored1.every(m => !JSON.stringify(m).includes(IMAGE_BYTES)), '落库历史不得包含 base64')
  assert.ok(stored1.some(m => JSON.stringify(m).includes('[多媒体附件: image/png]')), '落库历史应保留媒体占位')

  // 第二轮带图（验证多轮投影中的独立图片轮位置与 turnParts 回填）
  const second = await client.sendMessage('再看一张', {
    parentMessageId: first.id,
    system: '测试设定',
    geminiReplyChannel: true,
    medias: [{ mimeType: 'image/jpeg', data: IMAGE_BYTES }]
  })
  assert.equal(second.text, '看到了第2张图')
  const req2 = requests[1]
  // [6] 是 user(functionResponse: soliumbra_reply)，[7] 是独立 user 媒体轮，[8..9] 是末尾同步节点
  assert.equal(req2.contents[6].role, 'user')
  assert.equal(req2.contents[6].parts[0].functionResponse.name, 'soliumbra_reply')
  assert.ok(req2.contents[6].parts.every(p => !p.inline_data), 'functionResponse(soliumbra_reply) 轮严禁混入 inline_data')
  assert.equal(req2.contents[7].role, 'user')
  assert.deepEqual(req2.contents[7].parts, [{ inline_data: { mime_type: 'image/jpeg', data: IMAGE_BYTES } }])
  assert.equal(req2.contents[8].role, 'model')
  assert.equal(req2.contents[8].parts.find(p => p.functionCall).functionCall.name, 'context')

  // 验证 turnParts 回填：即使库里首条消息已被替换为媒体占位，传入 turnParts 仍能还原为独立 user 媒体轮且不污染库内记录
  const firstUserMsgId = stored1[0].id
  await client.sendMessage('继续追问第一张图', {
    parentMessageId: second.id,
    system: '测试设定',
    geminiReplyChannel: true,
    turnParts: {
      id: firstUserMsgId,
      parts: [{ text: '看这张图' }, { inline_data: { mime_type: 'image/png', data: IMAGE_BYTES } }]
    }
  })
  const req3 = requests[2]
  // [4] 是首轮 user(functionResponse: context)，[5] 是回填的独立 user 媒体轮
  assert.equal(req3.contents[4].role, 'user')
  assert.ok(req3.contents[4].parts.every(p => !p.inline_data))
  assert.equal(req3.contents[5].role, 'user')
  assert.deepEqual(req3.contents[5].parts, [{ inline_data: { mime_type: 'image/png', data: IMAGE_BYTES } }])
  assert.ok(!JSON.stringify(await history.getMessageById(firstUserMsgId)).includes(IMAGE_BYTES), 'turnParts 回填不得写回历史存储')
})

test('双风格差异：meow 带猫神过场与软萌思考引导并声明正文守设定；neutral 全程中性无猫神人设或口癖', async () => {
  const bodies = {}
  for (const style of ['meow', 'neutral']) {
    const history = createAttemptHistory('gemini')
    const client = new CustomGoogleGeminiClient({
      key: 'fixture-key',
      model: 'fixture-model',
      config: Config,
      ...history,
      fetch: async (url, options) => {
        bodies[style] = JSON.parse(options.body)
        return makeSoliumbraResponse({ gameContent: '回复' })
      }
    })
    await client.sendMessage('测试风格', {
      system: '你是冷静的学者角色。',
      geminiReplyChannel: true,
      geminiReplyChannelStyle: style
    })
  }

  const meowStr = JSON.stringify(bodies.meow)
  assert.match(meowStr, /猫神|喵/)
  assert.match(meowStr, /软萌/)
  assert.match(meowStr, /严格遵循/)

  const neutralStr = JSON.stringify(bodies.neutral)
  assert.doesNotMatch(neutralStr, /猫神|喵|软萌|口癖/, 'neutral 风格不得包含猫神人设或口癖')
  assert.match(neutralStr, /你是冷静的学者角色/)
})

test('响应异常降级与兜底：soliumbra_reply 参数异常回退同轮正文、无可用正文时抛错、未调用工具时普通文本兜底放行', async () => {
  // 1) soliumbra_reply 参数缺失/为空串，但同轮有非思考普通文本 → 记录 warn 并回退到同轮普通文本
  warnLogs.length = 0
  const history1 = createAttemptHistory('gemini')
  const client1 = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config: Config,
    ...history1,
    fetch: async () => Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [
            { text: '同轮兜底普通文本' },
            { functionCall: { name: 'soliumbra_reply', args: { think_nya: '思考一下', game_content: '   ' } } }
          ]
        }
      }]
    })
  })
  const res1 = await client1.sendMessage('你好', { geminiReplyChannel: true })
  assert.equal(res1.text, '同轮兜底普通文本')
  assert.match(res1.thinking_text, /思考一下/)
  assert.ok(warnLogs.some(msg => msg.includes('soliumbra_reply')), '异常回退必须记录 warn 日志')

  // 2) soliumbra_reply 参数非对象且同轮无可用普通文本 → 记录 warn 并抛出协议错误（不返回假成功、不写入假历史）
  warnLogs.length = 0
  const history2 = createAttemptHistory('gemini')
  const client2 = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config: Config,
    ...history2,
    fetch: async () => Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [
            { functionCall: { name: 'soliumbra_reply', args: null } }
          ]
        }
      }]
    })
  })
  await assert.rejects(
    () => client2.sendMessage('你好', { geminiReplyChannel: true }),
    /解包失败|game_content/
  )
  assert.ok(warnLogs.some(msg => msg.includes('soliumbra_reply')), '解包失败必须记录 warn 日志')

  // 3) 模型未调用 soliumbra_reply 而直接返回非空普通文本 → 记录 warn 并兜底放行
  warnLogs.length = 0
  const history3 = createAttemptHistory('gemini')
  const client3 = new CustomGoogleGeminiClient({
    key: 'fixture-key',
    model: 'fixture-model',
    config: Config,
    ...history3,
    fetch: async () => Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ text: '直接吐出的普通文本' }]
        }
      }]
    })
  })
  const res3 = await client3.sendMessage('你好', { geminiReplyChannel: true })
  assert.equal(res3.text, '直接吐出的普通文本')
  assert.ok(warnLogs.some(msg => msg.includes('未收到 soliumbra_reply')), '未调用 soliumbra_reply 兜底放行必须记录 warn 日志')
  const stored3 = await collectStoredChain(history3, res3.id)
  assert.equal(stored3.at(-1).parts[0].text, '直接吐出的普通文本')
})

test('多轮真实工具调用：合并声明与 ANY 模式、触发 onToolStart 与合并转发、递归轮不追加同步节点且不污染 system', async () => {
  toolForwardMock.forwardCalls.length = 0
  toolCallForwardCalls.length = 0
  const history = createAttemptHistory('gemini')
  const requests = []
  const executedArgs = []
  let toolStartCount = 0

  const readMemoryTool = makeTool({
    name: 'read_memory',
    func: async (args) => {
      executedArgs.push(args)
      return { uri: args.uri, content: '用户养了一只叫橘子的橘猫' }
    }
  })

  const client = createReplyChannelClient({
    history,
    tools: [readMemoryTool],
    onToolStart: () => { toolStartCount++ },
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      if (requests.length === 1) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: '先去记忆库查一下', thought: true },
                {
                  functionCall: {
                    name: 'read_memory',
                    args: { uri: 'system://boot' }
                  },
                  thoughtSignature: 'real-sig-round-1'
                }
              ]
            }
          }]
        })
      }
      return makeSoliumbraResponse({
        thinkNya: '查到了猫叫橘子',
        gameContent: '你的橘猫叫橘子呀！'
      })
    }
  })

  const res = await client.sendMessage('我家的猫叫什么名字？', {
    system: '你是温柔的记忆助手。',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'meow'
  })

  assert.equal(requests.length, 2, '应发起 1 次工具轮 + 1 次终结回复轮')
  assert.equal(toolStartCount, 1, '真实工具轮必须触发 onToolStart')
  assert.deepEqual(executedArgs, [{ uri: 'system://boot' }])
  assert.equal(toolCallForwardCalls.length, 1, '真实工具轮必须记录合并转发')
  assert.equal(toolCallForwardCalls[0].records.length, 1)
  assert.equal(toolCallForwardCalls[0].records[0].name, 'read_memory')
  assert.equal(res.text, '你的橘猫叫橘子呀！')
  assert.match(res.thinking_text, /先去记忆库查一下[\s\S]*查到了猫叫橘子/, '思考内容应按时间顺序拼接')

  // 第 1 次请求：合并声明真实工具 + 协议工具，未达上限时 mode='ANY' 且不限制 allowedFunctionNames
  const req1 = requests[0]
  const declNames1 = req1.tools.flatMap(t => (t.functionDeclarations || []).map(d => d.name))
  assert.ok(declNames1.includes('read_memory'))
  assert.ok(declNames1.includes('soliumbra_reply'))
  assert.ok(declNames1.includes('context'))
  assert.deepEqual(req1.toolConfig.functionCallingConfig, { mode: 'ANY' })

  // 第 2 次请求（工具回调轮）：静态基线与首轮逐字节一致、不拼接“不要再次调用工具”、不重复追加末尾同步节点
  const req2 = requests[1]
  assert.equal(req2.system_instruction.parts[0].text, 'SPECIAL INSTRUCTION: think silently if needed. EFFORT LEVEL: 0.')
  assert.equal(JSON.stringify(req2.contents.slice(0, 3)), JSON.stringify(req1.contents.slice(0, 3)), '递归回调轮不得污染静态基线')
  assert.ok(!JSON.stringify(req2).includes('不要再次调用工具'), '开启协议时递归回调轮不得拼接“不要再次调用工具”')
  assert.deepEqual(req2.toolConfig.functionCallingConfig, { mode: 'ANY' })

  // 末尾应直接是真实工具调用与返回，不再追加 context(sync)
  assert.equal(req2.contents.length, 7)
  assert.equal(req2.contents[5].role, 'model')
  const toolCallPart = req2.contents[5].parts.find(p => p.functionCall)
  assert.equal(toolCallPart.functionCall.name, 'read_memory')
  assert.equal(toolCallPart.thoughtSignature, 'real-sig-round-1', '真实签名应原样保留在 Part 顶层')
  assert.equal(req2.contents[6].role, 'user')
  assert.equal(req2.contents[6].parts[0].functionResponse.name, 'read_memory')
  assert.equal(req2.contents[6].parts[0].functionResponse.response.content.content, '用户养了一只叫橘子的橘猫')

  // 落库链应保留完整真实工具调用、真实工具返回与解包正文
  const stored = await collectStoredChain(history, res.id)
  assert.equal(stored.length, 4)
  assert.equal(stored[0].role, 'user')
  assert.equal(stored[1].parts.find(p => p.functionCall).functionCall.name, 'read_memory')
  assert.equal(stored[2].parts[0].functionResponse.name, 'read_memory')
  assert.equal(stored[3].parts[0].text, '你的橘猫叫橘子呀！')
  assert.ok(!JSON.stringify(stored).includes('soliumbra_reply'), '落库历史不得包含 soliumbra_reply')
})

test('跨轮保留历史真实工具轮：read_memory 原文完整保留在 user_input 与 soliumbra_reply 之间、顶层补齐 thoughtSignature 且不原地改 history', async () => {
  const history = createAttemptHistory('gemini')
  const requests = []

  const readMemoryTool = makeTool({
    name: 'read_memory',
    func: async () => ({ content: '核心记忆原文：最喜欢的饮品是冰美式，绝不加糖。' })
  })

  const client = createReplyChannelClient({
    history,
    tools: [readMemoryTool],
    userId: 10002,
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      if (requests.length === 1) {
        // 故意省略 thoughtSignature，验证后续投影时在 Part 顶层补齐 skip_thought_signature_validator
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'read_memory', args: { uri: 'user://drink' } } }]
            }
          }]
        })
      }
      if (requests.length === 2) {
        return makeSoliumbraResponse({ gameContent: '记住啦，你喜欢无糖冰美式。' })
      }
      return makeSoliumbraResponse({ gameContent: '当然，依然是无糖冰美式！' })
    }
  })

  const first = await client.sendMessage('查一下我喜欢喝什么', {
    system: '你是咖啡馆店员。',
    geminiReplyChannel: true
  })
  const storedBeforeSecond = await collectStoredChain(history, first.id)
  const storedSnapshot = structuredClone(storedBeforeSecond)

  const second = await client.sendMessage('再确认一下我平时喝什么？', {
    parentMessageId: first.id,
    system: '你是咖啡馆店员。',
    geminiReplyChannel: true
  })
  assert.equal(second.text, '当然，依然是无糖冰美式！')

  // 原有历史对象未被原地修改（缺失签名的历史条目也没有被原地写脏）
  const storedAfterPrefix = (await collectStoredChain(history, second.id)).slice(0, storedBeforeSecond.length)
  assert.deepEqual(storedAfterPrefix, storedSnapshot, '投影不得原地修改本地 history 对象')

  // 第 3 次请求（第 2 轮对话）发包结构：
  // [0..2] 静态基线
  // [3..4] 第 1 轮 sync(user_input: '查一下我喜欢喝什么')
  // [5] model: functionCall(read_memory) + 顶层 thoughtSignature 补齐
  // [6] user: functionResponse(read_memory) 原文完整保留
  // [7] model: soliumbra_reply('记住啦，你喜欢无糖冰美式。')
  // [8] user: functionResponse(soliumbra_reply, { user_input: '再确认一下我平时喝什么？' })
  // [9..10] 末尾同步节点
  const req3 = requests[2]
  assert.equal(req3.contents.length, 11)
  assert.deepEqual(
    req3.contents.map(c => c.role),
    ['user', 'model', 'user', 'model', 'user', 'model', 'user', 'model', 'user', 'model', 'user'],
    '投影必须维持合法的 user/model 交替'
  )
  assert.equal(req3.contents[4].parts[0].functionResponse.response.content.user_input, '查一下我喜欢喝什么')
  const histCallPart = req3.contents[5].parts.find(p => p.functionCall)
  assert.equal(histCallPart.functionCall.name, 'read_memory')
  assert.equal(histCallPart.thoughtSignature, SKIP_SIG, '缺失 thoughtSignature 的历史真实工具 Part 须在顶层补齐')
  assert.equal(histCallPart.functionCall.thoughtSignature, undefined, '严禁写入 functionCall 内部')
  assert.equal(req3.contents[6].parts[0].functionResponse.name, 'read_memory')
  assert.equal(
    req3.contents[6].parts[0].functionResponse.response.content.content,
    '核心记忆原文：最喜欢的饮品是冰美式，绝不加糖。',
    '历史真实工具返回原文必须完整保留'
  )
  assert.equal(req3.contents[7].parts[0].functionCall.name, 'soliumbra_reply')
  assert.equal(req3.contents[7].parts[0].functionCall.args.game_content, '记住啦，你喜欢无糖冰美式。')
  assert.equal(req3.contents[8].parts[0].functionResponse.name, 'soliumbra_reply')
  assert.equal(req3.contents[8].parts[0].functionResponse.response.content.user_input, '再确认一下我平时喝什么？')
  assert.equal(req3.contents[9].parts.find(p => p.functionCall).functionCall.name, 'context')
})

test('同轮并发（真实工具 + soliumbra_reply）：先静默顺序执行真实工具并合并转发、直接结束不多发 HTTP、拼接思考且三段闭合落库可续聊', async () => {
  toolForwardMock.forwardCalls.length = 0
  toolCallForwardCalls.length = 0
  const history = createAttemptHistory('gemini')
  const requests = []
  const callOrder = []
  let toolStartCount = 0

  const readMemoryTool = makeTool({
    name: 'read_memory',
    func: async (args) => {
      callOrder.push(`read_memory:${args.uri}`)
      return { content: '旧喜好：红茶' }
    }
  })
  const saveMemoryTool = makeTool({
    name: 'save_memory',
    paramName: 'fact',
    func: async (args) => {
      callOrder.push(`save_memory:${args.fact}`)
      return { saved: true, fact: args.fact }
    }
  })
  const voiceTool = makeTool({
    name: 'send_voice',
    isMcpTool: false,
    paramName: 'text',
    func: async (args) => {
      callOrder.push(`send_voice:${args.text}`)
      return '语音已发送'
    }
  })

  const client = createReplyChannelClient({
    history,
    tools: [readMemoryTool, saveMemoryTool, voiceTool],
    userId: 10003,
    onToolStart: () => { toolStartCount++ },
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      if (requests.length === 1) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: '第一轮思考：先查旧记忆', thought: true },
                { functionCall: { name: 'read_memory', args: { uri: 'user://tea' } } }
              ]
            }
          }]
        })
      }
      if (requests.length === 2) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: '第二轮并发思考：同时保存新记忆并发语音', thought: true },
                { functionCall: { name: 'save_memory', args: { fact: '新喜好：乌龙茶' } } },
                { functionCall: { name: 'send_voice', args: { text: '记好啦' } } },
                {
                  functionCall: {
                    name: 'soliumbra_reply',
                    args: { think_nya: '并发收尾思考', game_content: '已经帮你更新成乌龙茶并发送语音啦！' }
                  }
                }
              ]
            }
          }]
        })
      }
      return makeSoliumbraResponse({ gameContent: '下一轮续聊正常。' })
    }
  })

  const first = await client.sendMessage('把我喜欢的茶改成乌龙茶，顺便发条语音', {
    system: '你是贴心助手。',
    geminiReplyChannel: true
  })

  assert.equal(requests.length, 2, '同轮并发后必须直接结束，不得额外发起第 3 次 HTTP 请求')
  assert.equal(toolStartCount, 2, '两次含真实工具的响应都必须触发 onToolStart')
  assert.deepEqual(callOrder, [
    'read_memory:user://tea',
    'save_memory:新喜好：乌龙茶',
    'send_voice:记好啦'
  ], '同轮并发的真实工具必须按顺序静默执行')

  // 合并转发只记录真实工具，不含 soliumbra_reply
  assert.equal(toolCallForwardCalls.length, 2)
  assert.deepEqual(toolCallForwardCalls[1].records.map(r => r.name), ['save_memory', 'send_voice'])
  assert.equal(toolForwardMock.forwardCalls.length, 0)

  assert.equal(first.text, '已经帮你更新成乌龙茶并发送语音啦！')
  assert.match(
    first.thinking_text,
    /第一轮思考：先查旧记忆[\s\S]*第二轮并发思考：同时保存新记忆并发语音[\s\S]*并发收尾思考/,
    '前面工具轮累积的 thinking_text 与最终 think_nya 必须按时间顺序拼接'
  )

  // 验证落库三段闭合链：
  const stored = await collectStoredChain(history, first.id)
  assert.equal(stored.length, 6)
  assert.deepEqual(
    stored[3].parts.filter(p => p.functionCall).map(p => p.functionCall.name),
    ['save_memory', 'send_voice'],
    '落库的真实工具调用轮不得包含 soliumbra_reply'
  )
  assert.deepEqual(
    stored[4].parts.map(p => p.functionResponse.name),
    ['save_memory', 'send_voice'],
    '必须补存对应的 user(functionResponse) 真实工具返回'
  )
  assert.equal(stored[5].role, 'model')
  assert.equal(stored[5].parts[0].text, '已经帮你更新成乌龙茶并发送语音啦！')
  assert.ok(!JSON.stringify(stored).includes('soliumbra_reply'), '落库历史不得包含 soliumbra_reply')

  // 次轮续聊：确认三段闭合链通过 normalizeGeminiHistory 且在发包投影中完整保留
  const second = await client.sendMessage('刚才帮我存了什么？', {
    parentMessageId: first.id,
    system: '你是贴心助手。',
    geminiReplyChannel: true
  })
  assert.equal(second.text, '下一轮续聊正常。')
  assert.equal(requests.length, 3)
  const reqNextJson = JSON.stringify(requests[2].contents)
  assert.match(reqNextJson, /save_memory/, '次轮发包必须保留同轮并发的真实工具调用')
  assert.match(reqNextJson, /新喜好：乌龙茶/, '次轮发包必须保留同轮并发的真实工具返回原文')
})

test('工具轮次上限收紧：达到 llm_maxToolRounds 时不设 mode NONE，而是收紧 allowedFunctionNames 为 soliumbra_reply', async () => {
  const history = createAttemptHistory('gemini')
  const requests = []
  const searchTool = makeTool({
    name: 'breath_search',
    paramName: 'q',
    func: async (args) => ({ hits: [`命中:${args.q}`] })
  })

  const client = createReplyChannelClient({
    history,
    config: { ...Config, llm_maxToolRounds: 1 },
    tools: [searchTool],
    userId: 10004,
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      if (requests.length <= 2) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'breath_search', args: { q: `第${requests.length}次检索` } } }]
            }
          }]
        })
      }
      return makeSoliumbraResponse({
        thinkNya: '到达上限，直接汇总回复',
        gameContent: '已根据检索结果汇总完毕。'
      })
    }
  })

  const res = await client.sendMessage('帮我深挖一下历史记忆', {
    system: '你是检索助手。',
    geminiReplyChannel: true
  })

  assert.equal(requests.length, 3)
  assert.deepEqual(requests[0].toolConfig.functionCallingConfig, { mode: 'ANY' })
  assert.deepEqual(requests[1].toolConfig.functionCallingConfig, { mode: 'ANY' })
  assert.deepEqual(
    requests[2].toolConfig.functionCallingConfig,
    { mode: 'ANY', allowedFunctionNames: ['soliumbra_reply'] },
    '达到工具轮次上限时必须收紧为仅允许 soliumbra_reply，而非 mode NONE'
  )
  assert.ok(!JSON.stringify(requests[2]).includes('不要再次调用工具'))
  assert.equal(res.text, '已根据检索结果汇总完毕。')
})

test('边界防泄漏与防断链：虚拟工具 context 不落库、并发解包失败不执行工具且次轮工具回调前缀逐字节一致', async () => {
  // 1) 模型在 ANY 下单独调用 context 且无可用正文 → 拦截抛错、不触发 onToolStart、不写入合并转发
  warnLogs.length = 0
  toolCallForwardCalls.length = 0
  let toolStartCount = 0
  const history1 = createAttemptHistory('gemini')
  const dummyTool = makeTool({ name: 'read_memory', func: async () => ({ ok: true }) })
  const client1 = createReplyChannelClient({
    history: history1,
    tools: [dummyTool],
    onToolStart: () => { toolStartCount++ },
    fetch: async () => Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'context', args: { query: 'sync' } } }]
        }
      }]
    })
  })
  await assert.rejects(
    () => client1.sendMessage('测试误调 context', { geminiReplyChannel: true }),
    /虚拟工具 context/
  )
  assert.equal(toolStartCount, 0)
  assert.equal(toolCallForwardCalls.length, 0)
  assert.ok(warnLogs.some(msg => msg.includes('虚拟工具 context')))

  // 2) 模型同时调用真实工具 + context → 仅执行并落库真实工具，context 不进入合并转发也不落库
  toolCallForwardCalls.length = 0
  const history2 = createAttemptHistory('gemini')
  const requests2 = []
  const client2 = createReplyChannelClient({
    history: history2,
    tools: [dummyTool],
    fetch: async (url, options) => {
      requests2.push(JSON.parse(options.body))
      if (requests2.length === 1) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { functionCall: { name: 'context', args: { query: 'sync' } } },
                { functionCall: { name: 'read_memory', args: { uri: 'user://ok' } } }
              ]
            }
          }]
        })
      }
      return makeSoliumbraResponse({ gameContent: '过滤 context 后正常完成' })
    }
  })
  const res2 = await client2.sendMessage('并发调 context 与真实工具', { geminiReplyChannel: true })
  assert.equal(res2.text, '过滤 context 后正常完成')
  assert.deepEqual(toolCallForwardCalls[0].records.map(r => r.name), ['read_memory'])
  const stored2 = await collectStoredChain(history2, res2.id)
  assert.ok(!JSON.stringify(stored2).includes('"name":"context"'), '落库历史不得泄漏虚拟工具 context')

  // 3) 同轮并发但 soliumbra_reply 参数畸形且无文本回退 → 提前抛错、不执行真实工具、不触发 onToolStart
  let sideEffectCount = 0
  let badToolStart = 0
  const history3 = createAttemptHistory('gemini')
  const sideEffectTool = makeTool({
    name: 'save_memory',
    paramName: 'fact',
    func: async () => {
      sideEffectCount++
      return { saved: true }
    }
  })
  const client3 = createReplyChannelClient({
    history: history3,
    tools: [sideEffectTool],
    onToolStart: () => { badToolStart++ },
    fetch: async () => Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [
            { functionCall: { name: 'save_memory', args: { fact: '不应落库' } } },
            { functionCall: { name: 'soliumbra_reply', args: { think_nya: '空正文', game_content: '' } } }
          ]
        }
      }]
    })
  })
  await assert.rejects(
    () => client3.sendMessage('并发畸形测试', { geminiReplyChannel: true }),
    /解包失败/
  )
  assert.equal(sideEffectCount, 0, '并发解包失败时不得执行带副作用的真实工具')
  assert.equal(badToolStart, 0)

  // 4) 多轮对话中次轮触发真实工具回调：回调轮前缀与次轮初始发包逐字节一致，且末尾不重复追加同步节点
  const history4 = createAttemptHistory('gemini', [
    { role: 'user', content: '第一轮提问' },
    { role: 'assistant', content: '第一轮回答' }
  ])
  const requests4 = []
  const client4 = createReplyChannelClient({
    history: history4,
    tools: [dummyTool],
    fetch: async (url, options) => {
      requests4.push(JSON.parse(options.body))
      if (requests4.length === 1) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'read_memory', args: { uri: 'user://turn2' } } }]
            }
          }]
        })
      }
      return makeSoliumbraResponse({ gameContent: '次轮回调完成' })
    }
  })
  const res4 = await client4.sendMessage('第二轮提问', {
    parentMessageId: history4.parentMessageId,
    system: '固定设定',
    geminiReplyChannel: true
  })
  assert.equal(res4.text, '次轮回调完成')
  assert.equal(requests4.length, 2)
  assert.equal(
    JSON.stringify(requests4[1].contents.slice(0, requests4[0].contents.length)),
    JSON.stringify(requests4[0].contents),
    '次轮工具回调应与次轮初始发包保持逐字节相同的前缀'
  )
  assert.equal(requests4[1].contents.at(-1).parts[0].functionResponse.name, 'read_memory', '次轮回调末尾不得重复追加同步节点')
})

test('回复通道协议：上下文注入下沉至末尾同步节点，跨轮不同注入下静态基线逐字节一致且工具回调前缀稳定', async () => {
  const history = createAttemptHistory('gemini')
  const requests = []
  const readMemoryTool = makeTool({
    name: 'read_memory',
    paramName: 'uri',
    func: async () => ({ content: '记忆正文' })
  })
  const client = createReplyChannelClient({
    history,
    tools: [readMemoryTool],
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body))
      if (requests.length === 1) {
        return makeSoliumbraResponse({ gameContent: '第一轮答复' })
      }
      if (requests.length === 2) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'read_memory', args: { uri: 'user://rain' } } }]
            }
          }]
        })
      }
      return makeSoliumbraResponse({ gameContent: '第二轮答复' })
    }
  })

  // 第 1 轮：首轮注入写入首轮末尾同步节点，不进静态基线与 system_instruction
  const first = await client.sendMessage('第一轮你好', {
    system: '固定静态角色设定',
    contextInjection: '【首轮浮现】喜欢红茶',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'meow'
  })
  assert.equal(first.text, '第一轮答复')
  const req1 = requests[0]
  assert.ok(!req1.system_instruction.parts[0].text.includes('【首轮浮现】喜欢红茶'))
  assert.ok(!JSON.stringify(req1.contents.slice(0, 3)).includes('【首轮浮现】喜欢红茶'), '静态基线不得包含上下文注入')
  assert.equal(req1.contents[2].parts[0].functionResponse.response.content.system_prompt, '固定静态角色设定')
  assert.equal(req1.contents.at(-1).parts[0].functionResponse.name, 'context')
  assert.equal(req1.contents.at(-1).parts[0].functionResponse.response.content.context_injection, '【首轮浮现】喜欢红茶')

  // 第 2 轮：换一份不同注入并触发真实工具回调
  const second = await client.sendMessage('第二轮下雨了吗', {
    parentMessageId: first.id,
    system: '固定静态角色设定',
    contextInjection: '【次轮浮现】今天下雨',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'meow'
  })
  assert.equal(second.text, '第二轮答复')
  assert.equal(requests.length, 3)

  const req2Init = requests[1]
  const req2Callback = requests[2]
  assert.equal(
    JSON.stringify(req2Init.contents.slice(0, 3)),
    JSON.stringify(req1.contents.slice(0, 3)),
    '两轮不同上下文注入下，静态基线必须保持逐字节一致'
  )
  assert.equal(
    req2Init.contents[4].parts[0].functionResponse.response.content.context_injection,
    undefined,
    '历史首轮同步节点不得携带当轮上下文注入'
  )
  assert.equal(req2Init.contents.at(-1).parts[0].functionResponse.name, 'context')
  assert.equal(req2Init.contents.at(-1).parts[0].functionResponse.response.content.context_injection, '【次轮浮现】今天下雨')
  assert.equal(
    JSON.stringify(req2Callback.contents.slice(0, req2Init.contents.length)),
    JSON.stringify(req2Init.contents),
    '次轮工具回调应保持包含上下文注入的完整前缀逐字节一致'
  )
  assert.equal(req2Callback.contents.at(-1).parts[0].functionResponse.name, 'read_memory')

  // 第 3 轮：空白注入时不额外写入 context_injection 字段
  const third = await client.sendMessage('第三轮空白注入', {
    parentMessageId: second.id,
    system: '固定静态角色设定',
    contextInjection: '   ',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'meow'
  })
  assert.equal(third.text, '第二轮答复')
  assert.equal(Object.hasOwn(requests[3].contents.at(-1).parts[0].functionResponse.response.content, 'context_injection'), false)
})
