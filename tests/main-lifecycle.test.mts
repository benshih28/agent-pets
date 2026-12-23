import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { closeSteps, runTeardown, startupSteps, stopSteps, type NamedStep, type StartupHooks } from '../electron/main/lifecycle.ts'
import type { MainServices } from '../electron/main/services.ts'
import { createStartupRunner } from '../electron/main/startup-runner.ts'
import { blockLines } from './support/source-blocks.mts'

/** 任何服務的任何方法都存在，呼叫只留下「服務.方法」；步驟清單只負責轉接，不需要真的服務。 */
function recordedServices(): { services: MainServices; calls: string[] } {
  const calls: string[] = []
  const service = (name: string): object => new Proxy({}, {
    get: (_target, method) => () => { calls.push(`${name}.${String(method)}`) },
  })
  const services = new Proxy({}, { get: (_target, name) => service(String(name)) }) as MainServices
  return { services, calls }
}

// 新增一個帶 dispose 的服務卻沒列在這裡會編譯失敗；列了卻沒排進 stopSteps 則下面的測試失敗。
type DisposableService = {
  [Name in keyof MainServices]: MainServices[Name] extends { dispose(): void } ? Name : never
}[keyof MainServices]
type ClosableService = {
  [Name in keyof MainServices]: MainServices[Name] extends { close(): void } ? Name : never
}[keyof MainServices]
const DISPOSABLE: Record<DisposableService, true> = {
  plugins: true, pluginSignals: true, visibility: true, presence: true, pluginCatalog: true, appUpdate: true, growth: true, history: true,
  projectRouting: true, motion: true, placement: true, geometry: true, preferences: true,
}
const CLOSABLE: Record<ClosableService, true> = { permission: true, desktopShell: true, presentation: true, events: true }

const run = (steps: readonly NamedStep[]) => runTeardown(steps, (message, error) => { throw new Error(message, { cause: error }) })

test('startup steps run in the established order and only IPC registration is critical', () => {
  const steps = startupSteps(recordedServices().services, {
    electron: { protocol: {}, powerMonitor: {}, screen: {} } as StartupHooks['electron'],
    refreshIntegrations: () => '',
    registerIpc: () => undefined,
    afterServices: () => undefined,
  })
  assert.deepEqual(steps.map(step => step.name), [
    'integration-scripts',
    'project-routing',
    'tokens',
    'protocol',
    'windows-fullscreen',
    'desktop',
    'ipc',
    'pet-window',
    'plugins',
    'fullscreen-targets',
    'power-monitor',
    'presentation',
    'plugin-host',
    'display-events',
    'permission',
    'progression',
    'achievements',
    'history',
    'event-server',
    'services-ready',
    'panel-window',
  ])
  assert.deepEqual(steps.filter(step => step.critical).map(step => step.name), ['ipc'])
})

test('teardown releases services in the established order', () => {
  const { services, calls } = recordedServices()
  run(stopSteps(services))
  assert.deepEqual(calls, [
    'pluginSignals.dispose',
    'plugins.dispose',
    'visibility.dispose',
    'presence.dispose',
    'pluginCatalog.dispose',
    'appUpdate.dispose',
    'presentation.clear',
    'permission.shutdown',
    'growth.dispose',
    'history.dispose',
    'projectRouting.dispose',
    'motion.dispose',
    'placement.dispose',
    'geometry.dispose',
    'preferences.dispose',
  ])
})

test('will-quit closes servers and native surfaces in the established order', () => {
  const { services, calls } = recordedServices()
  run(closeSteps(services))
  assert.deepEqual(calls, ['permission.close', 'desktopShell.close', 'presentation.close', 'events.close'])
})

test('every service that can be disposed or closed is released at quit', () => {
  const { services, calls } = recordedServices()
  run([...stopSteps(services), ...closeSteps(services)])
  for (const name of Object.keys(DISPOSABLE)) assert.ok(calls.includes(`${name}.dispose`), name)
  for (const name of Object.keys(CLOSABLE)) assert.ok(calls.includes(`${name}.close`), name)
})

test('a service that fails to close does not keep the later ones open', () => {
  const calls: string[] = []
  const errors: string[] = []
  runTeardown([
    { name: 'first', run: () => { throw new Error('boom') } },
    { name: 'second', run: () => { calls.push('second') } },
  ], (message, error) => { errors.push(`${message}: ${(error as Error).message}`) })
  assert.deepEqual(calls, ['second'])
  assert.deepEqual(errors, ['Closing first failed: boom'])
})

test('a failed startup step is reported and skipped, a critical one aborts', async () => {
  const calls: string[] = []
  const logs: string[] = []
  const runner = createStartupRunner((_level, message) => { logs.push(message) })
  await runner.run([
    { name: 'broken', run: () => { throw new Error('x') } },
    { name: 'async', run: async () => { calls.push('async') } },
  ])
  assert.deepEqual(calls, ['async'])
  assert.deepEqual(runner.report().map(({ name, ok }) => [name, ok]), [['broken', false], ['async', true]])
  assert.deepEqual(logs, ['startup step "broken" failed: x'])
  for (const { startMs, durationMs } of runner.report()) assert.ok(Number.isFinite(startMs) && Number.isFinite(durationMs))
  await assert.rejects(runner.run([
    { name: 'critical', critical: true, run: () => { throw new Error('no ipc') } },
    { name: 'never', run: () => { calls.push('never') } },
  ]), /no ipc/)
  assert.deepEqual(runner.report().map(({ name, ok }) => [name, ok]).at(-1), ['critical', false])
  assert.deepEqual(calls, ['async'])
})

test('a recovered renderer receives every main-owned state again', () => {
  assert.deepEqual(blockLines(readFileSync('electron/main/services.ts', 'utf8'), /function resyncRenderers\(\): void \{/), [
    'placement.broadcastMode()',
    'broadcastPowerSave()',
    'const suite = plugins.suite()',
    'broadcasts.plugins.badges(suite?.badges.list() ?? [])',
    'broadcasts.plugins.unreadCount(suite?.feed.unreadCount() ?? 0)',
    'growth.broadcastProgression()',
    'growth.broadcastAchievements()',
    'historyBroadcast.updated()',
    'permission.scheduleSync()',
    'broadcasts.preferences(preferences.current())',
  ])
})
