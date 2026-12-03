/**
 * 锅巴「粘贴导入」的分发纯函数单测（MCP 服务器 + 上下文注入条目）
 *
 * 覆盖 utils/entryImport.js 的 importEntries 与两个 append 函数：
 *  1. 五种粘贴形状：{mcpServers} 外壳、{hookServers} 外壳、两者混合、裸映射、裸数组
 *  2. MCP 侧既有行为全部回归：缺 type 且有 url 推断 http、显式 type 优先、args/env/headers
 *     落成多行文本、重名与带空格的重名都拦住、按最终类型校验必填与类型不匹配字段
 *  3. 注入条目：缺 url/server、server 引用不存在、server 引用同批导入的服务器、when 非法、
 *     timeout/maxChars 非正数、headers 非对象、同址重复（与现有行、与本批另一条）
 *  4. 未知键只记录不阻断，MCP 与注入条目两侧都进 ignoredKeys
 *  5. 空白输入无副作用；非法 JSON、超大内容、hookServers 非数组、两段皆空、标量输入各自抛错
 *  6. 只贴一段时返回值里不出现另一段；追加顺序为现有行在前、粘贴顺序在后
 *
 * 运行：node --test test/entryImport.test.mjs（或 npm run test:entryImport）
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { importEntries } from '../utils/entryImport.js'
import { formatMcpServersForGuoba } from '../utils/mcpServersGuoba.js'

const BOX_TEXT = `{
  "mcpServers": {
    "box": {
      "url": "https://mcp.box.simular.ai/mcp"
    }
  }
}`

const HOOK_TEXT = JSON.stringify({
  hookServers: [
    {
      url: 'http://127.0.0.1:18011/breath-hook',
      headers: { Authorization: 'Bearer ${OMBRE_TOKEN}' },
      when: 'session'
    }
  ]
})

/** 只看 MCP 侧：让断言读起来仍像「追加行」 */
function mcpImport(existingRows, text) {
  const result = importEntries({ mcpServers: existingRows }, text)
  return { rows: result.mcpServers, imported: result.importedMcpServers, result }
}

/** 只看注入条目侧 */
function hookImport(existingRows, text) {
  const result = importEntries({ hookServers: existingRows }, text)
  return { rows: result.hookServers, imported: result.importedHookCount, result }
}

describe('粘贴导入：MCP 服务器', () => {
  test('带 mcpServers 外壳的片段：导入一条，缺 type 且有 url 推断为 http', () => {
    const { rows, imported } = mcpImport([], BOX_TEXT)

    assert.deepEqual(imported, ['box'])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, 'box')
    assert.equal(rows[0].type, 'http')
    assert.equal(rows[0].url, 'https://mcp.box.simular.ai/mcp')
    assert.equal(rows[0].enabled, true)
  })

  test('裸映射（不带 mcpServers 外壳）同样接受', () => {
    const { rows, imported } = mcpImport([], '{"box": {"url": "https://example.test/mcp"}}')

    assert.deepEqual(imported, ['box'])
    assert.equal(rows[0].type, 'http')
    assert.equal(rows[0].url, 'https://example.test/mcp')
  })

  test('显式 type: stdio 优先，args / env 落成多行文本', () => {
    const text = JSON.stringify({
      mcpServers: {
        local: {
          type: 'stdio',
          command: 'python',
          args: ['-m', 'mcp_server'],
          env: { NAMESPACE: 'default' }
        }
      }
    })

    const { rows } = mcpImport([], text)

    assert.equal(rows[0].type, 'stdio')
    assert.equal(rows[0].command, 'python')
    assert.equal(rows[0].args, '-m\nmcp_server')
    assert.equal(rows[0].env, 'NAMESPACE=default')
  })

  test('显式 type: sse 不被 http 推断覆盖，headers 落成多行文本', () => {
    const text = JSON.stringify({
      mcpServers: {
        legacy: {
          type: 'sse',
          url: 'https://example.test/sse',
          headers: { Authorization: 'Bearer plain-token' }
        }
      }
    })

    const { rows } = mcpImport([], text)

    assert.equal(rows[0].type, 'sse')
    assert.equal(rows[0].headers, 'Authorization=Bearer plain-token')
  })

  test('与已有条目重名：抛错点名，已有行原样不动（不覆盖、无部分导入）', () => {
    const existing = [{ name: 'box', type: 'http', url: 'https://old.test/mcp', include: 'read_file' }]
    const snapshot = JSON.parse(JSON.stringify(existing))

    assert.throws(() => mcpImport(existing, BOX_TEXT), /条目 "box" 已存在/)
    assert.deepEqual(existing, snapshot)
  })

  test('粘贴的键带空格时按去掉空格后的名字判重，不绕开检查', () => {
    const existing = [{ name: 'box', type: 'http', url: 'https://old.test/mcp' }]

    assert.throws(() => mcpImport(existing, '{" box": {"url": "https://new.test/mcp"}}'), /条目 "box" 已存在/)
  })

  test('一次粘多条时，任一条重名就整批取消，新条目一条也不进', () => {
    const existing = [{ name: 'box', type: 'http', url: 'https://old.test/mcp' }]
    const text = JSON.stringify({
      mcpServers: {
        box: { url: 'https://mcp.box.simular.ai/mcp' },
        foo: { url: 'https://foo.test/mcp' }
      }
    })

    assert.throws(() => mcpImport(existing, text), /条目 "box" 已存在/)
    assert.equal(existing.length, 1)
    assert.equal(existing.some(row => row.name === 'foo'), false)
  })

  test('无重名时现有行在前、新条目按粘贴顺序追加', () => {
    const existing = [{ name: 'aa', type: 'http', url: 'https://aa.test/mcp' }]
    const text = JSON.stringify({
      mcpServers: {
        bb: { url: 'https://bb.test/mcp' },
        cc: { command: 'node', type: 'stdio' }
      }
    })

    const { rows, imported } = mcpImport(existing, text)

    assert.deepEqual(imported, ['bb', 'cc'])
    assert.deepEqual(rows.map(row => row.name), ['aa', 'bb', 'cc'])
  })

  test('空白输入无副作用，不抛错、不产生任何段', () => {
    const existing = [{ name: 'aa', type: 'http', url: 'https://aa.test/mcp' }]

    for (const input of ['', '   \n\t ', undefined, null]) {
      assert.deepEqual(importEntries({ mcpServers: existing }, input), {})
    }
  })

  test('existingRows 不是数组时按空表处理', () => {
    const result = importEntries(undefined, BOX_TEXT)

    assert.equal(result.mcpServers.length, 1)
    assert.equal(result.mcpServers[0].name, 'box')
  })

  test('非法 JSON 抛错，且带中文定位', () => {
    assert.throws(() => importEntries({}, '{ "mcpServers": { "box": '), /不是合法的 JSON/)
  })

  test('整段粘单个服务器对象（没写名字）时提示要自己加名字，并给出注入条目的正确形状', () => {
    assert.throws(
      () => mcpImport([], '{"url": "https://mcp.box.simular.ai/mcp", "type": "http"}'),
      /缺少名字作为键[\s\S]*数组形式/
    )
    // 片段自带 name 字段也属于这种情况，别让它落到「条目 "name" 必须是对象」这种误导性报错
    assert.throws(
      () => mcpImport([], '{"name": "box", "url": "https://mcp.box.simular.ai/mcp"}'),
      /缺少名字作为键/
    )
  })

  test('条目值不是对象时抛错并给出正确结构', () => {
    assert.throws(
      () => mcpImport([], '{"box": "https://mcp.box.simular.ai/mcp"}'),
      /条目 "box" 必须是对象/
    )
  })

  test('按最终类型校验必填字段：stdio 缺 command / http 缺 url 各自点名', () => {
    assert.throws(
      () => mcpImport([], '{"box": {"type": "stdio", "url": "https://x.test/mcp"}}'),
      /条目 "box" 是 stdio 类型，缺少 command/
    )
    assert.throws(
      () => mcpImport([], '{"box": {"type": "http", "command": "npx"}}'),
      /条目 "box" 是 http 类型，缺少 url/
    )
    // 什么都没写时按推断落到 stdio，报的是 command 缺失
    assert.throws(
      () => mcpImport([], '{"box": {}}'),
      /条目 "box" 是 stdio 类型，缺少 command/
    )
  })

  test('type 不在 stdio/http/sse 之内时抛错点名，不静默改写', () => {
    assert.throws(
      () => mcpImport([], '{"box": {"type": "websocket", "url": "https://x.test/mcp"}}'),
      /条目 "box" 的 type 只支持/
    )
  })

  test('与类型不匹配的字段直接拒绝，不让它在保存时被静默丢弃', () => {
    assert.throws(
      () => mcpImport([], '{"box": {"type": "stdio", "command": "node", "headers": {"A": "b"}}}'),
      /条目 "box" 是 stdio 类型，url 与 headers 只对 http\/sse 生效/
    )
    // 声明 stdio 却给了 url：也是「缺 command」，不能留到序列化才报
    assert.throws(
      () => mcpImport([], '{"box": {"type": "stdio", "url": "https://x.test/mcp"}}'),
      /条目 "box" 是 stdio 类型，缺少 command/
    )
    assert.throws(
      () => mcpImport([], '{"box": {"type": "http", "url": "https://x.test/mcp", "args": ["-y"]}}'),
      /args 与 env 只对 stdio 生效/
    )
    assert.throws(
      () => mcpImport([], '{"box": {"url": "https://x.test/mcp", "env": {"TOKEN": "t"}}}'),
      /args 与 env 只对 stdio 生效/
    )
  })

  test('env / headers 的键值卫生：空键丢弃，键含 = 或键值含换行直接拒绝', () => {
    // 空键会被存成 `=v`，留到保存链路才报「必须是 KEY=value」，与粘贴内容对不上号
    const { rows } = mcpImport([], '{"box": {"url": "https://x.test/mcp", "headers": {"": "v", "A": "b"}}}')
    assert.equal(rows[0].headers, 'A=b')

    assert.throws(
      () => mcpImport([], '{"box": {"url": "https://x.test/mcp", "headers": {"A=B": "v"}}}'),
      /headers 键不能包含 = 或换行/
    )
    assert.throws(
      () => mcpImport([], '{"box": {"url": "https://x.test/mcp", "headers": {"A": "x\\ny=z"}}}'),
      /headers 值不能包含换行/
    )
    assert.throws(
      () => mcpImport([], '{"box": {"type": "stdio", "command": "node", "env": {"A": "x\\nB=c"}}}'),
      /env 值不能包含换行/
    )
  })

  test('超过 64KB 直接拒绝，不做解析', () => {
    const huge = JSON.stringify({ mcpServers: { box: { url: 'https://x.test/' + 'a'.repeat(70000) } } })

    assert.throws(() => importEntries({}, huge), /导入内容过大/)
  })

  test('不传 urlType 时仍推断 sse：显示存量无 type 配置的既有行为不变', () => {
    const rows = formatMcpServersForGuoba({ box: { url: 'https://example.test/mcp' } })

    assert.equal(rows[0].type, 'sse')
  })
})

describe('粘贴导入：上下文注入条目', () => {
  test('hookServers 外壳：字段落成面板行，缺省 when 为 turn', () => {
    const { rows, imported } = hookImport([], '{"hookServers": [{"url": "https://x.test/hook"}]}')

    assert.equal(imported, 1)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].enabled, true)
    assert.equal(rows[0].url, 'https://x.test/hook')
    assert.equal(rows[0].when, 'turn')
    // 不写就留空，交给运行期默认（3000ms / 10000 字符）
    assert.equal(rows[0].timeout, '')
    assert.equal(rows[0].maxChars, '')
  })

  test('裸数组同样接受，headers 落成多行文本、when 原样保留', () => {
    const { rows } = hookImport([], JSON.stringify([{ url: 'https://x.test/hook', headers: { A: 'b' }, when: 'session' }]))

    assert.equal(rows[0].when, 'session')
    assert.equal(rows[0].headers, 'A=b')
  })

  test('只贴注入条目时返回值里不出现 mcpServers 段', () => {
    const result = importEntries({}, HOOK_TEXT)

    assert.equal(Object.hasOwn(result, 'mcpServers'), false)
    assert.equal(result.importedHookCount, 1)
    // ${ENV_VAR} 原样保留：插值发生在运行期，导入不碰密钥
    assert.equal(result.hookServers[0].headers, 'Authorization=Bearer ${OMBRE_TOKEN}')
  })

  test('只贴服务器时返回值里不出现 hookServers 段', () => {
    const result = importEntries({}, BOX_TEXT)

    assert.equal(Object.hasOwn(result, 'hookServers'), false)
  })

  test('混合粘贴：服务器与注入条目一次导完，注入条目引用同批导入的服务器可通过', () => {
    const text = JSON.stringify({
      mcpServers: { brain: { url: 'https://brain.test/mcp' } },
      hookServers: [{ server: 'brain', when: 'turn' }]
    })

    const result = importEntries({}, text)

    assert.deepEqual(result.importedMcpServers, ['brain'])
    assert.equal(result.importedHookCount, 1)
    assert.equal(result.hookServers[0].server, 'brain')
    assert.equal(result.hookServers[0].url, '')
  })

  test('server 引用现有 MCP 行可通过，引用不存在的名字点名报错', () => {
    const existing = { mcpServers: [{ name: 'brain', type: 'http', url: 'https://brain.test/mcp' }] }

    const ok = importEntries(existing, '{"hookServers": [{"server": "brain"}]}')
    assert.equal(ok.importedHookCount, 1)

    assert.throws(
      () => importEntries(existing, '{"hookServers": [{"server": "typo"}]}'),
      /server 引用 "typo" 不在 mcpServers 中/
    )
  })

  test('缺 url 与 server 时点名第几条', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"when": "turn"}]}'),
      /第 1 条注入条目缺少 url 或 server 引用/
    )
  })

  test('when 只能是 turn 或 session', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "when": "always"}]}'),
      /when 只能是 turn 或 session/
    )
  })

  test('timeout 与 maxChars 必须是正数，正数原样保留', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "timeout": 0}]}'),
      /timeout 必须是正数/
    )
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "maxChars": -1}]}'),
      /maxChars 必须是正数/
    )

    const { rows } = hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "timeout": 1500, "maxChars": 2000}]}')
    assert.equal(rows[0].timeout, 1500)
    assert.equal(rows[0].maxChars, 2000)
  })

  test('timeout 与 maxChars 只认数字，布尔与数组不能靠 Number() 蒙混成 1', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "timeout": true}]}'),
      /timeout 必须是正数/
    )
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "maxChars": [5]}]}'),
      /maxChars 必须是正数/
    )
    // 数字字符串仍然接受（面板与 JSON 里都常见）
    const { rows } = hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "timeout": "1500"}]}')
    assert.equal(rows[0].timeout, 1500)
  })

  test('落表前去掉首尾空白：url 与 server 都不带空格进面板', () => {
    const { rows } = hookImport([], '{"hookServers": [{"url": "  https://x.test/hook  "}]}')

    assert.equal(rows[0].url, 'https://x.test/hook')
  })

  test('headers 必须是键值对象', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "headers": ["A=b"]}]}'),
      /headers 必须是键值对象/
    )
  })

  test('headers 的空键丢弃，不让它落到保存链路才炸', () => {
    const { rows } = hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "headers": {"": "v", "A": "b"}}]}')

    assert.equal(rows[0].headers, 'A=b')
  })

  test('headers 的键不能含 =、键值不能含换行（面板按 KEY=value 单行存，会被拆坏）', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "headers": {"A=B": "v"}}]}'),
      /headers 键不能包含 = 或换行/
    )
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook", "headers": {"A": "x\\ny=z"}}]}'),
      /headers 值不能包含换行/
    )
  })

  test('条目不是对象时点名第几条', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": ["https://x.test/hook"]}'),
      /第 1 条注入条目必须是对象/
    )
  })

  test('与现有条目同址：报错点名地址，不追加', () => {
    const existing = [{ url: 'https://x.test/hook', when: 'turn' }]

    assert.throws(
      () => hookImport(existing, '{"hookServers": [{"url": "https://x.test/hook"}]}'),
      /与面板中已有条目重复（地址 https:\/\/x.test\/hook）/
    )
    assert.equal(existing.length, 1)
  })

  test('本批两条同址：第二条被拦住', () => {
    assert.throws(
      () => hookImport([], '{"hookServers": [{"url": "https://x.test/hook"}, {"url": "https://x.test/hook"}]}'),
      /与本次粘贴中的另一条重复/
    )
  })

  test('条目同时写 url 与 server 时两个身份都参与判重：同 server 引用但 url 不同也拦住', () => {
    const existingRows = {
      mcpServers: [{ name: 'brain', type: 'http', url: 'https://brain.test/mcp' }],
      hookServers: [{ url: 'https://a.test/hook', server: 'brain', when: 'turn' }]
    }

    assert.throws(
      () => importEntries(existingRows, '{"hookServers": [{"url": "https://b.test/hook", "server": "brain"}]}'),
      /引用服务器 "brain"/
    )
  })

  test('同址但一个用 url、一个用 server 引用时不误判为重复', () => {
    const existing = [{ url: 'https://x.test/hook', when: 'turn' }]
    const result = importEntries(
      { mcpServers: [{ name: 'brain', type: 'http', url: 'https://brain.test/mcp' }], hookServers: existing },
      '{"hookServers": [{"server": "brain"}]}'
    )

    assert.equal(result.importedHookCount, 1)
  })

  test('hookServers 写成非数组时报错并给出正确形状', () => {
    assert.throws(
      () => importEntries({}, '{"hookServers": {"url": "https://x.test/hook"}}'),
      /hookServers 必须是数组/
    )
  })

  test('两段都为空时报错', () => {
    assert.throws(
      () => importEntries({}, '{"mcpServers": {}, "hookServers": []}'),
      /未解析到任何 MCP 服务器或上下文注入条目/
    )
  })

  test('mcpServers 值不是对象时报错并给出正确形状', () => {
    assert.throws(() => importEntries({}, '{"mcpServers": []}'), /mcpServers 必须是对象/)
    assert.throws(() => importEntries({}, '{"mcpServers": "box"}'), /mcpServers 必须是对象/)
  })

  test('只有一段且为空时报错，不静默成功', () => {
    assert.throws(
      () => importEntries({}, '{"mcpServers": {}}'),
      /未解析到任何 MCP 服务器或上下文注入条目/
    )
    assert.throws(
      () => importEntries({}, '{"hookServers": []}'),
      /未解析到任何 MCP 服务器或上下文注入条目/
    )
  })

  test('标量或 null 输入报错', () => {
    assert.throws(() => importEntries({}, '42'), /粘贴内容必须是 JSON 对象或数组/)
    assert.throws(() => importEntries({}, 'null'), /粘贴内容必须是 JSON 对象或数组/)
  })
})

describe('粘贴导入：未知键', () => {
  test('顶层多余键（整段 config.json 粘进来时）进 ignoredKeys，不当成已导入的一部分', () => {
    const text = JSON.stringify({
      mcpServers: { box: { url: 'https://x.test/mcp' } },
      enableMcp: true,
      enableHooks: false
    })

    const result = importEntries({}, text)

    assert.deepEqual(result.importedMcpServers, ['box'])
    assert.deepEqual(result.ignoredKeys, ['enableHooks', 'enableMcp'])
  })

  test('裸映射的键是服务器名，不算未知键', () => {
    const result = importEntries({}, '{"box": {"url": "https://x.test/mcp"}}')

    assert.deepEqual(result.ignoredKeys, [])
  })

  test('未知键不阻断保存，MCP 与注入条目两侧都进 ignoredKeys（去重排序）', () => {
    const text = JSON.stringify({
      mcpServers: { box: { url: 'https://x.test/mcp', alwaysAllow: ['read'] } },
      hookServers: [{ url: 'https://y.test/hook', path: '/hook', Authorization: 'Bearer t' }]
    })

    const result = importEntries({}, text)

    assert.deepEqual(result.importedMcpServers, ['box'])
    assert.equal(result.importedHookCount, 1)
    assert.deepEqual(result.ignoredKeys, ['Authorization', 'alwaysAllow', 'path'])
    // 未知键不进面板行
    assert.equal(result.hookServers[0].headers, '')
  })
})
