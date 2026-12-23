import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { PLUGIN_HOST_WORKER_SOURCE } from '../electron/plugin-host-assets.ts'
import { createPluginPanelPublicApi } from '../electron/plugin-panel-view-bridge.ts'
import { invalid } from './support/invalid.mts'

type Listen = (listener: (...values: unknown[]) => void) => () => void
interface Api {
  usage: { onChange: Listen }
  quota: { onChange: Listen }
  turns: { onChange: Listen; list(cursor?: unknown): void }
  locale: { onDidChange: Listen }
}

async function worker(dataTopics: string[]) {
  let api!: Api
  const posted: Array<{ request?: { method: string; args: unknown[] } }> = []
  const scope: Record<string, unknown> = { origin: 'null', postMessage: (value: never) => { posted.push(value) }, addEventListener: () => {}, close: () => {} }
  const importCall = "await import('agent-pets://plugin/' + pluginToken + '/' + entry)"
  assert.ok(PLUGIN_HOST_WORKER_SOURCE.includes(importCall))
  vm.runInNewContext(PLUGIN_HOST_WORKER_SOURCE.replace(importCall, 'loadPlugin()'), {
    self: scope, setInterval, clearInterval, loadPlugin: () => ({ default: { activate: (value: Api) => { api = value } } }),
  })
  const deliver = (data: unknown) => (scope.onmessage as (event: unknown) => Promise<void>)({ data })
  await deliver({ type: 'activate', pluginId: 'sample', token: '123e4567-e89b-42d3-a456-426614174000', entry: 'main.js', dataTopics })
  return { api, deliver, requests: () => posted.flatMap(value => value.request ? [[value.request.method, [...value.request.args]]] : []) }
}

test('worker listeners get only their topic and nothing but the fact that it changed', async () => {
  const h = await worker(['usage', 'turns'])
  const seen: unknown[][] = []
  const stop = h.api.usage.onChange((...values) => { seen.push(['usage', ...values]) })
  h.api.turns.onChange((...values) => { seen.push(['turns', ...values]) })
  h.api.locale.onDidChange((...values) => { seen.push(['locale', ...values]) })
  await h.deliver({ type: 'data-changed', topic: 'usage', value: 'leak' })
  await h.deliver({ type: 'data-changed', topic: 'quota' })
  await h.deliver({ type: 'data-changed', topic: 'constructor' })
  await h.deliver({ type: 'locale-changed', value: 'en-US' })
  assert.deepEqual(seen, [['usage', undefined], ['locale', 'en-US']])
  stop()
  await h.deliver({ type: 'data-changed', topic: 'usage' })
  await h.deliver({ type: 'data-changed', topic: 'turns' })
  assert.deepEqual(seen.slice(2), [['turns', undefined]])
  await h.deliver({ type: 'deactivate' })
  await h.deliver({ type: 'data-changed', topic: 'turns' })
  await h.deliver({ type: 'locale-changed', value: 'zh-TW' })
  assert.equal(seen.length, 3)
})

test('subscribing without the permission or without a function fails at once', async () => {
  const { api } = await worker(['usage'])
  assert.throws(() => api.quota.onChange(() => {}), { code: 'not_permitted' })
  assert.throws(() => api.usage.onChange(invalid('x')), { code: 'invalid_request' })
  assert.throws(() => api.locale.onDidChange(invalid(null)), { code: 'invalid_request' })
})

test('an omitted cursor is sent as no argument', async () => {
  const h = await worker(['turns'])
  h.api.turns.list()
  h.api.turns.list({ epoch: 'e', after: 1 })
  assert.equal(JSON.stringify(h.requests()), JSON.stringify([['turns.list', []], ['turns.list', [{ epoch: 'e', after: 1 }]]]))
})

test('panel listeners get only their topic', () => {
  let announceData!: (value: unknown) => void
  let announceLocale!: (value: unknown) => void
  const api = createPluginPanelPublicApi({
    invoke: async () => ({ ok: true, value: null }), onMessage: () => () => {}, onThemeChange: () => () => {}, consumeUserActivation: () => true,
    onDataChange: listener => { announceData = listener; return () => {} },
    onLocaleChange: listener => { announceLocale = listener; return () => {} },
  }) as unknown as Api
  const seen: unknown[][] = []
  api.locale.onDidChange((...values) => { seen.push(['locale', ...values]) })
  announceLocale('en-US')
  api.usage.onChange((...values) => { seen.push(['usage', ...values]) })
  announceData('quota')
  announceData('usage')
  assert.deepEqual(seen, [['locale', 'en-US'], ['usage']])
})
