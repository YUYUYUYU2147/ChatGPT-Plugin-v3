/**
 * 锅巴「粘贴导入」的保存链路（走真实 setConfigData / getConfigData）
 *
 * 覆盖只有接上真实锅巴代码才看得出来的事：
 *  1. 粘贴的 MCP 服务器真的进了 config.json 的 mcpServers，面板重新读出来的行也对得上
 *  2. 粘贴的上下文注入条目真的进了 hookServers，注入时机等字段原样落库
 *  3. 导入框自身不落盘（config.json 里没有 entriesImport 键），且 getConfigData 回空串——
 *     这是前端「保存成功后自动清空」的唯一依赖
 *  4. 只贴注入条目、同时把服务器表格删空时，旧服务器不得被按旧配置复活
 *  5. 混合粘贴一次落两段；重名 / 同址 / 非法 JSON 走 Result.error 且配置文件一个字节都不变
 *
 * 与 test/configBaseUrl.test.js 同一套桩：子进程 + cwd 指向临时目录 + mock 掉无关的语音依赖，
 * 配置加载、锅巴读写、写盘都是生产代码。
 *
 * 运行：npm run test:config（或 node --test test/entryImportSave.test.mjs）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const moduleUrl = relativePath => new URL(relativePath, import.meta.url).href

function runGuoba(t, userConfig, action) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-entry-import-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const configDir = path.join(cwd, 'plugins', 'chatgpt-plugin', 'config')
  fs.mkdirSync(configDir, { recursive: true })
  const configFile = path.join(configDir, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify(userConfig))

  const script = `
    import { mock } from 'node:test'
    globalThis.logger = { info() {}, warn() {}, error: (...args) => console.error(...args) }
    globalThis.redis = { get: async () => null }
    // 仅隔离无关的语音依赖，配置与锅巴读写均执行生产代码
    mock.module(${JSON.stringify(moduleUrl('../utils/tts.js'))}, {
      namedExports: { speakers: [], vits_emotion_map: [] }
    })
    mock.module(${JSON.stringify(moduleUrl('../utils/tts/microsoft-azure.js'))}, {
      namedExports: { supportConfigurations: [] }
    })
    const { supportGuoba } = await import(${JSON.stringify(moduleUrl('../guoba.support.js'))})
    const guoba = supportGuoba().configInfo
    // 与锅巴前端同款用法：Result 返回对象，不抛异常
    const Result = {
      ok: (result, message) => ({ ok: true, message }),
      error: message => ({ ok: false, message })
    }
    const returned = await (async () => {
      ${action}
    })()
    process.stdout.write(JSON.stringify({ returned, displayed: await guoba.getConfigData() }))
    process.exit(0)
  `

  const stdout = execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
    cwd, encoding: 'utf8', timeout: 20000
  })
  return {
    ...JSON.parse(stdout),
    written: JSON.parse(fs.readFileSync(configFile, 'utf8'))
  }
}

const BOX_JSON = JSON.stringify({ mcpServers: { box: { url: 'https://mcp.box.simular.ai/mcp' } } })
const EXISTING_BOX = JSON.stringify({ mcpServers: { box: { type: 'http', url: 'https://old.test/mcp' } } })
const HOOK_JSON = JSON.stringify({
  hookServers: [{ url: 'https://brain.test/breath-hook', when: 'session', timeout: 1500, headers: { Authorization: 'Bearer ${BRAIN_TOKEN}' } }]
})
const EXISTING_HOOK = JSON.stringify({ hookServers: [{ url: 'https://brain.test/breath-hook', when: 'turn' }] })

test('粘贴导入 MCP 服务器后写进 config.json，面板读得回来，导入框回空串且不落盘', t => {
  const { returned, displayed, written } = runGuoba(t, { enableMcp: false }, `
    return await guoba.setConfigData({ mcpServers: [], entriesImport: ${JSON.stringify(BOX_JSON)} }, { Result })
  `)

  assert.equal(returned.ok, true)
  assert.match(returned.message, /已导入 MCP 服务器：box/)

  // 写盘：条目在，且缺 type 有 url 时按 http 推断
  assert.deepEqual(JSON.parse(written.mcpServers).mcpServers.box, {
    enabled: true,
    type: 'http',
    url: 'https://mcp.box.simular.ai/mcp'
  })
  // 导入框是瞬时字段，不进配置文件
  assert.equal(Object.hasOwn(written, 'entriesImport'), false)
  // 不自动打开「通用 MCP 协议」：saveDiff 只写差异，未改动时这个键不会出现在文件里
  assert.equal(written.enableMcp ?? false, false)

  // 面板：行可见、导入框为空（前端保存成功后靠这个回填来清空输入框）
  assert.equal(displayed.entriesImport, '')
  assert.equal(displayed.mcpServers.length, 1)
  assert.equal(displayed.mcpServers[0].name, 'box')
  assert.equal(displayed.mcpServers[0].type, 'http')
})

test('粘贴导入注入条目后写进 hookServers，字段落库原样，且不动 MCP 表', t => {
  const { returned, displayed, written } = runGuoba(t, { enableHooks: false }, `
    return await guoba.setConfigData({ hookServers: [], entriesImport: ${JSON.stringify(HOOK_JSON)} }, { Result })
  `)

  assert.equal(returned.ok, true)
  assert.match(returned.message, /注入条目 1 条/)

  assert.deepEqual(JSON.parse(written.hookServers).hookServers, [{
    enabled: true,
    url: 'https://brain.test/breath-hook',
    headers: { Authorization: 'Bearer ${BRAIN_TOKEN}' },
    timeout: 1500,
    when: 'session'
  }])
  assert.equal(Object.hasOwn(written, 'entriesImport'), false)
  assert.equal(written.enableHooks ?? false, false)

  assert.equal(displayed.entriesImport, '')
  assert.equal(displayed.hookServers.length, 1)
  assert.equal(displayed.hookServers[0].url, 'https://brain.test/breath-hook')
  assert.equal(displayed.hookServers[0].when, 'session')
})

test('只贴注入条目时，已删空的服务器表格不得按旧配置复活', t => {
  const { returned, displayed, written } = runGuoba(t, { mcpServers: EXISTING_BOX }, `
    return await guoba.setConfigData({ mcpServers: [], entriesImport: ${JSON.stringify(HOOK_JSON)} }, { Result })
  `)

  assert.equal(returned.ok, true)
  // 表单里删光服务器行就是「都不要了」：写盘后不得把 box 变回来
  assert.deepEqual(JSON.parse(written.mcpServers).mcpServers, {})
  assert.equal(displayed.mcpServers.length, 0)
  assert.equal(displayed.hookServers.length, 1)
})

test('混合粘贴：服务器与注入条目一次落库', t => {
  const mixed = JSON.stringify({
    mcpServers: { brain: { url: 'https://brain.test/mcp' } },
    hookServers: [{ server: 'brain', when: 'turn' }]
  })
  const { returned, written } = runGuoba(t, {}, `
    return await guoba.setConfigData({ mcpServers: [], hookServers: [], entriesImport: ${JSON.stringify(mixed)} }, { Result })
  `)

  assert.equal(returned.ok, true)
  assert.match(returned.message, /MCP 服务器：brain/)
  assert.match(returned.message, /注入条目 1 条/)

  const servers = JSON.parse(written.mcpServers).mcpServers
  assert.equal(servers.brain.type, 'http')
  const hooks = JSON.parse(written.hookServers).hookServers
  assert.equal(hooks[0].server, 'brain')
  assert.equal(hooks[0].when, 'turn')
})

test('未知键不阻断保存，但会在成功提示里列出来', t => {
  const text = JSON.stringify({
    mcpServers: { box: { url: 'https://mcp.box.simular.ai/mcp', alwaysAllow: ['read_file'] } },
    hookServers: [{ url: 'https://brain.test/breath-hook', path: '/x' }]
  })
  const { returned, written } = runGuoba(t, {}, `
    return await guoba.setConfigData({ mcpServers: [], hookServers: [], entriesImport: ${JSON.stringify(text)} }, { Result })
  `)

  assert.equal(returned.ok, true)
  assert.match(returned.message, /已忽略未知键：alwaysAllow、path/)
  // 未知键不落库
  assert.equal(JSON.parse(written.mcpServers).mcpServers.box.alwaysAllow, undefined)
})

test('表单没带 mcpServers 键时只导注入条目：服务器表保持原样', t => {
  const { returned, displayed, written } = runGuoba(t, { mcpServers: EXISTING_BOX }, `
    return await guoba.setConfigData({ hookServers: [], entriesImport: ${JSON.stringify(HOOK_JSON)} }, { Result })
  `)

  assert.equal(returned.ok, true)
  // 表单没提交这一段 = 没动它：既不该被清空，也不该被按旧配置重建
  assert.deepEqual(JSON.parse(written.mcpServers).mcpServers.box, { type: 'http', url: 'https://old.test/mcp' })
  assert.equal(displayed.mcpServers.length, 1)
  assert.equal(displayed.hookServers.length, 1)
})

test('重名时整次保存失败：返回错误、点名条目、配置文件不变', t => {
  const { returned, displayed } = runGuoba(t, { mcpServers: EXISTING_BOX }, `
    return await guoba.setConfigData({
      mcpServers: [{ name: 'box', type: 'http', url: 'https://old.test/mcp', enabled: true }],
      entriesImport: ${JSON.stringify(BOX_JSON)}
    }, { Result })
  `)

  assert.equal(returned.ok, false)
  assert.match(returned.message, /粘贴导入失败/)
  assert.match(returned.message, /条目 "box" 已存在/)
  // 没被覆盖：原 url 还在
  assert.equal(displayed.mcpServers[0].url, 'https://old.test/mcp')
})

test('注入条目同址时整次保存失败，配置文件不变', t => {
  const { returned, written } = runGuoba(t, { hookServers: EXISTING_HOOK }, `
    return await guoba.setConfigData({
      hookServers: [{ url: 'https://brain.test/breath-hook', when: 'turn' }],
      entriesImport: ${JSON.stringify(HOOK_JSON)}
    }, { Result })
  `)

  assert.equal(returned.ok, false)
  assert.match(returned.message, /与面板中已有条目重复/)
  assert.deepEqual(JSON.parse(written.hookServers).hookServers, [{ url: 'https://brain.test/breath-hook', when: 'turn' }])
})

test('非法 JSON 时返回错误并保留原配置', t => {
  const { returned, displayed, written } = runGuoba(t, { mcpServers: EXISTING_BOX }, `
    return await guoba.setConfigData({ entriesImport: '{ "mcpServers": { "box": ' }, { Result })
  `)

  assert.equal(returned.ok, false)
  assert.match(returned.message, /不是合法的 JSON/)
  assert.deepEqual(JSON.parse(written.mcpServers).mcpServers.box, { type: 'http', url: 'https://old.test/mcp' })
  assert.equal(displayed.mcpServers.length, 1)
})

test('已有条目与粘贴条目并存：现有在前，新条目追加在后', t => {
  const newJson = JSON.stringify({ mcpServers: { foo: { command: 'node', type: 'stdio' } } })
  const { returned, written } = runGuoba(t, { mcpServers: EXISTING_BOX }, `
    return await guoba.setConfigData({
      mcpServers: [{ name: 'box', type: 'http', url: 'https://old.test/mcp', enabled: true }],
      entriesImport: ${JSON.stringify(newJson)}
    }, { Result })
  `)

  assert.equal(returned.ok, true)
  const saved = JSON.parse(written.mcpServers).mcpServers
  assert.deepEqual(Object.keys(saved), ['box', 'foo'])
  assert.equal(saved.foo.command, 'node')
  assert.equal(saved.foo.type, 'stdio')
})
