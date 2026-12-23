import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { installPluginPanelApi } from '../electron/plugin-panel-api-main-world.ts'
import { PLUGIN_ERROR_CODES } from '#shared/types/plugin-errors.ts'

interface Loose {
  [key: string]: Loose
  (...args: unknown[]): Promise<unknown>
}

function install(rawApi: unknown): Loose {
  const target: Record<string, unknown> = {}
  installPluginPanelApi(rawApi, PLUGIN_ERROR_CODES, target)
  return target.agentPetsPlugin as Loose
}

// contextBridge 複製過來的 Error 只剩 message。
const bridged = (message: string) => new Error(message)

test('a rejection whose message is a known code becomes an Error with that code', async () => {
  const api = install({ ports: { openInBrowser: async () => { throw bridged('denied') } } })
  await assert.rejects(api.ports.openInBrowser('x'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'denied')
    assert.equal((error as Error & { code?: string }).code, 'denied')
    return true
  })
})

test('every plugin error code survives the wrapper', async () => {
  for (const code of PLUGIN_ERROR_CODES) {
    const api = install({ run: () => Promise.reject(bridged(code)) })
    await assert.rejects(api.run(), (error: unknown) => (error as { code?: string }).code === code, code)
  }
})

test('synchronous throws are converted the same way and unknown errors pass through untouched', async () => {
  const unknown = new TypeError('boom')
  const api = install({ sync: () => { throw bridged('rate_limited') }, odd: () => { throw unknown }, oddAsync: async () => { throw unknown }, text: () => { throw 'plain' } })
  assert.throws(() => api.sync(), (error: unknown) => (error as { code?: string }).code === 'rate_limited')
  assert.throws(() => api.odd(), error => error === unknown)
  await assert.rejects(api.oddAsync(), error => error === unknown)
  assert.throws(() => api.text(), error => error === 'plain')
  assert.equal('code' in unknown, false)
})

test('a message that merely contains a code is not treated as one', async () => {
  const api = install({ run: async () => { throw bridged('denied by policy') } })
  await assert.rejects(api.run(), (error: unknown) => !('code' in (error as object)))
})

test('values, arguments and returned functions pass through and the api tree is frozen', async () => {
  const unsubscribe = () => 'off'
  const seen: unknown[][] = []
  const api = install({
    version: 1,
    nested: { deeper: { echo: async (...args: unknown[]) => { seen.push(args); return args } } },
    onMessage: () => unsubscribe,
  })
  assert.equal(api.version, 1)
  assert.deepEqual(await api.nested.deeper.echo('a', { b: 2 }), ['a', { b: 2 }])
  assert.deepEqual(seen, [['a', { b: 2 }]])
  assert.equal(api.onMessage(), unsubscribe)
  assert.equal(Object.isFrozen(api), true)
  assert.equal(Object.isFrozen(api.nested.deeper), true)
})

test('the global is defined once as a non-writable, non-configurable property', () => {
  const target: Record<string, unknown> = {}
  installPluginPanelApi({}, PLUGIN_ERROR_CODES, target)
  assert.throws(() => installPluginPanelApi({}, PLUGIN_ERROR_CODES, target), TypeError)
  const descriptor = Object.getOwnPropertyDescriptor(target, 'agentPetsPlugin')
  assert.equal(descriptor?.writable, false)
  assert.equal(descriptor?.configurable, false)
})

test('the function is self-contained: its source runs in a fresh context without module scope', async () => {
  const context = vm.createContext({})
  const factory = vm.runInContext(`(${installPluginPanelApi.toString()})`, context) as typeof installPluginPanelApi
  const target: Record<string, unknown> = {}
  factory({ run: () => Promise.reject({ message: 'denied' }) }, ['denied'], target)
  const ErrorInContext = vm.runInContext('Error', context) as ErrorConstructor
  await assert.rejects((target.agentPetsPlugin as Loose).run(), (error: unknown) => (error as { code?: string }).code === 'denied' && error instanceof ErrorInContext)
})
