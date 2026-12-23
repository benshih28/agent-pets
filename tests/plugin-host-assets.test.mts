import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { isPluginHostRequestAllowed, PLUGIN_HOST_WORKER_URL, pluginHostAssets, PLUGIN_HOST_WORKER_SOURCE } from '../electron/plugin-host-assets.ts'

const TOKEN = '123e4567-e89b-42d3-a456-426614174000'

test('plugin workers are created only from a data: URL of the embedded bootstrap, so each one gets its own opaque origin', () => {
  const host = pluginHostAssets['host.js']
  assert.equal(host.match(/new Worker\(/g)?.length, 1)
  assert.match(host, /new Worker\(workerUrl, /)
  const embedded = /const workerUrl = ("(?:[^"\\]|\\.)*")/.exec(host)
  assert.ok(embedded)
  assert.equal(JSON.parse(embedded[1]!), PLUGIN_HOST_WORKER_URL)
  const prefix = 'data:text/javascript;charset=utf-8,'
  assert.ok(PLUGIN_HOST_WORKER_URL.startsWith(prefix))
  assert.equal(decodeURIComponent(PLUGIN_HOST_WORKER_URL.slice(prefix.length)), PLUGIN_HOST_WORKER_SOURCE)
  assert.match(pluginHostAssets['index.html'], /worker-src data:;/)
  assert.ok(!/worker-src[^;]*agent-pets/.test(pluginHostAssets['index.html']))
})

test('the host session admits only plugin assets and its own worker bootstrap', () => {
  assert.equal(isPluginHostRequestAllowed(PLUGIN_HOST_WORKER_URL), true)
  assert.equal(isPluginHostRequestAllowed('agent-pets://plugin/_host/host.js'), true)
  assert.equal(isPluginHostRequestAllowed('data:text/javascript;charset=utf-8,postMessage(1)'), false)
  assert.equal(isPluginHostRequestAllowed(PLUGIN_HOST_WORKER_URL + '%20'), false)
  assert.equal(isPluginHostRequestAllowed('agent-pets://app/index.html'), false)
  assert.equal(isPluginHostRequestAllowed('https://example.com/'), false)
})

function activate(origin: string) {
  const posted: unknown[] = []
  const scope: Record<string, unknown> = {
    origin,
    postMessage: (value: unknown) => { posted.push(value) },
    addEventListener: () => {},
    fetch: () => {},
    close: () => {},
  }
  vm.runInNewContext(PLUGIN_HOST_WORKER_SOURCE, { self: scope, setInterval, clearInterval })
  return { scope, posted, run: () => (scope.onmessage as (event: unknown) => Promise<void>)({ data: { type: 'activate', pluginId: 'sample-plugin', token: TOKEN, entry: 'dist/main.js' } }) }
}

test('a worker whose origin is not opaque refuses to activate before removing any API or importing the plugin', async () => {
  const shared = activate('agent-pets://plugin')
  await shared.run()
  assert.equal(JSON.stringify(shared.posted), JSON.stringify([{ type: 'activation-error' }]))
  assert.equal(typeof shared.scope.fetch, 'function')

  const opaque = activate('null')
  await opaque.run()
  assert.equal(opaque.scope.fetch, undefined)
  assert.equal(JSON.stringify(opaque.posted), JSON.stringify([{ type: 'activation-error' }]))
})

interface FakeWorker {
  terminated: boolean
  onmessage?: (event: { data: unknown }) => void
  onerror?: (event: { preventDefault: () => void }) => void
  onmessageerror?: () => void
}

function runHost() {
  const workers: FakeWorker[] = []
  const posted: Array<Record<string, unknown>> = []
  const port = {
    start: () => {},
    postMessage: (value: Record<string, unknown>) => { posted.push({ ...value }) },
    onmessage: undefined as undefined | ((event: { data: unknown }) => void),
  }
  class Worker implements FakeWorker {
    terminated = false
    constructor() { workers.push(this) }
    postMessage(): void {}
    terminate(): void { this.terminated = true }
  }
  let listener!: (event: unknown) => void
  const window = { location: { origin: 'agent-pets://plugin' }, addEventListener: (_type: string, value: typeof listener) => { listener = value } }
  vm.runInNewContext(pluginHostAssets['host.js'], { window, Worker, setTimeout: () => 0 })
  listener({ source: window, origin: window.location.origin, data: 'agent-pets-plugin-host-port', ports: [port] })
  return { workers, posted, send: (data: unknown) => port.onmessage!({ data }) }
}

for (const [label, fail] of [
  ['activation-error', (worker: FakeWorker) => worker.onmessage!({ data: { type: 'activation-error' } })],
  ['onerror', (worker: FakeWorker) => worker.onerror!({ preventDefault: () => {} })],
  ['onmessageerror', (worker: FakeWorker) => worker.onmessageerror!()],
] as const) {
  test(`a stopped worker failing through ${label} cannot remove or blame its replacement`, () => {
    const host = runHost()
    const start = { type: 'start', pluginId: 'sample-plugin', token: TOKEN, entry: 'dist/main.js' }
    host.send(start)
    host.send({ type: 'stop', pluginId: 'sample-plugin' })
    host.send(start)
    const [stale, current] = host.workers as [FakeWorker, FakeWorker]
    host.posted.length = 0

    fail(stale)
    stale.onmessage!({ data: { type: 'ready' } })
    stale.onmessage!({ data: { type: 'pong', at: 1 } })
    assert.deepEqual(host.posted, [])

    fail(current)
    assert.equal(current.terminated, true)
    assert.deepEqual(host.posted, [{ type: 'worker-crash', pluginId: 'sample-plugin' }])
  })
}
