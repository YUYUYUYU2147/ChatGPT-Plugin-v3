/**
 * 上下文注入条目列表（hookServers）的解析与锅巴 GSubForm 序列化
 *
 * 存储形态与 mcpServers 同款：JSON 字符串，兼容裸数组与
 * { "hookServers": [...] } 包装形态。条目六个字段：enabled /
 * url（或 server 引用）/ headers / timeout / maxChars / when。
 *
 * 三个入口：
 * - parseHookServersConfig：运行期每轮解析（见 docs/adr/0016-context-injection-hooks.md）。
 *   失败整段放弃，error 一行后降级为空列表，不影响对话。
 * - stringifyHookServersFromGuoba：面板保存路径。校验失败抛错，由 setConfigData 的
 *   Result.error 拦截，不落半截配置。
 * - appendHookServersImport：粘贴导入路径。先整批校验再生成行，冲突一律抛错不覆盖；
 *   由 utils/entryImport.js 分发调用（见 .scratch/entries-import/spec.md）。
 */

import { normalizeKeyValueMap } from './guobaKeyValue.js'

const HOOK_WHEN_VALUES = new Set(['turn', 'session'])
/** 条目自身的字段名：既用于粘贴导入的未知键判据，也是文档里承诺的全部字段 */
const HOOK_ENTRY_FIELD_KEYS = new Set(['enabled', 'url', 'server', 'headers', 'timeout', 'maxChars', 'when'])

/**
 * 解析 hookServers 配置为条目数组
 *
 * @param {string|object} value JSON 字符串或已解析的值（兼容裸数组与包装形态）
 * @param {boolean} [throwOnError] 校验失败时抛错（供面板保存路径拦截）；默认 error 降级为空
 * @returns {Array} 条目数组；无配置或解析失败时为 []
 */
export function parseHookServersConfig(value, throwOnError = false) {
  if (!value) {
    return []
  }

  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    if (Array.isArray(parsed)) {
      return parsed
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.hookServers)) {
      return parsed.hookServers
    }
  } catch (err) {
    if (throwOnError) {
      throw new Error(`hookServers JSON parse failed: ${err.message}`)
    }
    globalThis.logger?.error?.(`[ContextInjection] 解析 hookServers 配置 JSON 失败: ${err.message}，本轮放弃全部注入条目`)
    return []
  }

  if (throwOnError) {
    throw new Error('hookServers JSON must be an array or an object with a hookServers array')
  }
  globalThis.logger?.error?.('[ContextInjection] hookServers 配置必须是数组或 {hookServers: [...]}，本轮放弃全部注入条目')
  return []
}

/** 把存储的 headers 键值对展开成面板多行文本（每行 KEY=value，value 可含 =） */
function formatHeadersForGuoba(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return ''
  }
  return Object.entries(headers)
    .map(([key, value]) => `${key}=${value ?? ''}`)
    .join('\n')
}

/**
 * 把 hookServers 配置转换为锅巴 GSubForm 行数组（getConfigData 用）
 *
 * @param {string|object} value 存储的 hookServers 配置
 * @returns {Array} 面板行数组
 */
export function formatHookServersForGuoba(value) {
  return parseHookServersConfig(value).map(entry => {
    const config = entry && typeof entry === 'object' ? entry : {}
    return {
      enabled: config.enabled !== false,
      url: config.url || '',
      server: config.server || '',
      headers: formatHeadersForGuoba(config.headers),
      timeout: config.timeout ?? '',
      maxChars: config.maxChars ?? '',
      when: HOOK_WHEN_VALUES.has(config.when) ? config.when : 'turn'
    }
  })
}

function splitLines(value) {
  if (Array.isArray(value)) {
    return value.map(item => `${item}`.trim()).filter(Boolean)
  }
  if (value == null) {
    return []
  }
  return `${value}`.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
}

/** 面板多行文本解析为 headers 键值对；与 mcpServers 的 env 同款 KEY=value 规则 */
function parseHeadersFromGuoba(value, rowNumber) {
  if (!value) {
    return {}
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => `${key}`.trim()))
  }

  const headers = {}
  for (const line of splitLines(value)) {
    const separatorIndex = line.indexOf('=')
    if (separatorIndex <= 0) {
      throw new Error(`注入条目第 ${rowNumber} 行：headers 必须是 KEY=value 格式（每行一个，value 可包含 =）`)
    }
    const key = line.slice(0, separatorIndex).trim()
    if (!key) {
      throw new Error(`注入条目第 ${rowNumber} 行：headers 的键不能为空`)
    }
    headers[key] = line.slice(separatorIndex + 1)
  }

  return headers
}

/** 正数校验：空值返回 undefined（不写键，走运行期默认）；0 与负数无业务语义，报错 */
function parsePositiveNumber(value, field, label) {
  if (value == null || `${value}`.trim() === '') {
    return undefined
  }
  // 只认数字与数字字符串：Number(true) === 1、Number([5]) === 5，会静默变成 1ms / 1 字符
  const n = typeof value === 'number' ? value : (typeof value === 'string' ? Number(value) : NaN)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${label}：${field} 必须是正数`)
  }
  return n
}

function isEmptyHookRow(row) {
  if (!row || typeof row !== 'object') {
    return true
  }
  // 只看目标字段：全新默认行（未填任何内容）静默丢弃，与 mcpServers 面板行为一致
  return ['url', 'server', 'headers'].every(key => !`${row[key] ?? ''}`.trim())
}

/**
 * 把锅巴 GSubForm 行数组序列化回存储 JSON（setConfigData 用）
 *
 * @param {Array|string} rows 面板行数组；字符串视为用户直接粘贴的 JSON，校验后按包装形态保存
 * @returns {string} { "hookServers": [...] } 形态的 JSON 字符串
 */
export function stringifyHookServersFromGuoba(rows) {
  if (typeof rows === 'string') {
    return JSON.stringify({ hookServers: parseHookServersConfig(rows, true) }, null, 2)
  }
  if (rows == null) {
    rows = []
  }
  if (!Array.isArray(rows)) {
    throw new Error('hookServers must be a table array')
  }

  const entries = []
  rows.forEach((row, index) => {
    const rowNumber = index + 1
    if (isEmptyHookRow(row)) {
      return
    }

    const url = `${row.url || ''}`.trim()
    const server = `${row.server || ''}`.trim()
    if (!url && !server) {
      throw new Error(`注入条目第 ${rowNumber} 行：url 与 server 至少填一项`)
    }

    const entry = { enabled: row.enabled !== false && row.enabled !== 'false' }
    if (url) {
      entry.url = url
    }
    if (server) {
      entry.server = server
    }

    const headers = parseHeadersFromGuoba(row.headers, rowNumber)
    if (Object.keys(headers).length) {
      entry.headers = headers
    }

    const timeout = parsePositiveNumber(row.timeout, 'timeout', `注入条目第 ${rowNumber} 行`)
    if (timeout !== undefined) {
      entry.timeout = timeout
    }
    const maxChars = parsePositiveNumber(row.maxChars, 'maxChars', `注入条目第 ${rowNumber} 行`)
    if (maxChars !== undefined) {
      entry.maxChars = maxChars
    }

    const when = `${row.when || ''}`.trim() || 'turn'
    if (!HOOK_WHEN_VALUES.has(when)) {
      throw new Error(`注入条目第 ${rowNumber} 行：when 只能是 turn 或 session`)
    }
    entry.when = when

    entries.push(entry)
  })

  return JSON.stringify({ hookServers: entries }, null, 2)
}

/**
 * 条目的「身份」：注入条目没有名字，同址（或同一个 server 引用）就是同一条
 *
 * 两者都填时两个身份都参与判重——只按 url 比，会让「同一个 server 引用但 url 不同」的条目
 * 混进来，同一段内容照样被注入两遍。
 */
function hookEntryIdentities(entry) {
  const identities = []
  const url = `${entry?.url ?? ''}`.trim()
  if (url) {
    identities.push({ key: `url:${url}`, label: `地址 ${url}` })
  }
  const server = `${entry?.server ?? ''}`.trim()
  if (server) {
    identities.push({ key: `server:${server}`, label: `引用服务器 "${server}"` })
  }
  return identities
}

/**
 * 把粘贴来的一段注入条目作为新行追加到面板行数组
 *
 * 与 MCP 侧同一条规矩：冲突一律抛错、绝不覆盖，整批要么全成要么全不成。差别是注入条目没有
 * 名字，身份只能落在 url 或 server 引用上——同址重复不会报错，只会让同一段内容被注入两遍、
 * 白烧 token，所以这里主动拦住。
 *
 * @param {object[]} existingRows 面板现有行
 * @param {object[]} entries 粘贴里的条目数组
 * @param {{ mcpServerNames?: Set<string>|string[] }} [options] 可用于 server 引用的服务器名
 *   （现有 MCP 行 ∪ 同批导入的服务器）
 * @returns {{ rows: object[], importedCount: number, ignoredKeys: string[] }}
 */
export function appendHookServersImport(existingRows, entries, options = {}) {
  const rows = Array.isArray(existingRows) ? existingRows : []
  const list = Array.isArray(entries) ? entries : []
  if (!list.length) {
    throw new Error('未解析到任何上下文注入条目')
  }
  const mcpServerNames = options?.mcpServerNames instanceof Set
    ? options.mcpServerNames
    : new Set(Array.isArray(options?.mcpServerNames) ? options.mcpServerNames : [])

  // 已有条目先占位，粘贴内部的前序条目随后陆续占位：两处都能拦住重复
  const seen = new Map()
  for (const row of rows) {
    for (const identity of hookEntryIdentities(row)) {
      seen.set(identity.key, 'existing')
    }
  }
  const duplicateSource = source => (source === 'existing' ? '与面板中已有条目' : '与本次粘贴中的另一条')

  const accepted = []
  const ignoredKeys = new Set()
  list.forEach((entry, index) => {
    const rowNumber = index + 1
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`第 ${rowNumber} 条注入条目必须是对象：{ "url": "..." }`)
    }

    const url = `${entry.url ?? ''}`.trim()
    const server = `${entry.server ?? ''}`.trim()
    if (!url && !server) {
      throw new Error(`第 ${rowNumber} 条注入条目缺少 url 或 server 引用`)
    }
    // 引用写错名字时运行期只会 warn 一行然后永远跳过，导入期点名才查得出来
    if (server && !mcpServerNames.has(server)) {
      throw new Error(`第 ${rowNumber} 条注入条目的 server 引用 "${server}" 不在 mcpServers 中；请先添加该服务器，或在同一次粘贴里一起导入`)
    }

    const when = `${entry.when ?? ''}`.trim() || 'turn'
    if (!HOOK_WHEN_VALUES.has(when)) {
      throw new Error(`第 ${rowNumber} 条注入条目的 when 只能是 turn 或 session`)
    }
    // 0 与负数无业务语义（0ms 必超时、0 字符截成空），运行期会静默回默认值，导入期直接拒绝
    const label = `第 ${rowNumber} 条注入条目`
    const timeout = parsePositiveNumber(entry.timeout, 'timeout', label)
    const maxChars = parsePositiveNumber(entry.maxChars, 'maxChars', label)

    if (entry.headers != null && (typeof entry.headers !== 'object' || Array.isArray(entry.headers))) {
      throw new Error(`第 ${rowNumber} 条注入条目的 headers 必须是键值对象：{ "Authorization": "Bearer ..." }`)
    }

    const identities = hookEntryIdentities(entry)
    const hit = identities.find(identity => seen.has(identity.key))
    if (hit) {
      throw new Error(`注入条目${duplicateSource(seen.get(hit.key))}重复（${hit.label}），已取消导入；如需两条请先改地址或删除旧条目`)
    }
    for (const identity of identities) {
      seen.set(identity.key, 'batch')
    }

    for (const key of Object.keys(entry)) {
      if (!HOOK_ENTRY_FIELD_KEYS.has(key)) {
        ignoredKeys.add(key)
      }
    }

    // 落表前做归一：去掉首尾空白、补上缺省的 when；空键的 headers 在这里就丢掉，
    // 留到保存链路才报错的话，用户对不上是粘贴内容里的哪一条
    const normalized = { ...entry, when }
    if (url) {
      normalized.url = url
    } else {
      delete normalized.url
    }
    if (server) {
      normalized.server = server
    } else {
      delete normalized.server
    }
    if (entry.headers) {
      normalized.headers = normalizeKeyValueMap(entry.headers, { field: 'headers', where: label })
    }
    if (timeout !== undefined) {
      normalized.timeout = timeout
    }
    if (maxChars !== undefined) {
      normalized.maxChars = maxChars
    }
    accepted.push(normalized)
  })

  const importedRows = formatHookServersForGuoba(accepted)
  return { rows: [...rows, ...importedRows], importedCount: accepted.length, ignoredKeys: [...ignoredKeys].sort() }
}
