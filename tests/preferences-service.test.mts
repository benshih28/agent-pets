import assert from 'node:assert/strict'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { DesktopVisibilityCapabilities } from '#shared/types/desktop-visibility.ts'
import { DesktopPreferencesStore } from '../electron/desktop-preferences.ts'
import { createPreferencesService } from '../electron/main/preferences-service.ts'
import { tempDirectory } from './support/temp-dir.mts'

const LONGEST_TIMER_MS = 2_147_483_647

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const directory = tempDirectory(t, 'preferences-service-')
  const log: string[] = []
  let capabilities: DesktopVisibilityCapabilities = {
    captureExclusion: { supported: true, mode: 'system' },
    fullscreenAutoHide: { supported: false, mode: 'unsupported' },
  }
  const service = createPreferencesService({
    openStore: initial => {
      log.push('open')
      return new DesktopPreferencesStore(join(directory, 'p.json'), { supported: false, getStatus: () => 'unsupported', setLaunchAtStartup: () => 'unsupported' }, initial)
    },
    capabilities: () => capabilities,
    setLocale: locale => { log.push(`locale:${locale}`) },
    onUpdated: (previous, next) => { log.push(`updated:${previous.dndEnabled}->${next.dndEnabled}`) },
    onCapabilitiesChanged: () => { log.push('capabilities') },
    onDndExpired: () => { log.push('expired'); return () => { log.push('announce') } },
  })
  t.after(() => service.dispose())
  return { service, log, setFullscreen: () => { capabilities = { ...capabilities, fullscreenAutoHide: { supported: true, mode: 'windows-native' } } } }
}

test('defaults are served before the store opens, but nothing can be changed yet', t => {
  const { service, log } = setup(t)
  assert.equal(service.current().locale, 'zh-TW')
  assert.equal(service.syncCapabilities(), null)
  assert.throws(() => service.update({ dndEnabled: true }), /not ready/)
  service.start()
  service.start()
  assert.equal(log.filter(entry => entry === 'open').length, 1)
})

test('defaults before and after opening agree on every setting', t => {
  const { service } = setup(t)
  const before = service.current()
  service.start()
  assert.deepEqual({ ...service.current(), launchAtStartupStatus: null }, { ...before, launchAtStartupStatus: null })
})

test('timed do-not-disturb ends by itself; the summary is announced after it is off', t => {
  const { service, log } = setup(t)
  service.start()
  service.update({ dndEnabled: true, dndUntil: 61_000 })
  log.length = 0
  t.mock.timers.tick(59_999)
  assert.equal(service.current().dndEnabled, true)
  assert.deepEqual(log, [])
  t.mock.timers.tick(101)
  assert.equal(service.current().dndEnabled, false)
  assert.deepEqual(log, ['expired', 'locale:zh-TW', 'updated:true->false', 'announce'])
})

test('changing or ending do-not-disturb, or quitting, cancels the earlier timer', t => {
  const { service, log } = setup(t)
  service.start()
  service.update({ dndEnabled: true, dndUntil: 61_000 })
  service.update({ dndEnabled: true, dndUntil: null })
  t.mock.timers.tick(120_000)
  assert.equal(service.current().dndEnabled, true)
  service.update({ dndEnabled: true, dndUntil: 200_000 })
  service.dispose()
  t.mock.timers.tick(LONGEST_TIMER_MS)
  assert.ok(!log.includes('expired'))
})

test('a capability change is saved and announced once', t => {
  const { service, log, setFullscreen } = setup(t)
  service.start()
  service.syncCapabilities()
  assert.ok(!log.includes('capabilities'))
  setFullscreen()
  assert.equal(service.syncCapabilities()?.visibilityCapabilities.fullscreenAutoHide.supported, true)
  service.syncCapabilities()
  assert.equal(log.filter(entry => entry === 'capabilities').length, 1)
})

test('effects run for a change from any entry point, and only for a change', t => {
  const { service, log } = setup(t)
  service.start()
  log.length = 0
  assert.equal(service.adoptLegacySound(true).soundEnabled, true)
  assert.deepEqual(log, ['locale:zh-TW', 'updated:false->false'])

  log.length = 0
  assert.equal(service.adoptLegacySound(false).soundEnabled, true)
  service.update({ soundEnabled: true })
  service.update({})
  assert.deepEqual(log, [])

  service.update({ soundEnabled: false })
  assert.deepEqual(log, ['locale:zh-TW', 'updated:false->false'])
})

test('a legacy sound value equal to the default is saved without running effects', t => {
  const { service, log } = setup(t)
  service.start()
  log.length = 0
  assert.equal(service.adoptLegacySound(false).soundEnabled, false)
  assert.equal(service.adoptLegacySound(true).soundEnabled, false)
  assert.deepEqual(log, [])
})
