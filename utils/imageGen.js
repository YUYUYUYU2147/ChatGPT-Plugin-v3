import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/** 单张图片的最大字节数，防止上游返回异常大文件把内存/磁盘打满 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** 把 base_url 规范成 Responses 端点（已以 /responses 结尾则原样返回） */
export function responsesEndpoint (baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) {
    throw new Error('生图 API 地址必须是 http(s) 链接')
  }
  return /\/responses$/i.test(base) ? base : `${base}/responses`
}

function gunzipIfNeeded (buf) {
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      return zlib.gunzipSync(buf, { maxOutputLength: MAX_IMAGE_BYTES })
    } catch {
      return buf
    }
  }
  return buf
}

/** 只接受可识别的图片签名，避免把 HTML/JSON 错误页当图片落盘 */
function isKnownImage (buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true // PNG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true // JPEG
  const head6 = buf.length >= 6 ? buf.subarray(0, 6).toString('ascii') : ''
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return true
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true
  return false
}

async function fetchImageResponse (url, { fetchImpl, signal, maxHops = 3 }) {
  let current = url
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const resp = await fetchImpl(current, { signal, redirect: 'manual' })
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers?.get?.('location')
      try { await resp.body?.cancel?.() } catch { }
      if (!location) throw new Error(`图片下载重定向缺少 Location（HTTP ${resp.status}）`)
      const next = new URL(location, current)
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Error('图片下载重定向到非 http(s) 地址')
      }
      current = next.toString()
      continue
    }
    return resp
  }
  throw new Error('图片下载重定向次数过多')
}

async function readCappedBody (resp, controller) {
  const declared = Number(resp.headers?.get?.('content-length') || 0)
  if (declared > MAX_IMAGE_BYTES) {
    throw new Error('图片超过体积上限')
  }
  const reader = resp.body?.getReader?.()
  if (!reader) {
    const buf = Buffer.from(await resp.arrayBuffer())
    if (buf.length > MAX_IMAGE_BYTES) throw new Error('图片超过体积上限')
    return buf
  }
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_IMAGE_BYTES) {
      controller?.abort?.()
      throw new Error('图片超过体积上限')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * 把上游返回的图片结果（URL / data URI / 裸 base64）解析成 Buffer。
 * 下载只接受 http(s)，拒绝重定向，并限制总体积。
 */
export async function resolveImageBuffer (result, { fetchImpl = globalThis.fetch, timeout = 300000 } = {}) {
  if (typeof result !== 'string' || !result) {
    throw new Error('上游没有返回图片数据')
  }
  let buf
  if (/^https?:\/\//i.test(result)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const resp = await fetchImageResponse(result, { fetchImpl, signal: controller.signal })
      if (!resp.ok) throw new Error(`图片下载失败 HTTP ${resp.status}`)
      const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase()
      if (contentType && !contentType.startsWith('image/') && !contentType.startsWith('application/octet-stream')) {
        throw new Error(`图片下载返回了非图片类型：${contentType}`)
      }
      buf = await readCappedBody(resp, controller)
    } finally {
      clearTimeout(timer)
    }
  } else {
    const match = /^data:[^;]+;base64,(.*)$/is.exec(result)
    buf = Buffer.from(match ? match[1] : result, 'base64')
  }
  buf = gunzipIfNeeded(buf)
  if (!buf.length) throw new Error('图片数据为空')
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('图片超过体积上限')
  if (!isKnownImage(buf)) throw new Error('上游返回的不是可识别的图片')
  return buf
}

function sizeForAspect (aspectRatio, fallback) {
  if (aspectRatio === 'landscape') return '1536x1024'
  if (aspectRatio === 'portrait') return '1024x1536'
  if (aspectRatio === 'square') return '1024x1024'
  return fallback || '1024x1024'
}

function extensionForFormat (format) {
  const f = String(format || 'png').toLowerCase()
  if (f === 'jpeg' || f === 'jpg') return 'jpg'
  if (f === 'webp') return 'webp'
  return 'png'
}

/**
 * 调用 Responses API 的 image_generation 工具生成图片，落盘后返回文件绝对路径。
 * @param {string} prompt 画面描述
 * @param {{baseUrl:string,apiKey:string,model?:string,size?:string,quality?:string,format?:string,timeout?:number}} cfg
 * @param {{aspectRatio?:string,fetchImpl?:Function,outDir?:string}} opts
 */
export async function generateImage (prompt, cfg, opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    outDir = path.join(process.cwd(), 'data', 'chatgpt', 'imagegen'),
    aspectRatio
  } = opts

  if (!cfg?.apiKey) throw new Error('未配置生图 API Key')

  const timeout = Number(cfg.timeout) || 300000
  const format = cfg.format || 'png'
  const payload = {
    model: cfg.model || 'gpt-image-2',
    input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
    tools: [{
      type: 'image_generation',
      action: 'generate',
      size: sizeForAspect(aspectRatio, cfg.size),
      quality: cfg.quality || 'high',
      output_format: format
    }],
    tool_choice: { type: 'image_generation' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let data
  try {
    const resp = await fetchImpl(responsesEndpoint(cfg.baseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    })
    const text = await resp.text()
    if (!resp.ok) {
      let message = text
      try { message = JSON.parse(text).error?.message || message } catch { }
      throw new Error(`上游失败 HTTP ${resp.status}：${String(message).slice(0, 200)}`)
    }
    data = JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }

  const result = (data.output || [])
    .filter(item => item.type === 'image_generation_call' && item.result)
    .map(item => item.result)[0]
  if (!result) {
    throw new Error(data.error?.message || '响应中没有 image_generation_call.result')
  }

  const buf = await resolveImageBuffer(result, { fetchImpl, timeout })
  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, `aigen-${Date.now()}.${extensionForFormat(format)}`)
  fs.writeFileSync(file, buf)
  return file
}
