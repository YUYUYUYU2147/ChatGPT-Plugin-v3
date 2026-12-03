import crypto from 'crypto'
import { GoogleGeminiClient } from './GoogleGeminiClient.js'
import { newFetch } from '../utils/proxy.js'
import _ from 'lodash'
import { sendToolCallForwardMsg, sendToolRoundTextForwardMsg } from '../utils/toolForward.js'
import { normalizeModelText, extractThinkTags } from '../utils/thinking.js'
import {
  REPLY_CHANNEL_CONTEXT_TOOL_NAME,
  REPLY_CHANNEL_SYSTEM_INSTRUCTION,
  REPLY_CHANNEL_TOOL_NAME,
  buildReplyChannelToolDeclarations,
  projectReplyChannelContents,
  shouldUseGeminiReplyChannel,
  unwrapSoliumbraReply
} from '../utils/geminiReplyChannel.js'
import { Config } from '../utils/config.js'
import { syncInnerOs } from '../utils/innerOs.js';
import { fetchWithConnectionRetry } from '../utils/network-retry.js'
import { createRedactor } from '../utils/redactPrivateNumbers.js'
import { redactArgsForLog } from '../utils/toolArgRedaction.js'
import { buildGeminiInlineParts, pickMediaList } from '../utils/visionPayload.js'
import { normalizeGeminiReplyChannelStyle } from '../utils/providerProfiles.js'

const BASEURL = 'https://generativelanguage.googleapis.com'

export const HarmCategory = {
  HARM_CATEGORY_UNSPECIFIED: 'HARM_CATEGORY_UNSPECIFIED',
  HARM_CATEGORY_HATE_SPEECH: 'HARM_CATEGORY_HATE_SPEECH',
  HARM_CATEGORY_SEXUALLY_EXPLICIT: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  HARM_CATEGORY_HARASSMENT: 'HARM_CATEGORY_HARASSMENT',
  HARM_CATEGORY_DANGEROUS_CONTENT: 'HARM_CATEGORY_DANGEROUS_CONTENT',
  HARM_CATEGORY_CIVIC_INTEGRITY: 'HARM_CATEGORY_CIVIC_INTEGRITY'
}

export const HarmBlockThreshold = {
  HARM_BLOCK_THRESHOLD_UNSPECIFIED: 'HARM_BLOCK_THRESHOLD_UNSPECIFIED',
  BLOCK_LOW_AND_ABOVE: 'BLOCK_LOW_AND_ABOVE',
  BLOCK_MEDIUM_AND_ABOVE: 'BLOCK_MEDIUM_AND_ABOVE',
  BLOCK_ONLY_HIGH: 'BLOCK_ONLY_HIGH',
  BLOCK_NONE: 'BLOCK_NONE',
  OFF: 'OFF'
}

/**
 * @typedef {{
 *   role: string,
 *   parts: Array<{
 *     text?: string,
 *     functionCall?: FunctionCall,
 *     functionResponse?: FunctionResponse,
 *     executableCode?: {
 *       language: string,
 *       code: string
 *     },
 *     codeExecutionResult?: {
 *       outcome: string,
 *       output: string
 *     }
 *   }>
 * }} Content
 *
 * Gemini消息的基本格式
 */

/**
 * @typedef {{
 *   searchEntryPoint: {
 *     renderedContent: string,
 *   },
 *   groundingChunks: Array<{
 *     web: {
 *       uri: string,
 *       title: string
 *     }
 *   }>,
 *   webSearchQueries: Array<string>
 * }} GroundingMetadata
 * 搜索结果的元数据
 */

/**
 * @typedef {{
 *    name: string,
 *    args: {},
 *    thoughtSignature?: string
 * }} FunctionCall
 *
 * Gemini的FunctionCall
 * thoughtSignature 用于严格验证函数调用的顺序和完整性
 */

/**
 * @typedef {{
 *   name: string,
 *   response: {
 *     name: string,
 *     content: {}
 *   },
 *   thoughtSignature?: string
 * }} FunctionResponse
 *
 * Gemini的Function执行结果包裹
 * 其中response可以为任意,本项目根据官方示例封装为name和content两个字段
 * thoughtSignature 必须按照收到的顺序原样返回
 */

export class CustomGoogleGeminiClient extends GoogleGeminiClient {
  constructor(props) {
    super(props)
    this.config = props.config || Config
    this.fetch = props.fetch || newFetch
    this.onToolStart = props.onToolStart || (() => {})
    this.model = props.model
    this.baseUrl = props.baseUrl || BASEURL
    this.supportFunction = true
    this.debug = props.debug
    this.providerName = props.providerName || ''
    // 工具调用附带文本的发送路径不经replyPureTextCallback（那里才有脱敏），
    // 因此本类自行持有同一套脱敏函数，供下方直接发送处使用
    this.redactPrivateNumber = createRedactor(Config.redactPrivateNumbers)
  }

  /**
   *
   * @param text
   * @param {{
   *     conversationId: string?,
   *     parentMessageId: string?,
   *     stream: boolean?,
   *     onProgress: function?,
   *     functionResponse?: FunctionResponse | FunctionResponse[],
   *     system: string?,
   *     video: string?,
   *     media: { mimeType: string, data: string }?,
   *     maxOutputTokens: number?,
   *     temperature: number?,
   *     topP: number?,
   *     tokK: number?,
   *     toolMode: 'AUTO' | 'ANY' | 'NONE'
   *     search: boolean,
   *     codeExecution: boolean,
   *     geminiReplyChannel: boolean?,
   *     geminiReplyChannelStyle: 'meow' | 'neutral'?,
   *     contextInjection: string?,
   *     turnParts: { id: string, parts: Array<object> }?,
   * }} opt
   * @returns {Promise<{conversationId: string?, parentMessageId: string, text: string, thinking_text?: string, id: string}>}
   */
  async sendMessage(text, opt = {}) {
    const Config = this.config
    const failResponse = async (message, terminalAction) => terminalAction()
    const useReplyChannel = shouldUseGeminiReplyChannel(opt)
    const replyChannelStyle = normalizeGeminiReplyChannelStyle(opt.geminiReplyChannelStyle)

    if (!opt.toolChain) {
      opt.toolChain = {
        depth: 0,
        calledTools: []
      };
    }
    let history = await this.getHistory(opt.parentMessageId)

    let maxHistory = 0
    if (Config.chatgptBlockCount) {
      // 限制历史记录最大轮数（按条数限制） maxHistory 必须是偶数
      maxHistory = Config.chatgptBlockCount;
      if (maxHistory % 2 !== 0) maxHistory += 1; // 强制保证是偶数，防止 Gemini 角色交替报错
    }

    // 面包版 思考模式/全局破限：确保第一条 user 消息使用最新配置，并持久化到 Redis
    // 开启回复通道协议时跳过 syncInnerOs，避免原地改写并持久化首条 user 落库消息
    if (!useReplyChannel) {
      syncInnerOs(history, opt.paimon_globalInnerOs, {
        getText: m => m.parts?.[0]?.text ?? '',
        setText: (m, t) => { if (m.parts?.[0]) m.parts[0].text = t },
        upsert: m => this.upsertMessage(m),
      })
    }

    let systemMessage = opt.system

    // 落库前把内联图片换成媒体占位，并保留 mime_type
    const getMessageForSave = (msg) => {
      let saveMsg = _.cloneDeep(msg);
      if (saveMsg.parts) {
        saveMsg.parts = saveMsg.parts.map(part => {
          if (part.inline_data) {
            // 取出 mimeType 并替换为文本占位符
            const mime = part.inline_data.mime_type || '未知类型';
            return { text: `[多媒体附件: ${mime}]` };
          }
          return part;
        });
      }
      return saveMsg;
    };


    // if (systemMessage) {
    //   history = history.reverse()
    //   history.push({
    //     role: 'model',
    //     parts: [
    //       {
    //         text: 'ok'
    //       }
    //     ]
    //   })
    //   history.push({
    //     role: 'user',
    //     parts: [
    //       {
    //         text: systemMessage
    //       }
    //     ]
    //   })
    //   history = history.reverse()
    // }
    const idThis = crypto.randomUUID()
    const idModel = crypto.randomUUID()
    /**
     * 本轮原始内容（文本 + 内联图片），工具轮按 id 回填到最初那一轮用。
     * 只活在本次请求：库里那条用户消息已被 getMessageForSave 换成媒体占位。
     * @type {{ id: string, parts: Array<object> } | undefined}
     */
    let turnParts = opt.turnParts
    if (opt.functionResponse && !Array.isArray(opt.functionResponse)) {
      opt.functionResponse = [opt.functionResponse]
    }
    const thisMessage = opt.functionResponse?.length > 0
      ? {
        role: 'user',
        // parts: [{
        //   functionResponse: opt.functionResponse
        // }],
        parts: opt.functionResponse.map(i => {
          return {
            functionResponse: i
          }
        }),
        id: idThis,
        parentMessageId: opt.parentMessageId || undefined
      }
      : {
        role: 'user',
        parts: text ? [{ text }] : [],
        id: idThis,
        parentMessageId: opt.parentMessageId || undefined
      }

    // 图片只跟用户这一轮走：functionResponse 轮再挂 inline_data 会被 Gemini 判为
    // "Request contains an invalid argument"。工具轮在拼请求体时按 turnParts 把这份
    // parts 回填到最初那一轮，回调轮本身仍然只有 function_response。
    if (!opt.functionResponse?.length) {
      const inlineParts = buildGeminiInlineParts(pickMediaList(opt))
      thisMessage.parts.push(...inlineParts)
      // 没有工具就没有工具轮，不必为回填留一份 base64 副本（SubLLM 单图识别走的就是这条路）
      // 开启回复通道协议时即使未挂外部工具也须保留 turnParts，以支持本轮原始图片回填
      if (inlineParts.length > 0 && (this.tools?.length > 0 || useReplyChannel)) {
        turnParts = { id: idThis, parts: _.cloneDeep(thisMessage.parts) }
      }
    }
    history.push(_.cloneDeep(thisMessage))
    const maxHistoryWithCurrentMessage = maxHistory > 0 ? maxHistory + 1 : 0
    const normalizedHistory = normalizeGeminiHistory(history, maxHistoryWithCurrentMessage)
    history = normalizedHistory.history
    if (this.debug && normalizedHistory.changed) {
      logger.info(`[Chatgpt][Gemini] cleaned invalid function-call history: ${JSON.stringify(normalizedHistory.stats)}`)
    }

    // retryConfig 根据是否处于备用模式决定使用的模型名称
    const modelToUse = this.model;
    let url = `${this.baseUrl}/v1beta/models/${modelToUse}:generateContent`

    const rawContents = history.map(({ id, role, parts }) => {
      if (!turnParts || id !== turnParts.id) return { role, parts }
      const restored = _.cloneDeep(turnParts.parts)
      if (restored[0]?.text !== undefined && typeof parts?.[0]?.text === 'string') {
        restored[0].text = parts[0].text
      }
      return { role, parts: restored }
    })

    let body = {
      // 不去兼容官方的简单格式了，直接用，免得function还要转换
      /**
       * @type Array<Content>
       */
      // 本地缓存还有 text/content 和链指针；只发送 Gemini 协议字段，不能原地删除缓存的历史关联。
      // 工具轮在同一处回填本轮原始图片：落库时 inline_data 已被 getMessageForSave 换成文本占位符，
      // 而 generateContent 每次请求都必须自带完整上下文，不回填的话模型拿到工具结果后就看不出图。
      // 首段文本以历史为准（syncInnerOs 可能刚写入全局提示），其余 parts 用本轮原始内容。
      contents: useReplyChannel
        ? projectReplyChannelContents({
          contents: rawContents,
          systemMessage,
          style: replyChannelStyle,
          contextInjection: opt.contextInjection
        })
        : rawContents,
      safetySettings: [
        { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.OFF },
        { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.OFF },
        { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.OFF },
        { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.OFF },
        { category: HarmCategory.HARM_CATEGORY_CIVIC_INTEGRITY, threshold: HarmBlockThreshold.BLOCK_NONE }
      ],
      generationConfig: {
        maxOutputTokens: opt.maxOutputTokens || Config.geminiMaxOutputTokens || 65536,
        temperature: opt.temperature ?? Config.gemini_temperature ?? 0.9,
        topP: opt.topP || 0.95,
        topK: opt.tokK || 16
      },
      tools: []
    }
    if (opt.thinkingLevel) {
      body.generationConfig.thinkingConfig = {
        thinkingLevel: opt.thinkingLevel
      }
    }
    if (useReplyChannel) {
      body.system_instruction = {
        parts: [{ text: REPLY_CHANNEL_SYSTEM_INSTRUCTION }]
      }
      const realDeclarations = (this.tools || []).map(tool => tool.function())
      const protocolDeclarations = buildReplyChannelToolDeclarations(replyChannelStyle)
      body.tools.push({
        functionDeclarations: [...realDeclarations, ...protocolDeclarations]
      })
      const forceReplyOnly = realDeclarations.length === 0 || opt.toolMode === 'NONE'
      delete opt.toolMode
      body.toolConfig = {
        functionCallingConfig: forceReplyOnly
          ? { mode: 'ANY', allowedFunctionNames: [REPLY_CHANNEL_TOOL_NAME] }
          : { mode: 'ANY' }
      }
    } else {
      if (systemMessage) {
        body.system_instruction = {
          parts: [{ text: systemMessage }]
        }
      }

      if (this.tools?.length > 0) {
        body.tools.push({
          functionDeclarations: this.tools.map(tool => tool.function())
          // codeExecution: {}
        })

        let mode = opt.toolMode || 'AUTO'
        // toolMode='NONE' 是上限机制强制设置的，不允许被覆盖
        if (mode !== 'NONE') {
          let lastFuncName = (/** @type {FunctionResponse[] | undefined}**/ opt.functionResponse)?.map(rsp => rsp.name)
          const mustSendNextTurn = ['searchImage', 'searchMusic', 'searchVideo']
          if (lastFuncName && lastFuncName?.find(name => mustSendNextTurn.includes(name))) {
            mode = 'ANY'
          }
        }
        // 防止死循环。
        delete opt.toolMode
        body.toolConfig = {
          functionCallingConfig: {
            mode
          }
        }
      }
    }
    if (opt.search) {
      body.tools.push({ googleSearch: {} })
    }
    if (opt.codeExecution) {
      body.tools.push({ codeExecution: {} })
    }
    // if (opt.media) {
    //   delete body.tools
    //   delete body.tool_config
    // }
    if (this.debug) {
      logger.info("body: " + JSON.stringify(body, null, 2))
    }
    const apiStartAt = Date.now()
    let result = await fetchWithConnectionRetry(this.fetch, url, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this._key
      }
    }, {
      onRetry: ({ error, retry, maxRetries, delayMs }) => {
        logger.warn(`[Chatgpt][Gemini] 连接失败 (${error.code || error.message})，${delayMs / 1000} 秒后进行第 ${retry}/${maxRetries} 次重试`)
      }
    })
    // 记录单次请求耗时，便于排查响应速度与重试累积的延迟。
    // 使用 mark 而非 info：日志配置中 info 级别不落盘，仅输出到控制台
    logger.mark(`[Chatgpt][Gemini] 模型[${this.model || '未知'}] 请求耗时 ${((Date.now() - apiStartAt) / 1000).toFixed(2)}秒, HTTP ${result.status}`)

    // 应用新的 failResponse 处理错误
    if (result.status !== 200) {
      const errorText = await result.text()
      return await failResponse(`Gemini API 错误 (${result.status}), 错误信息: ${errorText}`, () => {
        throw new Error(errorText)
      });
    }
    /**
     * @type {Content | undefined}
     */
    let responseContent
    /**
     * @type {{candidates: Array<{content: Content, groundingMetadata: GroundingMetadata, finishReason: string}>}}
     */
    let response = await result.json()
    if (this.debug) {
      logger.info("response: " + JSON.stringify(response, null, 2))
    }

    // 检查响应中是否包含错误
    if (response.error) {
      return await failResponse(`Gemini API 返回错误: ${JSON.stringify(response.error)}`, () => {
        throw new Error(JSON.stringify(response.error))
      });
    }

    try {
      // 返回 token 统计信息
      const usage = response.usageMetadata;
      if (usage) {
        const numTokens = usage.promptTokenCount || 0;
        const outTokens = usage.candidatesTokenCount || 0;
        const maxTokens = opt.maxOutputTokens || 0;
        const reportedCacheReadTokens = usage.cachedContentTokenCount;
        const cacheReadTokens = reportedCacheReadTokens ?? 0;
        const reportedReasoningTokens = usage.thoughtsTokenCount;
        const reasoningTokens = reportedReasoningTokens ?? 0;
        const freshInputTokens = numTokens >= cacheReadTokens
          ? numTokens - cacheReadTokens
          : numTokens;
        const cacheableInputTokens = freshInputTokens + cacheReadTokens;
        const cacheHitRate = cacheableInputTokens > 0
          ? (cacheReadTokens / cacheableInputTokens) * 100
          : 0;
        const totalTokenCount = usage.totalTokenCount ?? (numTokens + outTokens + reasoningTokens);
        const reasoningInfo = reportedReasoningTokens == null
          ? ''
          : ` | 推理Token(${reasoningTokens})`;
        const cacheReadInfo = reportedCacheReadTokens == null
          ? ''
          : ` | 缓存命中(${cacheReadTokens}, ${cacheHitRate.toFixed(1)}%)`;
        logger.info(`[Chatgpt][Gemini]${this.providerName ? `[${this.providerName}]` : ''} 输入Token(${numTokens})${maxTokens ? ` | 回复上限(${maxTokens})` : ''} | 回答Token(${outTokens})${reasoningInfo} | 累计Token(${totalTokenCount})${cacheReadInfo}`);
      }
    } catch (err) {
      logger.info(`[Chatgpt][Gemini] 打印 Token 日志失败: ${err.message}`);
    }

    if (response.promptFeedback?.blockReason) throw Object.assign(new Error(`模型拒绝回答：${response.promptFeedback.blockReason}`), { noRetry: true })

    // 检查 candidates 是否存在
    if (!response.candidates || response.candidates.length === 0) {
      return await failResponse(`API 返回的 candidates 为空`, () => {
        throw new Error('API 返回的 candidates 为空')
      });
    }

    const candidate = response.candidates[0]
    responseContent = candidate.content
    let groundingMetadata = candidate.groundingMetadata
    const finishReason = candidate.finishReason || 'UNKNOWN'
    if (groundingMetadata?.webSearchQueries?.length || groundingMetadata?.groundingChunks?.length || responseContent?.parts?.some(part => part.executableCode || part.codeExecutionResult)) this.onToolStart()
    const blockedReasons = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'OTHER']
    if (blockedReasons.includes(finishReason)) throw Object.assign(new Error(`模型拒绝回答：${finishReason}`), { noRetry: true })

    // 当模型没按要求写对参数时
    if (finishReason === 'MALFORMED_FUNCTION_CALL') {
      return await failResponse(`遇到 MALFORMED_FUNCTION_CALL 错误`, () => {
        throw new Error('遇到 MALFORMED_FUNCTION_CALL 错误')
      });
    }

    // 检查 responseContent 是否为空
    if (!responseContent || !responseContent.parts || responseContent.parts.length === 0) {
      if (finishReason === 'STOP') {
        // 模型正常生成结束，但返回了空内容，赋一个默认空文本以防止后续解构报错
        responseContent = { role: 'model', parts: [{ text: '' }] }
      } else {
        // 其他未知中断情况
        return await failResponse(`responseContent.parts 为空 (finishReason: ${finishReason})`, () => {
          throw new Error(`responseContent.parts 为空 (finishReason: ${finishReason})\n详情: ${JSON.stringify(candidate)}`)
        });
      }
    }
    // todo 空回复也可以重试
    const allFunctionCallParts = responseContent?.parts?.filter(i => i.functionCall) || []
    const soliumbraParts = useReplyChannel
      ? allFunctionCallParts.filter(i => i.functionCall.name === REPLY_CHANNEL_TOOL_NAME)
      : []
    const contextVirtualParts = useReplyChannel
      ? allFunctionCallParts.filter(i => i.functionCall.name === REPLY_CHANNEL_CONTEXT_TOOL_NAME)
      : []
    const realToolCallParts = useReplyChannel
      ? allFunctionCallParts.filter(i => !isReplyChannelVirtualToolName(i.functionCall.name))
      : allFunctionCallParts

    const savePlainReplyAndReturn = async (finalText, thinkingText) => {
      await this.upsertMessage(getMessageForSave(thisMessage))
      await this.upsertMessage({
        role: 'model',
        parts: [{ text: finalText }],
        id: idModel,
        parentMessageId: idThis
      })
      return {
        text: finalText,
        thinking_text: thinkingText,
        conversationId: '',
        parentMessageId: idThis,
        id: idModel
      }
    }
    const stripVirtualToolCallParts = (parts = []) => parts.filter(
      part => !isReplyChannelVirtualToolName(part?.functionCall?.name)
    )

    if (useReplyChannel && soliumbraParts.length > 0 && realToolCallParts.length === 0) {
      const { finalText, thinkingText } = resolveReplyChannelFinal(soliumbraParts[0], responseContent)
      return await savePlainReplyAndReturn(finalText, thinkingText)
    }

    // 仅调用协议虚拟工具 context（无真实工具、无 soliumbra_reply）：不执行、不落库，尝试回退同轮普通文本或抛错
    if (useReplyChannel && contextVirtualParts.length > 0 && realToolCallParts.length === 0 && soliumbraParts.length === 0) {
      logger.warn('[ChatGPT][Gemini] 回复通道协议收到未预期的虚拟工具 context 调用，已拦截且不写入历史')
      const handled = handleSearchResponse(_.cloneDeep(responseContent))
      const fallback = extractThinkTags(handled.final)
      const thinkingSegments = [handled.thinking, fallback.thinking].filter(Boolean)
      if (fallback.text) {
        return await savePlainReplyAndReturn(fallback.text, thinkingSegments.join('\n'))
      }
      throw new Error('Gemini 回复通道协议异常：模型仅调用虚拟工具 context 且无可用普通文本回退')
    }

    if (realToolCallParts.length > 0) {
      const hasConcurrentSoliumbra = useReplyChannel && soliumbraParts.length > 0
      // 同轮并发先校验解包（纯内存无副作用），若 soliumbra_reply 畸形且无文本回退则直接抛错，避免执行真实工具后落库断链
      const concurrentFinal = hasConcurrentSoliumbra
        ? resolveReplyChannelFinal(soliumbraParts[0], responseContent)
        : null
      this.onToolStart()
      const toolNames = realToolCallParts.map(i => i.functionCall.name);
      /** 工具调用最大轮次数 */
      const maxToolRounds = Config.llm_maxToolRounds
      // 最多允许连续 maxToolRounds 轮工具调用，不限制单次并行调用的工具数量
      // 注意：不再按工具名判断"重复调用"，同一工具不同 action 是合法场景（如 scheduleGroupTask 的 list→remove）
      const toolLimitReached = opt.toolChain.depth >= maxToolRounds;
      // functionCall - 提取所有的真实工具 functionCall 部分（保留原始顺序，排除终结回复工具）
      const functionCallParts = realToolCallParts
      const functionCall = functionCallParts.map(i => i.functionCall)

      // 提取 thoughtSignatures - 按照文档规则处理
      // 单次调用：第一个 functionCall 包含签名
      // 并行调用：只有第一个 functionCall 包含签名
      // 多步（顺序）调用：每个 functionCall 都有签名
      const thoughtSignatures = functionCallParts
        .map(part => part.functionCall?.thoughtSignature)
        .filter(sig => sig !== undefined && sig !== null)

      // 工具轮附带文本：归一化后以合并转发立即单独外发，不再裸发群消息；
      // 同轮并发含 soliumbra_reply 时直接作为终结轮处理，不触发中间轮文本转发
      const replyText = hasConcurrentSoliumbra
        ? ''
        : responseContent.parts.find(i => i.text && i.thought !== true)?.text
      let roundThinking = ''
      if (replyText && replyText.trim()) {
        // 走统一的工具轮文本外发：归一化后以合并转发单独发出，
        // 不再按 sf 图片 / 长文本两分支裸发群消息。
        // 脱敏保留本仓约束：这条路径不经 replyPureTextCallback，需自行过一遍号码脱敏。
        const normalized = normalizeModelText(replyText, {
          toolNames,
          inToolRound: true
        })
        roundThinking = normalized.thinking
        if (normalized.text) {
          await sendToolRoundTextForwardMsg(this.e, [{
            text: this.redactPrivateNumber(normalized.text),
            provider: 'Gemini',
            round: opt.toolChain.depth + 1
          }])
        }
      }
      let /** @type {FunctionResponse[]} **/ fcResults = []
      const toolForwardRecords = []
      for (let fc of functionCall) {
        const funcName = fc.name
        logger.info(`[Chatgpt][Gemini][工具调用][${funcName}]: ${JSON.stringify(fc.args || {})}`)
        const toolArgsForForward = _.cloneDeep(fc.args || {})
        let chosenTool = this.tools.find(t => t.name === funcName)
        /**
         * @type {FunctionResponse}
         */
        let functionResponse = {
          name: funcName,
          response: {
            name: funcName,
            content: null
          }
        }

        // 关键：保留 thoughtSignature (适用于 Gemini Thinking 模型)
        // 根据文档：
        // - 单次调用：只有一个签名，添加到唯一的 response
        // - 并行调用：只有第一个有签名，仅添加到第一个 response
        // - 多步调用：每个都有签名，按索引添加
        if (fc.thoughtSignature) {
          functionResponse.thoughtSignature = fc.thoughtSignature
        }

        if (!chosenTool) {
          // 根本没有这个工具！
          logger.warn(`Function ${funcName} not found.`)
          functionResponse.response.content = {
            error: `Function ${funcName} doesn't exist`
          }
        } else {
          // execute function
          try {
            let args
            if (chosenTool.isMcpTool) {
              args = Object.assign({}, toolArgsForForward)
            } else {
              let isAdmin = ['admin', 'owner'].includes(this.e.sender.role) || (this.e.group?.is_admin && this.e.isMaster)
              // let isOwner = ['owner'].includes(this.e.sender.role) || (this.e.group?.is_owner && this.e.isMaster)
              args = Object.assign({}, toolArgsForForward, {
                isAdmin,
                // isOwner,
                sender: this.e.sender.user_id,
                mode: 'gemini'
              })
            }
            functionResponse.response.content = await chosenTool.func(args, this.e)
            logger.info(`[Chatgpt][Gemini][工具返回][${funcName}]: ${JSON.stringify(functionResponse.response.content)}`)
          } catch (err) {
            logger.error(err)
            functionResponse.response.content = {
              error: `Function execute error: ${err.message}`
            }
          }
        }
        toolForwardRecords.push({
          platform: 'Gemini',
          round: opt.toolChain.depth + 1,
          name: funcName,
          args: redactArgsForLog(funcName, toolArgsForForward),
          result: functionResponse.response.content
        })
        fcResults.push(functionResponse)
      }
      sendToolCallForwardMsg(this.e, toolForwardRecords, 'Gemini工具调用与返回')

      // 同轮并发（真实工具 + soliumbra_reply）：静默执行真实工具后直接解包结束，不再发起额外 HTTP 请求；
      // 落库闭合为 model(真实工具调用) -> user(真实工具返回) -> model(解包正文) 三段链，防止下轮剥离孤儿调用
      if (hasConcurrentSoliumbra) {
        const { finalText, thinkingText, handled } = concurrentFinal
        const realOnlyParts = stripVirtualToolCallParts(handled.responseContent?.parts)
        const idToolResp = crypto.randomUUID()
        const idFinalModel = crypto.randomUUID()

        await this.upsertMessage(getMessageForSave(thisMessage))
        await this.upsertMessage({
          role: 'model',
          parts: realOnlyParts,
          id: idModel,
          parentMessageId: idThis
        })
        await this.upsertMessage({
          role: 'user',
          parts: fcResults.map(fr => ({ functionResponse: fr })),
          id: idToolResp,
          parentMessageId: idModel
        })
        await this.upsertMessage({
          role: 'model',
          parts: [{ text: finalText }],
          id: idFinalModel,
          parentMessageId: idToolResp
        })
        return {
          text: finalText,
          thinking_text: thinkingText,
          conversationId: '',
          parentMessageId: idToolResp,
          id: idFinalModel
        }
      }

      // 工具回调轮不携带媒体：摘掉 media/medias 避免把整段 base64 复制进递归调用；
      // 本轮原始内容必须带下去，它用于回填到最初那一轮，与回调轮本身无关
      const { media: _media, medias: _medias, ...optWithoutMedia } = opt
      let responseOpt = _.cloneDeep(optWithoutMedia)
      if (turnParts) responseOpt.turnParts = turnParts
      responseOpt.parentMessageId = idModel
      responseOpt.functionResponse = fcResults
      responseOpt.toolChain = {
        depth: opt.toolChain.depth + 1,
        calledTools: [...opt.toolChain.calledTools, ...toolNames]
      };

      // 达到工具调用上限时：统一通过 toolMode='NONE' 传递信号（普通模式禁用工具；回复通道协议收紧为仅允许终结回复工具）
      if (toolLimitReached) {
        if (useReplyChannel) {
          logger.warn(`[ChatGPT][Gemini] 回复通道协议工具调用已达最大轮次上限 ${maxToolRounds} 轮，收紧下一轮仅允许调用 ${REPLY_CHANNEL_TOOL_NAME}`)
        } else {
          logger.warn(`Gemini工具调用已达最大轮次上限 ${maxToolRounds} 轮，强制下一轮不使用工具`)
        }
        responseOpt.toolMode = 'NONE'
      }

      // 开启回复通道协议时不向 system 拼接“不要再次调用工具”，保持静态基线纯净并允许 soliumbra_reply 收尾
      if (!useReplyChannel) {
        const toolResultPrefix = "以下是工具调用的结果，请直接回答用户，不要再次调用工具：\n\n";
        if (responseOpt.system) {
          responseOpt.system = toolResultPrefix + responseOpt.system;
        } else {
          responseOpt.system = toolResultPrefix;
        }
      }

      // 递归直到返回text
      // 先把这轮的消息存下来（开启协议时过滤虚拟工具调用，禁止 context/soliumbra_reply 落库）
      await this.upsertMessage(getMessageForSave(thisMessage))
      const handled = handleSearchResponse(responseContent)
      responseContent = handled.responseContent
      if (useReplyChannel && Array.isArray(responseContent?.parts)) {
        responseContent = {
          ...responseContent,
          parts: stripVirtualToolCallParts(responseContent.parts)
        }
      }
      const respMessage = Object.assign(responseContent, {
        id: idModel,
        parentMessageId: idThis
      })
      await this.upsertMessage(respMessage)

      // 工具结果仅在当前请求的历史缓冲中续接。
      const toolResult = await this.sendMessage('', responseOpt)
      // 思考内容跨工具轮累积：本轮思考（含被重归类的独白）拼在后续递归结果之前，保持时间顺序
      const roundThinkingText = roundThinking + (handled.thinking || '')
      if (roundThinkingText) {
        toolResult.thinking_text = roundThinkingText + (toolResult.thinking_text || '')
      }
      return toolResult
    }
    if (responseContent) {
      await this.upsertMessage(getMessageForSave(thisMessage))
      const respMessage = Object.assign(responseContent, {
        id: idModel,
        parentMessageId: idThis
      })
      await this.upsertMessage(respMessage)
    }
    let { final, thinking } = handleSearchResponse(responseContent)
    if (useReplyChannel && final.trim()) {
      logger.warn('[ChatGPT][Gemini] 回复通道协议未收到 soliumbra_reply 调用，按普通文本兜底放行')
    }
    try {
      if (groundingMetadata?.groundingChunks) {
        final += '\n参考资料\n'
        groundingMetadata.groundingChunks.forEach(chunk => {
          // final += `[${chunk.web.title}](${chunk.web.uri})\n`
          final += `[${chunk.web.title}]\n`
        })
        logger.info('[Chatgpt][Gemini Grounding] 搜索查询: ' + groundingMetadata.webSearchQueries.join(', '));
      }
    } catch (err) {
      logger.warn(err)
    }

    return {
      text: final,
      thinking_text: thinking,
      conversationId: '',
      parentMessageId: idThis,
      id: idModel
    }
  }
}

/**
 * 处理成单独的text
 * @param {Content} responseContent
 * @returns {{final: string, responseContent}}
 */
function normalizeGeminiHistory(history, maxHistory = 0) {
  const stats = {
    originalLength: history?.length || 0,
    trimmed: 0,
    droppedLeadingModel: 0,
    droppedFunctionResponse: 0,
    droppedFunctionCall: 0,
    strippedFunctionCall: 0,
    finalLength: 0
  }
  let normalized = Array.isArray(history) ? history.filter(Boolean) : []

  if (maxHistory > 0 && normalized.length > maxHistory) {
    let start = normalized.length - maxHistory

    // Gemini requires a functionResponse turn to be immediately preceded by
    // its model functionCall turn. Include the whole tool exchange when the
    // configured history limit cuts into the middle of it.
    while (start > 0 && isGeminiFunctionResponse(normalized[start])) {
      start--
    }
    while (start > 0 && isGeminiFunctionCall(normalized[start])) {
      start--
    }

    normalized = normalized.slice(start)
    stats.trimmed = start
  }

  normalized = stripInvalidGeminiFunctionTurns(normalized, stats)

  // Keep Gemini history starting from a user turn. If the suffix starts at a
  // model turn, dropping it can expose an orphan functionResponse, so clean
  // again after each leading drop.
  while (normalized.length > 0 && normalized[0]?.role !== 'user') {
    normalized.shift()
    stats.droppedLeadingModel++
    normalized = stripInvalidGeminiFunctionTurns(normalized, stats)
  }

  stats.finalLength = normalized.length
  return {
    history: normalized,
    stats,
    changed: stats.trimmed > 0 ||
      stats.droppedLeadingModel > 0 ||
      stats.droppedFunctionResponse > 0 ||
      stats.droppedFunctionCall > 0 ||
      stats.strippedFunctionCall > 0
  }
}

function stripInvalidGeminiFunctionTurns(history, stats) {
  const cleaned = []

  for (let i = 0; i < history.length; i++) {
    const content = history[i]
    if (isGeminiFunctionResponse(content)) {
      if (isGeminiFunctionCall(cleaned[cleaned.length - 1])) {
        cleaned.push(content)
      } else {
        stats.droppedFunctionResponse++
      }
      continue
    }

    if (isGeminiFunctionCall(content)) {
      if (isMatchingGeminiFunctionResponse(content, history[i + 1])) {
        cleaned.push(content)
        continue
      }

      const textOnlyContent = stripGeminiFunctionCallParts(content)
      if (textOnlyContent) {
        cleaned.push(textOnlyContent)
        stats.strippedFunctionCall++
      } else {
        stats.droppedFunctionCall++
      }
      continue
    }

    cleaned.push(content)
  }

  return cleaned
}

function isGeminiFunctionCall(content) {
  return Array.isArray(content?.parts) && content.parts.some(part => part?.functionCall)
}

function isGeminiFunctionResponse(content) {
  return Array.isArray(content?.parts) && content.parts.some(part => part?.functionResponse)
}

function isMatchingGeminiFunctionResponse(functionCallContent, functionResponseContent) {
  if (!isGeminiFunctionResponse(functionResponseContent)) {
    return false
  }

  const functionCallNames = getGeminiFunctionCallNames(functionCallContent)
  const functionResponseNames = getGeminiFunctionResponseNames(functionResponseContent)
  if (functionCallNames.length === 0 || functionCallNames.length !== functionResponseNames.length) {
    return false
  }

  const responseNameCounts = new Map()
  for (const name of functionResponseNames) {
    responseNameCounts.set(name, (responseNameCounts.get(name) || 0) + 1)
  }

  for (const name of functionCallNames) {
    const count = responseNameCounts.get(name) || 0
    if (count <= 0) {
      return false
    }
    responseNameCounts.set(name, count - 1)
  }

  return true
}

function getGeminiFunctionCallNames(content) {
  return (content.parts || [])
    .map(part => part?.functionCall?.name)
    .filter(Boolean)
}

function getGeminiFunctionResponseNames(content) {
  return (content.parts || [])
    .map(part => part?.functionResponse?.name)
    .filter(Boolean)
}

function stripGeminiFunctionCallParts(content) {
  const parts = content.parts?.filter(part => !part?.functionCall) || []
  if (parts.length === 0) {
    return null
  }
  return {
    ...content,
    parts
  }
}

function isReplyChannelVirtualToolName(name) {
  return name === REPLY_CHANNEL_TOOL_NAME || name === REPLY_CHANNEL_CONTEXT_TOOL_NAME
}

function resolveReplyChannelFinal(soliumbraPart, content) {
  const unpacked = unwrapSoliumbraReply(soliumbraPart.functionCall.args)
  const handled = handleSearchResponse(_.cloneDeep(content))
  const thinkingSegments = [handled.thinking, unpacked.thinking].filter(Boolean)
  let finalText = unpacked.text

  if (!unpacked.ok) {
    logger.warn('[ChatGPT][Gemini] 回复通道协议 soliumbra_reply 参数缺失或 game_content 为空，尝试回退到同轮普通文本')
    const fallback = extractThinkTags(handled.final)
    if (fallback.thinking) thinkingSegments.push(fallback.thinking)
    if (fallback.text) {
      finalText = fallback.text
    } else {
      throw new Error('Gemini 回复通道协议解包失败：soliumbra_reply 缺少有效 game_content 且无可用普通文本回退')
    }
  }

  return {
    finalText,
    thinkingText: thinkingSegments.join('\n'),
    handled
  }
}

/**
 * 拆分正式回复与思考内容（Gemini 思考 part 形如 { text, thought: true }）
 * @param {Content} responseContent
 * @returns {{final: string, thinking: string, responseContent}}
 */
function handleSearchResponse(responseContent) {
  let final = ''
  let thinking = ''

  // 如果 responseContent 不存在或没有 parts,直接返回
  if (!responseContent || !responseContent.parts) {
    return {
      final,
      thinking,
      responseContent
    }
  }

  // 遍历每个 part 并处理
  responseContent.parts = responseContent.parts.map((part) => {
    // 思考 part 只收集到 thinking，不并入正式回复；part 原样返回，保证 thoughtSignature 与历史回放语义不变
    if (part.thought === true) {
      if (typeof part.text === 'string') thinking += part.text
      return { ...part }
    }

    let newText = ''

    if (part.text) {
      newText += part.text
      final += part.text // 累积到 final
    }
    if (part.executableCode) {
      const codeBlock = '\n执行代码：\n' + '```' + part.executableCode.language + '\n' + part.executableCode.code.trim() + '\n```\n\n'
      newText += codeBlock
      final += codeBlock // 累积到 final
    }
    if (part.codeExecutionResult) {
      const resultBlock = `\n执行结果(${part.codeExecutionResult.outcome})：\n` + '```\n' + part.codeExecutionResult.output + '\n```\n\n'
      newText += resultBlock
      final += resultBlock // 累积到 final
    }

    // 返回更新后的 part，但不设置空的 text
    const updatedPart = { ...part }
    if (newText) {
      updatedPart.text = newText // 仅在 newText 非空时设置 text
    } else {
      delete updatedPart.text // 如果 newText 是空的，则删除 text 字段
    }

    return updatedPart
  })

  return {
    final,
    thinking,
    responseContent
  }
}
