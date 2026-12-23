import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindow } from 'electron'
import { createPathPicker } from '../electron/ipc/path-picker.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'

const window = fakeBrowserWindow({ isDestroyed: () => false })

function picker(options: { owner?: BrowserWindow | null; open?: boolean; canceled?: boolean; paths?: string[]; error?: Error } = {}) {
  let shown = 0
  const answer = async () => {
    shown += 1
    if (options.error) throw options.error
    return { canceled: options.canceled ?? false, filePaths: options.paths ?? ['/a'], filePath: options.paths?.[0] ?? '/a' }
  }
  return { paths: createPathPicker({ isOpen: () => options.open ?? false, showOpenDialog: answer, showSaveDialog: answer }, () => options.owner === undefined ? window : options.owner), shown: () => shown }
}

test('path picker reports every outcome the same way for open and save', async () => {
  const error = new Error('no dialog')
  for (const kind of ['open', 'save'] as const) {
    assert.deepEqual(await picker().paths[kind]({}), { status: 'picked', path: '/a' })
    assert.deepEqual(await picker({ canceled: true }).paths[kind]({}), { status: 'cancelled' })
    assert.deepEqual(await picker({ error }).paths[kind]({}), { status: 'failed', error })
  }
  assert.deepEqual(await picker({ paths: [] }).paths.open({}), { status: 'cancelled' })
})

test('path picker never shows a dialog without a live window or while another one is open', async () => {
  const destroyed = fakeBrowserWindow({ isDestroyed: () => true })
  for (const owner of [null, destroyed]) {
    const closed = picker({ owner })
    assert.deepEqual(await closed.paths.open({}), { status: 'no_window' })
    assert.equal(closed.shown(), 0)
  }
  const busy = picker({ open: true })
  assert.deepEqual(await busy.paths.open({}), { status: 'busy' })
  assert.equal(busy.shown(), 0)
})
