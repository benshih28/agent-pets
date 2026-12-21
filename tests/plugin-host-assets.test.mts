import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { isPluginHostRequestAllowed, PLUGIN_HOST_WORKER_URL, pluginHostAssets } from '../electron/plugin-host-assets.ts'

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
  assert.equal(decodeURIComponent(PLUGIN_HOST_WORKER_URL.slice(prefix.length)), pluginHostAssets['worker-bootstrap.js'])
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
  vm.runInNewContext(pluginHostAssets['worker-bootstrap.js'], { self: scope, setInterval, clearInterval })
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
