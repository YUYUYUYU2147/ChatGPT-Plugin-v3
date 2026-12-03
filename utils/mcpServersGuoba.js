import { normalizeKeyValueMap } from './guobaKeyValue.js'

const MCP_SERVER_TYPES = new Set(['stdio', 'http', 'sse'])
/** 只对 http/sse 有意义：条目缺 type 但填了 url 时的推断值 */
const MCP_URL_SERVER_TYPES = new Set(['http', 'sse'])
/** 既有兜底：缺 type 的历史配置在面板上显示、以及保存无 type 行时仍按 sse（不改存量行为） */
const MCP_DEFAULT_URL_TYPE = 'sse'
/** 粘贴导入的推断值：MCP 生态约定 url 不带 type 即 Streamable HTTP，SSE 需显式声明 */
const MCP_IMPORT_URL_TYPE = 'http'
/** 服务器条目自身的字段名，用来识别「粘了一个不带名字的单服务器对象」，也用作未知键判据 */
const MCP_SERVER_FIELD_KEYS = new Set(['name', 'type', 'url', 'command', 'args', 'env', 'headers', 'enabled', 'include', 'exclude'])

export function parseMcpServersConfig(value, throwOnError = false) {
  if (!value) {
    return {}
  }

  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (Object.prototype.hasOwnProperty.call(parsed, 'mcpServers')) {
        if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
          return parsed.mcpServers
        }
        if (throwOnError) {
          throw new Error('mcpServers JSON must contain an object field named mcpServers')
        }
        return {}
      }
      return parsed
    }
  } catch (err) {
    if (throwOnError) {
      throw new Error(`mcpServers JSON parse failed: ${err.message}`)
    }
    globalThis.logger?.warn?.(`[Chatgpt][mcp] mcpServers JSON parse failed: ${err.message}`)
  }

  if (throwOnError) {
    throw new Error('mcpServers JSON must be an object')
  }
  return {}
}

/** 字段是否有内容：字符串去空白、数组看长度、对象看键数；用来判断「填了但对当前类型无效」的字段 */
function hasValue(value) {
  if (value == null) {
    return false
  }
  if (Array.isArray(value)) {
    return value.length > 0
  }
  if (typeof value === 'object') {
    return Object.keys(value).length > 0
  }
  return `${value}`.trim() !== ''
}

/**
 * 配置对象转面板表格行；同时接受 JSON 字符串与已解析对象
 *
 * options.urlType 只在「条目没有合法 type、但填了 url」时参与推断。缺省沿用既有兜底 sse：
 * 存量配置里缺 type 的条目原本就显示成 sse，改了会让重新保存时被改写成 http。粘贴导入传 http，
 * 因为外部片段里 url 不带 type 的约定就是 Streamable HTTP。
 */
export function formatMcpServersForGuoba(value, options = {}) {
  const servers = parseMcpServersConfig(value)
  const urlType = MCP_URL_SERVER_TYPES.has(options?.urlType) ? options.urlType : MCP_DEFAULT_URL_TYPE
  return Object.entries(servers).map(([name, serverConfig]) => {
    const config = serverConfig && typeof serverConfig === 'object' ? serverConfig : {}
    const configType = typeof config.type === 'string' ? config.type.toLowerCase() : ''
    const type = MCP_SERVER_TYPES.has(configType) ? configType : (config.url ? urlType : 'stdio')
    const env = config.env && typeof config.env === 'object' && !Array.isArray(config.env)
      ? Object.entries(config.env).map(([key, envValue]) => `${key}=${envValue ?? ''}`).join('\n')
      : ''
    const headers = config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers)
      ? Object.entries(config.headers).map(([key, headerValue]) => `${key}=${headerValue ?? ''}`).join('\n')
      : ''
    const include = Array.isArray(config.include) ? config.include.map(item => `${item}`).join('\n') : ''
    const exclude = Array.isArray(config.exclude) ? config.exclude.map(item => `${item}`).join('\n') : ''

    return {
      enabled: config.enabled !== false,
      type,
      name,
      command: config.command || '',
      url: config.url || '',
      args: Array.isArray(config.args) ? config.args.map(arg => `${arg}`).join('\n') : '',
      env,
      headers,
      include,
      exclude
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

function parseMcpEnv(value, rowNumber) {
  if (!value) {
    return {}
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => `${key}`.trim()))
  }

  const env = {}
  for (const line of splitLines(value)) {
    const separatorIndex = line.indexOf('=')
    if (separatorIndex <= 0) {
      throw new Error(`MCP row ${rowNumber}: env must use KEY=value format`)
    }

    const key = line.slice(0, separatorIndex).trim()
    if (!key) {
      throw new Error(`MCP row ${rowNumber}: env key cannot be empty`)
    }
    env[key] = line.slice(separatorIndex + 1)
  }

  return env
}

/** 面板多行文本解析为 headers 键值对；与 env 同款 KEY=value 规则（http/sse 鉴权用） */
function parseMcpHeaders(value, rowNumber) {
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
      throw new Error(`MCP row ${rowNumber}: headers must use KEY=value format`)
    }

    const key = line.slice(0, separatorIndex).trim()
    if (!key) {
      throw new Error(`MCP row ${rowNumber}: headers key cannot be empty`)
    }
    headers[key] = line.slice(separatorIndex + 1)
  }

  return headers
}

function isEmptyMcpServerRow(row) {
  if (!row || typeof row !== 'object') {
    return true
  }
  return ['name', 'command', 'url', 'args', 'env', 'headers', 'include', 'exclude'].every(key => !`${row[key] ?? ''}`.trim())
}

export function stringifyMcpServersFromGuoba(rows) {
  if (typeof rows === 'string') {
    return JSON.stringify({ mcpServers: parseMcpServersConfig(rows, true) }, null, 2)
  }
  if (rows == null) {
    rows = []
  }
  if (!Array.isArray(rows)) {
    throw new Error('mcpServers must be a table array')
  }

  const names = new Set()
  const mcpServers = {}

  rows.forEach((row, index) => {
    const rowNumber = index + 1
    if (isEmptyMcpServerRow(row)) {
      return
    }

    const name = `${row.name || ''}`.trim()
    if (!name) {
      throw new Error(`MCP row ${rowNumber}: name is required`)
    }
    if (names.has(name)) {
      throw new Error(`MCP row ${rowNumber}: duplicate name "${name}"`)
    }
    names.add(name)

    const type = `${row.type || ''}`.trim().toLowerCase() || (`${row.url || ''}`.trim() ? MCP_DEFAULT_URL_TYPE : 'stdio')
    if (!MCP_SERVER_TYPES.has(type)) {
      throw new Error(`MCP row ${rowNumber}: type must be stdio, http or sse`)
    }

    const serverConfig = {
      enabled: row.enabled !== false && row.enabled !== 'false',
      type
    }

    if (type === 'stdio') {
      const command = `${row.command || ''}`.trim()
      if (!command) {
        throw new Error(`MCP row ${rowNumber}: command is required for stdio`)
      }
      serverConfig.command = command

      const args = splitLines(row.args)
      if (args.length) {
        serverConfig.args = args
      }

      const env = parseMcpEnv(row.env, rowNumber)
      if (Object.keys(env).length) {
        serverConfig.env = env
      }
    } else {
      const url = `${row.url || ''}`.trim()
      if (!url) {
        throw new Error(`MCP row ${rowNumber}: url is required for ${type}`)
      }
      serverConfig.url = url

      const headers = parseMcpHeaders(row.headers, rowNumber)
      if (Object.keys(headers).length) {
        serverConfig.headers = headers
      }
    }

    // 工具面裁剪（工具名数组，所有类型通用）：include 白名单、exclude 黑名单，
    // 并存时先 include 后 exclude（utils/mcpToolFilter.js）；留空即不写该键 = 不限制
    const include = splitLines(row.include)
    if (include.length) {
      serverConfig.include = include
    }

    const exclude = splitLines(row.exclude)
    if (exclude.length) {
      serverConfig.exclude = exclude
    }

    mcpServers[name] = serverConfig
  })

  return JSON.stringify({ mcpServers }, null, 2)
}

/**
 * 把一段已解析的 mcpServers 映射作为新行追加到面板行数组
 *
 * 叫「追加」而不是「合并」：重名一律抛错，绝不覆盖。粘贴的语义是「加一条」而不是「改一条」，
 * 静默覆盖会把手调过的 include/exclude 一起冲掉，而用户看不到表格里的旧值，只会事后才发现。
 * 整次导入要么全成要么全不成（先整体校验再生成行），调用方据此让整次保存失败、保留输入框供改名重试。
 *
 * 解析与体积上限由 entryImport 统一把守，本函数只吃已解析的映射。
 *
 * @param {object[]} existingRows 面板现有行
 * @param {object} servers 名字 → 条目配置 的映射
 * @returns {{ rows: object[], imported: string[], ignoredKeys: string[] }} rows 为追加后的面板行，现有行在前
 */
export function appendMcpServersImport(existingRows, servers) {
  const rows = Array.isArray(existingRows) ? existingRows : []
  const rawNames = Object.keys(servers || {})
  if (!rawNames.length) {
    throw new Error('未解析到任何 MCP 服务器条目')
  }
  // 常见误用：把单个服务器对象整个粘进来，没有「名字」这一层键
  if (rawNames.every(name => MCP_SERVER_FIELD_KEYS.has(name))) {
    throw new Error('这看起来是单个服务器对象，缺少名字作为键；请写成 { "mcpServers": { "<名字>": { ... } } } 的形式；若这是上下文注入条目，请改成数组形式：[ { "url": "..." } ]')
  }

  const existingNames = new Set(rows.map(row => `${row?.name ?? ''}`.trim()).filter(Boolean))
  const importedServers = {}
  const importedNames = []
  const ignoredKeys = new Set()
  // 先整体校验再生成行：任一条目不合法就不产生半截导入
  for (const rawName of rawNames) {
    const name = `${rawName}`.trim()
    const config = servers[rawName]
    if (!name) {
      throw new Error('条目名不能为空')
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`条目 "${name}" 必须是对象；正确结构：{ "mcpServers": { "${name}": { "url": "..." } } }`)
    }
    if (existingNames.has(name) || importedNames.includes(name)) {
      throw new Error(`条目 "${name}" 已存在，已取消导入；请改名后重试，或先删除面板中的同名条目`)
    }

    const declaredType = `${config.type ?? ''}`.trim().toLowerCase()
    if (declaredType && !MCP_SERVER_TYPES.has(declaredType)) {
      throw new Error(`条目 "${name}" 的 type 只支持 stdio、http、sse，当前是 "${declaredType}"`)
    }
    // 推断规则与 formatMcpServersForGuoba 保持一致，否则会按错误的类型校验必填字段
    const type = declaredType || (hasValue(config.url) ? MCP_IMPORT_URL_TYPE : 'stdio')
    // 必填与类型不匹配的字段都在这里挡住：放进面板后会一路显示到保存，再被序列化丢掉或报「行号」错
    if (type === 'stdio') {
      if (!hasValue(config.command)) {
        throw new Error(`条目 "${name}" 是 stdio 类型，缺少 command`)
      }
      if (hasValue(config.headers) || hasValue(config.url)) {
        throw new Error(`条目 "${name}" 是 stdio 类型，url 与 headers 只对 http/sse 生效，保存时会被丢弃`)
      }
    } else {
      if (!hasValue(config.url)) {
        throw new Error(`条目 "${name}" 是 ${type} 类型，缺少 url`)
      }
      if (hasValue(config.args) || hasValue(config.env)) {
        throw new Error(`条目 "${name}" 是 ${type} 类型，args 与 env 只对 stdio 生效，保存时会被丢弃`)
      }
    }

    // 插件不认识的键会在下面格式化时被丢掉；记下来给保存提示，别让凭据类字段静默消失
    for (const key of Object.keys(config)) {
      if (!MCP_SERVER_FIELD_KEYS.has(key)) {
        ignoredKeys.add(key)
      }
    }

    // env/headers 在面板里是每行 KEY=value 的文本，保存时会按第一个 = 二次解析：
    // 空键、键含 =、键值含换行都会在那一层被拆坏或报出对不上号的错，这里先做卫生检查
    const normalized = { ...config }
    const where = `条目 "${name}"`
    if (type === 'stdio' && config.env && typeof config.env === 'object') {
      normalized.env = normalizeKeyValueMap(config.env, { field: 'env', where })
    }
    if (type !== 'stdio' && config.headers && typeof config.headers === 'object') {
      normalized.headers = normalizeKeyValueMap(config.headers, { field: 'headers', where })
    }

    // 用 trim 后的名字重建：粘贴里带空格的键不该绕开重名检查，也不该原样进配置
    importedServers[name] = normalized
    importedNames.push(name)
  }

  const importedRows = formatMcpServersForGuoba({ mcpServers: importedServers }, { urlType: MCP_IMPORT_URL_TYPE })
  return { rows: [...rows, ...importedRows], imported: importedNames, ignoredKeys: [...ignoredKeys].sort() }
}
