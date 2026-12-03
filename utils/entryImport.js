/**
 * 粘贴导入的分发层：一段 JSON 可以同时带来 MCP 服务器与上下文注入条目
 *
 * 形状判定收在这里，锅巴侧只调一次：
 * - 顶层含 mcpServers / hookServers 就按段导入，两者都在则一起导（注入条目的
 *   server 引用可以指向同批导入的服务器）；
 * - 裸对象仍按 MCP 服务器映射（上一版粘贴导入的行为，不能破），裸数组按注入条目；
 * - 任一段校验失败即整段失败，不产生半截导入——调用方据此让整次保存不落地。
 *
 * 纯函数：不 import 宿主、不读 Config、不写盘。解析与体积上限也只在这里守，
 * 两个 append 函数吃的是已解析的值。设计记录见 .scratch/entries-import/spec.md。
 */

import { appendMcpServersImport } from './mcpServersGuoba.js'
import { appendHookServersImport } from './hookServersGuoba.js'

/** 粘贴导入的容量上限：config.json 每次启动都要读，避免误粘大段内容写盘 */
const ENTRY_IMPORT_MAX_CHARS = 64 * 1024
/** 顶层只认这两段，其余键（如把整段 config.json 粘进来时的 enableMcp）一律记入忽略清单 */
const ENTRY_IMPORT_SECTIONS = new Set(['mcpServers', 'hookServers'])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 解析一段粘贴内容并按段追加到对应面板行数组
 *
 * @param {{ mcpServers?: object[], hookServers?: object[] }} existingRows 面板现有行
 * @param {string} text 粘贴的 JSON 文本
 * @returns {{
 *   mcpServers?: object[], hookServers?: object[],
 *   importedMcpServers: string[], importedHookCount: number, ignoredKeys: string[]
 * }} 只包含粘贴里确实出现的段；空白输入返回 {}
 */
export function importEntries(existingRows, text) {
  const rows = {
    mcpServers: Array.isArray(existingRows?.mcpServers) ? existingRows.mcpServers : [],
    hookServers: Array.isArray(existingRows?.hookServers) ? existingRows.hookServers : []
  }
  const raw = `${text ?? ''}`.trim()
  if (!raw) {
    return {}
  }
  if (raw.length > ENTRY_IMPORT_MAX_CHARS) {
    throw new Error(`导入内容过大（${raw.length} 字符，上限 ${ENTRY_IMPORT_MAX_CHARS}）`)
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`不是合法的 JSON：${err.message}`)
  }

  let sections
  let extraIgnoredKeys = []
  if (Array.isArray(parsed)) {
    sections = { hookServers: parsed }
  } else if (isPlainObject(parsed)) {
    const hasMcp = Object.prototype.hasOwnProperty.call(parsed, 'mcpServers')
    const hasHook = Object.prototype.hasOwnProperty.call(parsed, 'hookServers')
    if (hasHook && !Array.isArray(parsed.hookServers)) {
      throw new Error('hookServers 必须是数组：[ { "url": "https://..." } ]')
    }
    if (hasMcp && !isPlainObject(parsed.mcpServers)) {
      throw new Error('mcpServers 必须是对象：{ "名字": { "url": "https://..." } }')
    }
    if (hasMcp || hasHook) {
      sections = {
        ...(hasMcp ? { mcpServers: parsed.mcpServers } : {}),
        ...(hasHook ? { hookServers: parsed.hookServers } : {})
      }
      // 顶层多余键不能静默消失：整段 config.json 粘进来时，那些键会被当成「已导入」的一部分
      extraIgnoredKeys = Object.keys(parsed).filter(key => !ENTRY_IMPORT_SECTIONS.has(key))
    } else {
      // 裸映射：兼容上一版行为，整个对象当成 mcpServers（键是服务器名，不算未知键）
      sections = { mcpServers: parsed }
    }
  } else {
    throw new Error('粘贴内容必须是 JSON 对象或数组')
  }

  const result = { importedMcpServers: [], importedHookCount: 0, ignoredKeys: [] }
  const ignoredKeys = new Set(extraIgnoredKeys)

  if (sections.mcpServers && Object.keys(sections.mcpServers).length) {
    const appended = appendMcpServersImport(rows.mcpServers, sections.mcpServers)
    result.mcpServers = appended.rows
    result.importedMcpServers = appended.imported
    for (const key of appended.ignoredKeys) {
      ignoredKeys.add(key)
    }
  }

  if (sections.hookServers && sections.hookServers.length) {
    // 引用集合 = 现有服务器名 ∪ 同批导入的服务器名，否则「粘贴里带 server + 引用它」永远失败
    const mcpServerNames = new Set(rows.mcpServers.map(row => `${row?.name ?? ''}`.trim()).filter(Boolean))
    for (const name of result.importedMcpServers) {
      mcpServerNames.add(name)
    }
    const appended = appendHookServersImport(rows.hookServers, sections.hookServers, { mcpServerNames })
    result.hookServers = appended.rows
    result.importedHookCount = appended.importedCount
    for (const key of appended.ignoredKeys) {
      ignoredKeys.add(key)
    }
  }

  if (!result.importedMcpServers.length && !result.importedHookCount) {
    throw new Error('未解析到任何 MCP 服务器或上下文注入条目')
  }

  result.ignoredKeys = [...ignoredKeys].sort()
  return result
}
