import assert from 'node:assert/strict'
import * as path from 'node:path'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createHistoryIpc } from '../electron/ipc/history.ts'
import type { HistoryStore } from '../electron/history.ts'
import type { HistoryDailyStat, HistoryExport, HistorySummary } from '#shared/types/history.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { fakeService } from './support/fake-service.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

const exportedDay: HistoryDailyStat = {
  localDate: '2026-08-13', sessionsCompleted: 1, sessionsFailed: 0, activeMs: 120000,
  tokenInput: 5, tokenOutput: 6, tokenCacheRead: 7, tokenCacheWrite: 8, tokenQuality: 'exact',
}
const emptyDay: HistoryDailyStat = { ...exportedDay, sessionsCompleted: 0, activeMs: 0, tokenInput: 0, tokenOutput: 0, tokenCacheRead: 0, tokenCacheWrite: 0, tokenQuality: 'none' }

function summaryFixture(projectId: string | undefined, rangeDays: number, days: HistoryDailyStat[] = []): HistorySummary {
  return {
    schemaVersion: 1, generatedAt: 0, petId: 'sample-pet', ...(projectId === undefined ? {} : { projectId }),
    retentionDays: 90, rangeDays, localDate: '2026-08-13', days, totals: emptyDay, previousTotals: emptyDay,
    agents: [], models: [], usageBlocks: [], tokenQuality: 'none', tokenTrackingSince: 0, quota: null,
  }
}

function createHistoryIpcHarness() {
  const { ipcMain, handlers } = createFakeIpcMain()
  const panelWindow = fakeBrowserWindow()
  const records = { dialogs: [] as Array<unknown>, broadcasts: 0, cleared: 0, refreshes: 0, writes: [] as Array<{ path: string; value: unknown }>, reveals: [] as string[], sessionQueries: [] as Array<{ petId: string; query: unknown }>, detailIds: [] as string[] }
  let dialogResult: { canceled: boolean; filePath?: string } = { canceled: true }
  const historyStore = {
    clear() {},
    listSessions: (petId: string, query: unknown) => {
      records.sessionQueries.push({ petId, query })
      return { items: [], nextCursor: null }
    },
    getSessionDetail: (petId: string, id: string) => {
      records.detailIds.push(`${petId}/${id}`)
      return null
    },
    getUsageBlocks: () => [{ adapterId: 'codex', startAt: 1, endAt: 2, firstActivityAt: 1, lastActivityAt: 1, tokenInput: 1, tokenOutput: 0, tokenCacheRead: 0, tokenCacheWrite: 0, records: 1 }],
    getExport: (_petId: string, projectId?: string, rangeDays = 7): HistoryExport => ({
      schemaVersion: 1, exportedAt: 0, summary: summaryFixture(projectId, rangeDays, [exportedDay]),
    }),
  } satisfies Pick<HistoryStore, 'clear' | 'listSessions' | 'getSessionDetail' | 'getUsageBlocks' | 'getExport'>

  registerIpc(ipcMain, ipcWindows, { history: createHistoryIpc({
    getPanelWindow: () => panelWindow,
    getHistoryStore: () => fakeService<HistoryStore>(historyStore),
    refreshLocalUsage: async () => { records.refreshes += 1 },
    currentHistorySummary: (projectId, rangeDays = 7) => summaryFixture(projectId, rangeDays),
    broadcastHistoryUpdated: () => { records.broadcasts += 1 },
    documentsPath: () => 'test-documents',
    showSaveDialog: async (window: unknown, options: unknown) => {
      records.dialogs.push({ dialogWindow: window, options })
      return dialogResult
    },
    writeJsonAtomic: (filePath: string, value: unknown) => records.writes.push({ path: filePath, value }),
    writeTextFile: (filePath: string, text: string) => records.writes.push({ path: filePath, value: text }),
    revealPath: (filePath: string) => records.reveals.push(filePath),
    activePetId: () => 'sample-pet',
    onHistoryCleared: () => { records.cleared += 1 },
    growthExport: petId => ({ petId }),
  }) })

  return {
    handlers,
    panelWindow,
    records,
    setDialogResult(value: { canceled: boolean; filePath?: string }) { dialogResult = value },
  }
}

test('history IPC registration uses injected services and preserves handler behavior', async () => {
  const harness = createHistoryIpcHarness()
  const invoke = (channel: string, ...args: unknown[]) => harness.handlers.get(channel)?.(trustedIpcEvent(channel), ...args)

  assert.deepEqual([...harness.handlers.keys()], [
    IPC.history.getHistorySummary.channel,
    IPC.history.getUsageBlocks.channel,
    IPC.history.listHistorySessions.channel,
    IPC.history.getHistorySessionDetail.channel,
    IPC.history.clearHistory.channel,
    IPC.history.exportHistory.channel,
    IPC.history.revealHistoryExport.channel,
  ])
  assert.deepEqual(await invoke(IPC.history.getHistorySummary.channel, 'project-a'), summaryFixture('project-a', 7))
  assert.deepEqual(await invoke(IPC.history.getHistorySummary.channel, 7), summaryFixture(undefined, 7))
  assert.equal(harness.records.refreshes, 2)

  assert.deepEqual(await invoke(IPC.history.clearHistory.channel), { ok: true })
  assert.equal(harness.records.broadcasts, 1)
  assert.equal(harness.records.cleared, 1)

  assert.deepEqual(await invoke(IPC.history.exportHistory.channel), { ok: false, error: 'cancelled' })
  assert.equal(harness.records.writes.length, 0)
  harness.setDialogResult({ canceled: false, filePath: 'test-documents/history.json' })
  assert.deepEqual(await invoke(IPC.history.exportHistory.channel), { ok: true, path: 'test-documents/history.json' })
  assert.equal(harness.records.writes.length, 1)
  assert.equal(harness.records.writes[0].path, 'test-documents/history.json')
  assert.equal(harness.records.refreshes, 4)
})

test('history summary range is limited to the supported 7/30/90 windows', async () => {
  const harness = createHistoryIpcHarness()
  const invoke = (...args: unknown[]) => harness.handlers.get(IPC.history.getHistorySummary.channel)?.(ipcEvent('panel'), ...args) as Promise<{ rangeDays: number }>
  assert.equal((await invoke(undefined, 30)).rangeDays, 30)
  assert.equal((await invoke(undefined, 90)).rangeDays, 90)
  assert.equal((await invoke(undefined, 365)).rangeDays, 7)
  assert.equal((await invoke(undefined, '30')).rangeDays, 7)
})

test('export honours format/range, names files by local date and only reveals what it exported', async () => {
  const harness = createHistoryIpcHarness()
  const invoke = (channel: string, ...args: unknown[]) => harness.handlers.get(channel)?.(trustedIpcEvent(channel), ...args) as Promise<unknown>
  assert.equal(await invoke(IPC.history.revealHistoryExport.channel), false)
  harness.setDialogResult({ canceled: false, filePath: 'out/history.csv' })
  assert.deepEqual(await invoke(IPC.history.exportHistory.channel, { format: 'csv', rangeDays: 30, projectId: 'a'.repeat(32) }), { ok: true, path: 'out/history.csv' })
  const csv = harness.records.writes.at(-1)!.value as string
  assert.equal(csv.split('\n')[0], 'date,sessions_completed,sessions_failed,active_minutes,tokens_input_fresh,tokens_output,tokens_cache_read,tokens_cache_write')
  assert.equal(csv.split('\n')[1], '2026-08-13,1,0,2,5,6,7,8')
  const saveCall = harness.records.dialogs.find(entry => (entry as { options?: unknown }).options) as { options: { defaultPath: string; filters: Array<{ extensions: string[] }> } }
  assert.equal(saveCall.options.defaultPath, path.join('test-documents', 'agent-pets-history-30d-aaaaaaaa-2026-08-13.csv'))
  assert.deepEqual(saveCall.options.filters[0].extensions, ['csv'])
  assert.equal(await invoke(IPC.history.revealHistoryExport.channel), true)
  assert.deepEqual(harness.records.reveals, ['out/history.csv'])
  assert.deepEqual(await invoke(IPC.history.exportHistory.channel, { format: 'exe', rangeDays: 5, projectId: '../x' }), { ok: true, path: 'out/history.csv' })
})

test('usage blocks IPC is sender-checked, takes no input and never starts a log scan', async () => {
  const harness = createHistoryIpcHarness()
  const handler = harness.handlers.get(IPC.history.getUsageBlocks.channel)!
  const event = ipcEvent('panel')
  const blocks = await handler(event, '../../etc', 999) as Array<{ adapterId: string }>
  assert.deepEqual(blocks.map(block => block.adapterId), ['codex'])
  assert.equal(harness.records.refreshes, 0)
  assert.throws(() => handler(ipcEvent('pet')), /Unauthorized/)
})

test('session list IPC is sender-checked, normalises every field and never scans logs', async () => {
  const harness = createHistoryIpcHarness()
  const list = harness.handlers.get(IPC.history.listHistorySessions.channel)!
  assert.deepEqual(await list(ipcEvent('panel'), {
    projectId: '../../etc',
    adapterId: 'codex; DROP TABLE sessions',
    outcome: 'pwned',
    search: `${'x'.repeat(200)}\u0000`,
    limit: 10_000,
    from: Number.NaN,
    to: 'tomorrow',
    cursor: { lastSeenAt: 5, id: "' OR 1=1 --" },
    extra: { nested: true },
  }), { items: [], nextCursor: null })
  const { petId, query } = harness.records.sessionQueries[0]!
  assert.equal(petId, 'sample-pet')
  assert.deepEqual(Object.keys(query as object).sort(), ['limit', 'search'])
  assert.equal((query as { limit: number }).limit, 50)
  assert.equal((query as { search: string }).search.length, 64)
  await list(ipcEvent('panel'), 'not an object')
  assert.deepEqual(harness.records.sessionQueries[1]!.query, { limit: 30 })
  assert.equal(harness.records.refreshes, 0)
})

test('session detail IPC only forwards well-formed session ids', async () => {
  const harness = createHistoryIpcHarness()
  const detail = harness.handlers.get(IPC.history.getHistorySessionDetail.channel)!
  assert.equal(await detail(ipcEvent('panel'), 42), null)
  assert.equal(await detail(ipcEvent('panel'), 'codex:codex:not-a-hash'), null)
  assert.equal(await detail(ipcEvent('panel'), `codex:codex:${'a'.repeat(24)}\n`), null)
  assert.equal(await detail(ipcEvent('panel'), `codex:codex:${'a'.repeat(24)}`), null)
  assert.deepEqual(harness.records.detailIds, [`sample-pet/codex:codex:${'a'.repeat(24)}`])
})
