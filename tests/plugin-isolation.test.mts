import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isolatePluginContents, PLUGIN_WEB_PREFERENCES, PluginSessionIsolation, type CancelableEvent, type PluginSession,
} from '../electron/plugin-isolation.ts'
import { fakeProxiedSession } from './support/fake-proxied-session.mts'

function fakeSession(setProxy: PluginSession['setProxy'] = async () => {}) {
  const calls: string[] = []
  const handlers: {
    permission?: Parameters<PluginSession['setPermissionRequestHandler']>[0]
    check?: Parameters<PluginSession['setPermissionCheckHandler']>[0]
    download?: (event: CancelableEvent) => void
    request?: Parameters<PluginSession['webRequest']['onBeforeRequest']>[1]
  } = {}
  const session: PluginSession = {
    ...fakeProxiedSession(async config => { calls.push(`proxy:${config.mode}:${config.proxyBypassRules}`); await setProxy(config) }),
    protocol: { handle: scheme => { calls.push(`protocol:${scheme}`) } },
    setPermissionRequestHandler: handler => { handlers.permission = handler },
    setPermissionCheckHandler: handler => { handlers.check = handler },
    on: (event, listener) => { calls.push(event); handlers.download = listener },
    webRequest: { onBeforeRequest: (filter, listener) => { calls.push(...filter.urls); handlers.request = listener } },
  }
  return { session, calls, handlers }
}

const serve = () => new Response('')

test('a plugin session is proxied first, then denies permissions, downloads and unlisted requests', async () => {
  const { session, calls, handlers } = fakeSession()
  await new PluginSessionIsolation().isolate('p', () => session, { serve, allows: (url, method) => url === 'ok' && method === 'GET' })
  assert.deepEqual(calls, ['proxy:fixed_servers:<-loopback>', 'protocol:agent-pets', 'will-download', '<all_urls>'])
  handlers.permission!(null, 'geolocation', allowed => assert.equal(allowed, false))
  assert.equal(handlers.check!(), false)
  let prevented = false
  handlers.download!({ preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  const cancelled = (url: string, method?: string) => {
    let result: boolean | undefined
    handlers.request!({ url, method }, ({ cancel }) => { result = cancel })
    return result
  }
  assert.deepEqual([cancelled('ok'), cancelled('ok', 'POST'), cancelled('other')], [false, true, true])
})

test('nothing is served until the proxy is in effect, and never when it does not take effect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flush = async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve() }
  for (const takesEffect of [true, false]) {
    const { session, calls } = fakeSession()
    const { resolveProxy } = session
    session.resolveProxy = async () => 'DIRECT'
    let outcome = 'waiting'
    new PluginSessionIsolation().isolate('p', () => session, { serve, allows: () => true }).then(() => { outcome = 'ready' }, () => { outcome = 'refused' })
    await flush()
    assert.deepEqual([outcome, calls], ['waiting', ['proxy:fixed_servers:<-loopback>']])
    if (takesEffect) session.resolveProxy = resolveProxy
    for (let tick = 0; tick < 501; tick += 1) { t.mock.timers.tick(10); await flush() }
    assert.deepEqual([outcome, calls.includes('protocol:agent-pets')], takesEffect ? ['ready', true] : ['refused', false])
  }
})

test('each partition is configured once; only a failure before registration may be retried', async () => {
  const isolation = new PluginSessionIsolation()
  let failures = 1
  let created = 0
  const { session, calls } = fakeSession(async () => { if (failures-- > 0) throw new Error('proxy') })
  const run = () => isolation.isolate('p', () => { created += 1; return session }, { serve, allows: () => true })
  await assert.rejects(run(), /proxy/)
  await Promise.all([run(), run()])
  await run()
  assert.equal(created, 2)
  assert.equal(calls.filter(call => call === 'protocol:agent-pets').length, 1)

  const broken = fakeSession().session
  broken.protocol.handle = () => { created += 1; throw new Error('already registered') }
  const runBroken = () => isolation.isolate('q', () => broken, { serve, allows: () => true })
  await assert.rejects(runBroken(), /already registered/)
  await assert.rejects(runBroken(), /already registered/)
  assert.equal(created, 3)
})

test('plugin pages cannot navigate, open windows, embed webviews or use direct UDP', () => {
  const listeners = new Map<string, (event: CancelableEvent) => void>()
  let policy = ''
  let open: (() => { action: string }) | undefined
  isolatePluginContents({
    setWebRTCIPHandlingPolicy: value => { policy = value },
    setWindowOpenHandler: handler => { open = handler },
    on: (event: string, listener: (event: CancelableEvent) => void) => { listeners.set(event, listener) },
  })
  assert.equal(policy, 'disable_non_proxied_udp')
  assert.deepEqual(open!(), { action: 'deny' })
  assert.deepEqual([...listeners.keys()], ['will-navigate', 'will-redirect', 'will-attach-webview'])
  for (const listener of listeners.values()) {
    let prevented = false
    listener({ preventDefault: () => { prevented = true } })
    assert.equal(prevented, true)
  }
  assert.deepEqual(PLUGIN_WEB_PREFERENCES, { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, webSecurity: true })
  assert.ok(Object.isFrozen(PLUGIN_WEB_PREFERENCES))
})
