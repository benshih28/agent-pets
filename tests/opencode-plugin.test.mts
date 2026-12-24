import test from 'node:test'
import assert from 'node:assert/strict'
import { openCodePluginContent } from '../electron/integrations/opencode-plugin.ts'

test('generated OpenCode plugins are valid modules with permission hooks', async () => {
  for (const source of ['opencode-cli', 'opencode-desktop'] as const) {
    const code = openCodePluginContent(source)
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
    const plugin = await import(moduleUrl)
    const hooks = await plugin.DesktopPetPlugin({
      client: {},
      project: { worktree: 'C:/repo' },
      directory: 'C:/repo',
    })

    assert.equal(typeof hooks.event, 'function')
    assert.equal(typeof hooks['permission.ask'], 'function')
    assert.equal(typeof hooks.dispose, 'function')
    assert.equal(code.includes("path: '/v1/permission/request'"), false)
    assert.equal(code.includes("permissionPost('/v1/permission/request'"), true)
    assert.equal(code.includes('project: projectPath'), true)
    assert.equal(code.includes("'tool.execute.before', projectPath"), true)
    assert.equal(code.includes("reply = decision === 'allow_once' ? 'once' : 'reject'"), true)
    assert.equal(code.includes("'always'"), false)
    assert.equal(code.includes('host: HOST_HINTS'), true)
    assert.equal(code.includes("shortEnv('TERM_PROGRAM'"), true)
    assert.equal(/process\.env\)|\.\.\.process\.env/.test(code), false)
  }
})

type CapturedRequest = { path: string; body: Record<string, unknown> }

type PluginHooks = { event(input: { event: unknown }): Promise<void> } & Record<string, (input: unknown) => Promise<void>>

const runPluginEvent = (event: unknown, statusFor: (path: string) => number) => runPlugin(hooks => hooks.event({ event }), statusFor)

async function runPlugin(drive: (hooks: PluginHooks) => Promise<void>, statusFor: (path: string) => number = () => 204): Promise<CapturedRequest[]> {
  const { default: http } = await import('node:http')
  const { default: fs } = await import('node:fs')
  const { EventEmitter } = await import('node:events')
  const captured: CapturedRequest[] = []
  const originalRequest = http.request
  const originalReadFileSync = fs.readFileSync
  const fakeRequest = (options: { path: string }, onResponse: (res: InstanceType<typeof EventEmitter> & { statusCode: number }) => void) => {
    let payload = ''
    return {
      setTimeout() {},
      on() {},
      write(chunk: string) { payload += chunk },
      end() {
        captured.push({ path: options.path, body: JSON.parse(payload) })
        setImmediate(() => {
          const res = Object.assign(new EventEmitter(), { statusCode: statusFor(options.path) })
          onResponse(res)
          res.emit('end')
        })
      },
    }
  }
  Object.assign(http, { request: fakeRequest })
  Object.assign(fs, { readFileSync: () => 'test-token' })
  try {
    // 每個情境載入新的模組實例，模組內的狀態去重不會跨情境互相影響。
    const code = `${openCodePluginContent('opencode-cli')}\n// ${Math.random()}`
    const plugin = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
    const hooks = await plugin.DesktopPetPlugin({ client: {}, project: { worktree: 'C:/repo' }, directory: 'C:/repo' })
    await drive(hooks)
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
    return captured
  } finally {
    Object.assign(http, { request: originalRequest })
    Object.assign(fs, { readFileSync: originalReadFileSync })
  }
}

const summarize = (requests: CapturedRequest[]) => requests.map(({ path, body }) => (
  path === '/v1/events'
    ? { path, sessionId: body.sessionId, state: body.state, originalEvent: body.originalEvent, toolName: body.toolName, project: body.project }
    : { path, permissionId: body.permissionId }
))

test('the generated OpenCode event hook dispatches every event type to the same requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const statusFor = (path: string) => (path.endsWith('/request') ? 201 : path.endsWith('/decision') ? 410 : 204)
  const statusEvent = (type: string) => ({ type: 'session.status', properties: { sessionID: 's1', status: { type } } })
  const permission = { id: 'p1', sessionID: 's1', permission: 'bash' }
  const stateEvent = (state: string, originalEvent: string) => ({ path: '/v1/events', sessionId: 's1', state, originalEvent, toolName: undefined, project: 'C:/repo' })
  const cases: { name: string; event: unknown; expected: unknown[] }[] = [
    { name: 'status busy', event: statusEvent('busy'), expected: [stateEvent('thinking', 'session.status')] },
    { name: 'status retry', event: statusEvent('retry'), expected: [stateEvent('thinking', 'session.status')] },
    { name: 'status idle', event: statusEvent('idle'), expected: [stateEvent('idle', 'session.status')] },
    { name: 'status unknown', event: statusEvent('compacting'), expected: [] },
    { name: 'session.idle', event: { type: 'session.idle', properties: { sessionID: 's1' } }, expected: [stateEvent('idle', 'session.idle')] },
    { name: 'session.error', event: { type: 'session.error', properties: { sessionID: 's1' } }, expected: [stateEvent('error', 'session.error')] },
    ...['permission.updated', 'permission.asked'].map(type => ({
      name: type,
      event: { type, properties: permission },
      expected: [
        { path: '/v1/permission/request', permissionId: 'p1' },
        stateEvent('waiting-permission', 'permission.request'),
        { path: '/v1/permission/decision', permissionId: 'p1' },
      ],
    })),
    {
      name: 'permission.replied',
      event: { type: 'permission.replied', properties: { sessionID: 's1', permissionID: 'p1' } },
      expected: [{ path: '/v1/permission/resolved', permissionId: 'p1' }, stateEvent('thinking', 'permission.replied')],
    },
    { name: 'unknown type', event: { type: 'message.updated', properties: { sessionID: 's1' } }, expected: [] },
    { name: 'no properties', event: { type: 'session.idle' }, expected: [{ ...stateEvent('idle', 'session.idle'), sessionId: 'unknown' }] },
  ]
  for (const { name, event, expected } of cases) {
    assert.deepEqual(summarize(await runPluginEvent(event, statusFor)), expected, name)
  }
})

const states = (requests: CapturedRequest[]) => requests.map(({ body }) => `${body.sessionId}:${body.state}`)
const busy = (sessionID: string) => ({ event: { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } } })
const idle = (sessionID: string) => ({ event: { type: 'session.idle', properties: { sessionID } } })
const failed = (sessionID: string) => ({ event: { type: 'session.error', properties: { sessionID } } })

test('two OpenCode sessions running at once each report their own start and end', async () => {
  const sent = await runPlugin(async hooks => {
    for (const input of [busy('a'), busy('b'), busy('a'), busy('b'), idle('a'), idle('b'), idle('a')]) await hooks.event(input)
  })
  assert.deepEqual(states(sent), ['a:thinking', 'b:thinking', 'a:idle', 'b:idle'])
})

test('a repeated OpenCode error is sent again only after four seconds, per session', async t => {
  let now = 1_000
  t.mock.method(performance, 'now', () => now)
  const sent = await runPlugin(async hooks => {
    await hooks.event(failed('a'))
    now += 3_999
    await hooks.event(failed('a'))
    await hooks.event(failed('b'))
    now += 1
    await hooks.event(failed('a'))
    await hooks.event(failed('b'))
  })
  assert.deepEqual(states(sent), ['a:error', 'b:error', 'a:error'])
})

test('the OpenCode plugin remembers a bounded number of sessions and forgets the least recently used', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks.event(busy('kept'))
    await hooks.event(busy('forgotten'))
    for (let index = 0; index < 198; index += 1) await hooks.event(busy(`s${index}`))
    await hooks.event(busy('kept'))
    await hooks.event(busy('one-more'))
    await hooks.event(busy('kept'))
    await hooks.event(busy('forgotten'))
  })
  assert.deepEqual(states(sent).slice(200), ['one-more:thinking', 'forgotten:thinking'])
})

test('stopping an OpenCode turn is not reported as an error', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks.event(busy('a'))
    await hooks.event({ event: { type: 'session.error', properties: { sessionID: 'a', error: { name: 'MessageAbortedError', data: { message: 'x' } } } } })
    await hooks.event(idle('a'))
    await hooks.event({ event: { type: 'session.error', properties: { sessionID: 'b', error: { name: 'UnknownError' } } } })
  })
  assert.deepEqual(sent.map(({ body }) => `${body.sessionId}:${body.state}:${body.originalEvent}`), [
    'a:thinking:session.status', 'a:idle:session.aborted', 'b:error:session.error',
  ])
})

test('OpenCode child sessions are marked as subagents', async () => {
  const session = (type: string, info: unknown) => ({ event: { type, properties: { info } } })
  const sent = await runPlugin(async hooks => {
    await hooks.event(session('session.created', { id: 'main' }))
    await hooks.event(session('session.created', { id: 'child', parentID: 'main' }))
    await hooks.event(session('session.updated', { id: 'resumed', parentID: 'main' }))
    await hooks.event(session('session.updated', undefined))
    for (const id of ['main', 'child', 'resumed']) await hooks.event(busy(id))
  })
  assert.deepEqual(sent.map(({ body }) => [body.sessionId, body.subagent]), [['main', undefined], ['child', true], ['resumed', true]])
})

// OpenCode 在每一步都會更新助理訊息；完成的訊息一定排在 idle 之前。
const reply = (sessionID: string, info: Record<string, unknown> = {}) => ({ event: { type: 'message.updated', properties: { sessionID, info: {
  id: 'msg', sessionID, role: 'assistant', time: { created: 1, completed: 2 }, finish: 'stop', ...info,
} } } })
const replying = (sessionID: string) => reply(sessionID, { time: { created: 1 }, finish: undefined })
const aborted = (sessionID: string) => ({ event: { type: 'session.error', properties: { sessionID, error: { name: 'MessageAbortedError' } } } })

const prompts = (sent: CapturedRequest[]) => sent.map(({ body }) => `${body.state}:${body.originalEvent}`)

test('an OpenCode prompt starts a turn once, when the session gets busy with it', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks.event(busy('s1'))
    await hooks.event(busy('s1'))
    // 進行中再送的提示排進同一回合。
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks.event(busy('s1'))
    await hooks.event(reply('s1'))
    await hooks.event(idle('s1'))
  })
  assert.deepEqual(prompts(sent), ['thinking:chat.message', 'idle:session.idle'])
})

test('a message stored without running the agent reports nothing until the next prompt runs', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks.event(busy('s1'))
  })
  assert.deepEqual(prompts(sent), ['thinking:chat.message'])
})

test('a prompt sent while OpenCode compacts is still reported', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks.event(busy('s1'))
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks.event(busy('s1'))
    await hooks.event(reply('s1'))
    await hooks.event(idle('s1'))
  })
  assert.deepEqual(prompts(sent), ['thinking:session.status', 'thinking:chat.message', 'idle:session.idle'])
})

test('a prompt sent while OpenCode waits for a permission does not hide the wait', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks.event(busy('s1'))
    await hooks['permission.ask']!({ sessionID: 's1' })
    await hooks['chat.message']!({ sessionID: 's1' })
  })
  assert.equal(prompts(sent).at(-1), 'waiting-permission:permission.ask')
})

// 以下順序取自真的 OpenCode 1.19.6（`opencode serve` 加本機模型）。
test('stopping a turn also drops its queued prompt, so a later shell command or compaction is not a turn', async () => {
  for (const interrupted of [[aborted('s1'), idle('s1')], [idle('s1')]]) {
    const sent = await runPlugin(async hooks => {
      await hooks['chat.message']!({ sessionID: 's1' })
      await hooks.event(busy('s1'))
      await hooks.event(replying('s1'))
      await hooks['chat.message']!({ sessionID: 's1' })
      for (const input of interrupted) await hooks.event(input)
      await hooks.event(busy('s1'))
      await hooks.event(reply('s1', { finish: undefined }))
      await hooks.event(idle('s1'))
    })
    assert.deepEqual(prompts(sent), ['thinking:chat.message', 'idle:session.aborted', 'thinking:session.status', 'idle:session.idle'])
  }
})

test('stopping a shell command drops the prompt queued behind it', async () => {
  const sent = await runPlugin(async hooks => {
    await hooks.event(busy('s1'))
    await hooks['chat.message']!({ sessionID: 's1' })
    await hooks.event(reply('s1', { finish: undefined }))
    await hooks.event(idle('s1'))
    await hooks.event(busy('s1'))
  })
  assert.deepEqual(prompts(sent), ['thinking:session.status', 'idle:session.idle', 'thinking:session.status'])
})

test('a turn that goes idle without a finished reply was stopped, even when OpenCode reports no error', async () => {
  const unfinished = {
    'before the reply started': [],
    'after an earlier turn finished': [reply('s1'), idle('s1'), 'prompt', busy('s1')],
    'while the reply was streaming': [replying('s1')],
    'between two steps': [reply('s1', { finish: 'tool-calls' })],
    'after a finished reply, while answering the queued prompt': [reply('s1'), replying('s1')],
    'with an error on the reply': [reply('s1', { error: { name: 'MessageAbortedError' } })],
    'after compacting only': [reply('s1', { summary: true })],
  }
  for (const [name, inputs] of Object.entries(unfinished)) {
    const sent = await runPlugin(async hooks => {
      await hooks['chat.message']!({ sessionID: 's1' })
      await hooks.event(busy('s1'))
      for (const input of inputs) {
        if (typeof input === 'string') await hooks['chat.message']!({ sessionID: 's1' })
        else await hooks.event(input)
      }
      await hooks.event(idle('s1'))
      await hooks.event(idle('s1'))
    })
    assert.equal(prompts(sent).at(-1), 'idle:session.aborted', name)
  }
})

test('a finished reply is a finished turn, with or without a finish reason', async () => {
  for (const finish of ['stop', 'length', undefined]) {
    const sent = await runPlugin(async hooks => {
      await hooks['chat.message']!({ sessionID: 's1' })
      await hooks.event(busy('s1'))
      await hooks.event(reply('s1', { finish: 'tool-calls' }))
      await hooks.event(reply('s1', { finish }))
      await hooks.event(idle('s1'))
    })
    assert.deepEqual(prompts(sent), ['thinking:chat.message', 'idle:session.idle'], String(finish))
  }
})
