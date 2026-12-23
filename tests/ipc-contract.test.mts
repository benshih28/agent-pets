import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { IpcMainInvokeEvent } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'
import type { EventChannel, InvokeChannel, SendChannel } from '#shared/ipc/define.ts'
import { createRendererApi } from '#shared/ipc/renderer-api.ts'
import { broadcast, emit } from '../electron/ipc/emit.ts'
import { registerIpc, type IpcHandlers, type TrustedWindows } from '../electron/ipc/register.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { fakeBrowserWindow, fakeIpcMainInvokeEvent } from './support/fake-electron.mts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'
import { invalid } from './support/invalid.mts'

type Definition = InvokeChannel | SendChannel | EventChannel
const definitions = Object.entries(IPC).flatMap(([group, members]) =>
  Object.entries(members as Record<string, Definition>).map(([member, definition]) => ({ group, member, definition })))

/** 每個 invoke／send 都有一個記錄呼叫的 handler。 */
function recordingHandlers(calls: unknown[][]): IpcHandlers {
  const groups: Record<string, Record<string, unknown>> = {}
  for (const { group, member, definition } of definitions) {
    if (definition.kind === 'event') continue
    groups[group] ??= {}
    groups[group][member] = (context: { sender: string }, ...args: unknown[]) => { calls.push([member, context.sender, ...args]); return member }
  }
  return groups as unknown as IpcHandlers
}

test('published channel names, directions and senders never change', () => {
  const published = JSON.parse(readFileSync(new URL('./fixtures/ipc-channels.json', import.meta.url), 'utf8')) as Record<string, string[]>
  const current = Object.fromEntries(definitions.map(({ member, definition }) =>
    [member, definition.kind === 'event' ? [definition.kind, definition.channel] : [definition.kind, definition.channel, definition.sender]]))
  for (const [member, expected] of Object.entries(published)) assert.deepEqual(current[member], expected, member)
  assert.deepEqual(Object.keys(current).filter(member => !published[member]), [], 'add new channels to the fixture on purpose')
})

test('member names and channels are unique in each direction', () => {
  assert.equal(new Set(definitions.map(item => item.member)).size, definitions.length)
  const directional = [
    ...definitions.map(({ definition }) => `${definition.kind === 'event' ? 'out' : 'in'}:${definition.channel}`),
    ...Object.values(PLUGIN_IPC).map(({ kind, channel }) => `${kind === 'event' || kind === 'port' ? 'out' : 'in'}:${channel}`),
  ]
  assert.equal(new Set(directional).size, directional.length)
})

test('every channel accepts exactly the senders its contract names', t => {
  t.mock.method(console, 'warn', () => undefined)
  const { ipcMain, handlers, listeners } = createFakeIpcMain()
  const calls: unknown[][] = []
  registerIpc(ipcMain, ipcWindows, recordingHandlers(calls))
  const pet = ipcEvent('pet')
  const subframe = fakeIpcMainInvokeEvent({ sender: pet.sender, senderFrame: invalid({ url: pet.senderFrame!.url }) })
  const navigated = fakeIpcMainInvokeEvent({ sender: invalid({ mainFrame: { url: 'https://evil.example' } }) })
  const sources: Array<[string, IpcMainInvokeEvent]> = [
    ['pet', pet], ['panel', ipcEvent('panel')], ['other webContents', fakeIpcSource()], ['subframe', subframe],
    ['no frame', fakeIpcMainInvokeEvent({ sender: pet.sender, senderFrame: null })],
    ['untrusted URL', fakeIpcMainInvokeEvent({ sender: navigated.sender, senderFrame: navigated.sender.mainFrame })],
  ]
  let checked = 0
  for (const { member, definition } of definitions) {
    if (definition.kind === 'event') continue
    const listener = (definition.kind === 'invoke' ? handlers : listeners).get(definition.channel)
    assert.ok(listener, `${member} is registered`)
    for (const [name, event] of sources) {
      calls.length = 0
      const allowed = name === definition.sender || (definition.sender === 'app' && (name === 'pet' || name === 'panel'))
      if (allowed) {
        listener(event, 'payload')
        assert.deepEqual(calls, [[member, name, 'payload']], `${member} from ${name}`)
      } else {
        if (definition.kind === 'invoke') assert.throws(() => listener(event), /Unauthorized IPC sender/, `${member} from ${name}`)
        else listener(event)
        assert.deepEqual(calls, [], `${member} from ${name}`)
      }
      checked += 1
    }
  }
  assert.equal(handlers.size + listeners.size, checked / sources.length)
})

test('the page URL is checked even when the webContents belongs to a trusted window', () => {
  const event = fakeIpcSource('https://evil.example')
  const windows: TrustedWindows = {
    ...ipcWindows,
    pet: () => fakeBrowserWindow({ isDestroyed: () => false, webContents: event.sender }),
  }
  const { ipcMain, handlers } = createFakeIpcMain()
  registerIpc(ipcMain, windows, recordingHandlers([]))
  assert.throws(() => handlers.get(IPC.pets.loadPets.channel)!(event), /Unauthorized/)
})

test('a missing or destroyed window never makes a channel more permissive', () => {
  const pet = ipcEvent('pet')
  for (const panel of [null, fakeBrowserWindow({ isDestroyed: () => true, webContents: ipcEvent('panel').sender })]) {
    const { ipcMain, handlers } = createFakeIpcMain()
    registerIpc(ipcMain, { ...ipcWindows, panel: () => panel }, recordingHandlers([]))
    for (const event of [pet, ipcEvent('panel')]) {
      assert.throws(() => handlers.get(IPC.history.clearHistory.channel)!(event), /Unauthorized/)
    }
    assert.throws(() => handlers.get(IPC.pets.loadPets.channel)!(ipcEvent('panel')), /Unauthorized/)
  }
})

test('requests made before startup finishes wait, stale sends are dropped, and a failed startup still answers', async () => {
  for (const settle of ['resolve', 'reject'] as const) {
    let settleReady = () => {}
    const ready = new Promise<void>((resolve, reject) => { settleReady = settle === 'resolve' ? resolve : reject })
    const { ipcMain, handlers, listeners } = createFakeIpcMain()
    const calls: unknown[][] = []
    registerIpc(ipcMain, ipcWindows, recordingHandlers(calls), ready)
    const pending = handlers.get(IPC.pets.loadPets.channel)!(ipcEvent('pet'))
    listeners.get(IPC.petMotion.startDrag.channel)!(ipcEvent('pet'))
    assert.throws(() => handlers.get(IPC.pets.loadPets.channel)!(fakeIpcSource()), /Unauthorized/)
    await Promise.resolve()
    assert.deepEqual(calls, [])
    settleReady()
    assert.equal(await pending, 'loadPets')
    listeners.get(IPC.petMotion.startDrag.channel)!(ipcEvent('pet'))
    assert.deepEqual(calls, [['loadPets', 'pet'], ['startDrag', 'pet']])
  }
})

function rendererApi() {
  const outgoing: unknown[][] = []
  const listeners = new Map<string, (event: unknown, ...payload: unknown[]) => void>()
  const api = createRendererApi({
    invoke: async (channel, ...args) => { outgoing.push([channel, ...args]) },
    send: (channel, ...args) => { outgoing.push([channel, ...args]) },
    on: (channel, listener) => { listeners.set(channel, listener) },
    removeListener: (channel, listener) => { if (listeners.get(channel) === listener) listeners.delete(channel) },
  })
  return { api, outgoing, listeners }
}

test('renderer API arguments become the published wire payloads', () => {
  const { api, outgoing } = rendererApi()
  const cases: Array<[() => unknown, unknown[] | null]> = [
    [() => api.getHistorySummary('p', 7), ['history-summary', 'p', 7]],
    [() => api.reportShownPermission('r'), ['permission-shown', 'r']],
    [() => api.notifyDragEnd(true), ['pet-drag-end', { moved: true }]],
    [() => api.shimejiWalkStep(4), ['shimeji-walk-step', { deltaX: 4 }]],
    [() => api.shimejiWalkStep(Number.NaN), null],
    [() => api.resizeWindow(1, 2), ['pet-resize', { width: 1, height: 2 }]],
    [() => api.reportContentHeight(3), ['pet-content-height', { height: 3 }]],
    [() => api.setMousePassthrough(true), ['pet-mouse-passthrough', { ignore: true }]],
    [() => api.openPluginPanelView('p', 'f', 'c'), ['plugin-panel-view-open', 'p', { frame: 'f', content: 'c' }]],
    [() => api.setPluginPanelViewBounds(1, 'f', 'c', 'v'), ['plugin-panel-view-bounds', { openToken: 1, frame: 'f', content: 'c', viewport: 'v' }]],
    [() => api.decidePermission('r', 'deny'), ['permission-decide', { requestId: 'r', decision: 'deny' }]],
    [() => api.setProjectPetBinding('p', null), ['project-pets-bind', { projectId: 'p', petId: null }]],
    [() => api.getQuotaUsage(), ['quota-usage', false]],
    [() => api.getQuotaUsage(true), ['quota-usage', true]],
    [() => api.updateUserPanelTheme('t', invalid('d')), ['panel-theme-user-update', 't', 'd']],
    [() => api.updateUserPanelTheme('t', invalid('d'), 'n'), ['panel-theme-user-update', 't', 'd', 'n']],
    [() => api.resizePanel({ release: true }), ['panel-resize', { release: true }]],
    [() => api.resizePanel({ release: false, height: 5, width: undefined }), ['panel-resize', { height: 5 }]],
  ]
  for (const [call, expected] of cases) {
    outgoing.length = 0
    void call()
    assert.deepEqual(outgoing, expected ? [expected] : [])
  }
})

test('event payloads are normalized before callbacks and unsubscribing removes the listener', () => {
  const { api, listeners } = rendererApi()
  const received: unknown[] = []
  const collect = (value: unknown) => { received.push(value) }
  const offs = [api.onAgentStatusEvent(collect), api.onServerHealthChanged(collect), api.onPanelOpened(collect), api.onQuotaUsageUpdated(collect)]
  const push = (channel: string, payload: unknown) => listeners.get(channel)!({ sender: 'must not leak' }, payload)
  push('agent-status-event', ['a', 'b'])
  push('agent-status-event', 'c')
  push('server-health-changed', { servers: 'x' })
  push('server-health-changed', { servers: [] })
  push('panel-opened', { restore: 'yes' })
  push('panel-opened', { restore: true })
  push('quota-usage-updated', 'usage')
  assert.deepEqual(received, ['a', 'b', 'c', { servers: [] }, { restore: false }, { restore: true }, 'usage'])
  offs.forEach(off => off())
  assert.equal(listeners.size, 0)
})

test('emit and broadcast skip missing and destroyed windows', () => {
  const sent: unknown[][] = []
  const window = (destroyed: boolean) => ({ isDestroyed: () => destroyed, webContents: { send: (...args: unknown[]) => { sent.push(args) } } })
  emit(null, IPC.history.onHistoryUpdated)
  broadcast([window(false), null, window(true), window(false)], IPC.pluginFeed.onPluginFeedUnreadCount, 3)
  assert.deepEqual(sent, [['plugin-feed-unread-count', 3], ['plugin-feed-unread-count', 3]])
})
