import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { pluginHostAssets } from '../electron/plugin-host-assets.ts'

const TOKEN = '123e4567-e89b-42d3-a456-426614174000'

test('plugin workers are created only from a data: URL of the embedded bootstrap, so each one gets its own opaque origin', () => {
  const host = pluginHostAssets['host.js']
  assert.equal(host.match(/new Worker\(/g)?.length, 1)
  assert.match(host, /new Worker\('data:text\/javascript;charset=utf-8,' \+ encodeURIComponent\(workerSource\)/)
  assert.ok(!/new Worker\('agent-pets/.test(host))
  const embedded = /const workerSource = ("(?:[^"\\]|\\.)*")/.exec(host)
  assert.ok(embedded)
  assert.equal(JSON.parse(embedded[1]!), pluginHostAssets['worker-bootstrap.js'])
  assert.match(pluginHostAssets['index.html'], /worker-src data:;/)
  assert.ok(!/worker-src[^;]*agent-pets/.test(pluginHostAssets['index.html']))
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
