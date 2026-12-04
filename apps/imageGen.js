import plugin from '../../../lib/plugins/plugin.js'
import { Config } from '../utils/config.js'
import { generateImage } from '../utils/imageGen.js'

const USAGE = '用法：#画图 画面描述\n例如：#画图 一只戴红色蝴蝶结的柴犬，卡通风格'

export class imageGen extends plugin {
  constructor() {
    super({
      name: 'ChatGPT-Plugin 内置生图',
      dsc: '通过 Responses API 的 image_generation 工具直接生图：#画图 / #ai画图',
      event: 'message',
      priority: 500,
      rule: [
        { reg: '^#(?:ai)?画图[\\s\\S]*$', fnc: 'draw' }
      ]
    })
  }

  async draw(e) {
    if (Config.imageGenMasterOnly && !e.isMaster) {
      await this.reply('内置生图当前仅限主人使用。', true)
      return true
    }
    const prompt = String(e.msg || '').replace(/^#(?:ai)?画图\s*/i, '').trim()
    if (!prompt) {
      await this.reply(USAGE, true)
      return true
    }
    if (!Config.imageGenBaseUrl || !Config.imageGenApiKey) {
      await this.reply('尚未配置内置生图 API，请主人在锅巴「智能模式 绘画设置 → 内置 Responses 生图设置」中填写地址与 Key。', true)
      return true
    }
    await this.reply(`正在生成图片，请稍候…\n提示词：${prompt}`, true)
    try {
      const file = await generateImage(prompt, {
        baseUrl: Config.imageGenBaseUrl,
        apiKey: Config.imageGenApiKey,
        model: Config.imageGenModel,
        size: Config.imageGenSize,
        quality: Config.imageGenQuality,
        format: Config.imageGenFormat,
        timeout: Config.imageGenTimeout
      })
      await this.reply(segment.image(file), true)
    } catch (err) {
      logger.error('[ChatGPT][ImageGen] 生成失败：', err.message)
      await this.reply(`生图失败：${String(err.message).slice(0, 200)}`, true)
    }
    return true
  }
}
