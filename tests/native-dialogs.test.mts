import assert from 'node:assert/strict'
import test from 'node:test'
import { createNativeDialogs } from '../electron/main/native-dialogs.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { fakeService } from './support/fake-service.mts'

type Dialog = Parameters<typeof createNativeDialogs>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fixture() {
  const calls: Array<{ kind: string; parent: unknown; options: unknown }> = []
  const pending: Array<ReturnType<typeof deferred<unknown>>> = []
  const show = (kind: string) => (...args: unknown[]) => {
    const [first, second] = args
    const parented = args.length === 2
    calls.push({ kind, parent: parented ? first : null, options: parented ? second : first })
    const next = deferred<unknown>()
    pending.push(next)
    return next.promise
  }
  const dialog = fakeService<Dialog>({
    showMessageBox: show('message'),
    showOpenDialog: show('open'),
    showSaveDialog: show('save'),
  })
  return { nativeDialogs: createNativeDialogs(dialog), calls, pending }
}

test('isOpen is true while a dialog is pending and false after it resolves', async () => {
  const { nativeDialogs, pending } = fixture()
  assert.equal(nativeDialogs.isOpen(), false)
  const result = nativeDialogs.showOpenDialog(null, { properties: ['openFile'] })
  assert.equal(nativeDialogs.isOpen(), true)
  pending[0]!.resolve({ canceled: true, filePaths: [] })
  assert.deepEqual(await result, { canceled: true, filePaths: [] })
  assert.equal(nativeDialogs.isOpen(), false)
})

test('isOpen is already true synchronously right after calling show', () => {
  const { nativeDialogs } = fixture()
  void nativeDialogs.showSaveDialog(null, {})
  assert.equal(nativeDialogs.isOpen(), true)
})

test('a live parent uses the parented overload of each dialog kind', async () => {
  const { nativeDialogs, calls, pending } = fixture()
  const parent = fakeBrowserWindow({ isDestroyed: () => false })
  const options = { title: 'x' }
  const shown = [
    nativeDialogs.showMessageBox(parent, { message: 'm' }),
    nativeDialogs.showOpenDialog(parent, options),
    nativeDialogs.showSaveDialog(parent, options),
  ]
  assert.deepEqual(calls.map(call => [call.kind, call.parent === parent]), [['message', true], ['open', true], ['save', true]])
  for (const next of pending) next.resolve({})
  await Promise.all(shown)
})

test('missing or destroyed parents use the unparented overload', async () => {
  const { nativeDialogs, calls, pending } = fixture()
  const destroyed = fakeBrowserWindow({ isDestroyed: () => true })
  const options = { title: 'x' }
  const shown = [
    nativeDialogs.showMessageBox(undefined, { message: 'm' }),
    nativeDialogs.showOpenDialog(null, options),
    nativeDialogs.showSaveDialog(destroyed, options),
  ]
  assert.deepEqual(calls.map(call => [call.kind, call.parent]), [['message', null], ['open', null], ['save', null]])
  assert.deepEqual(calls.map(call => call.options), [{ message: 'm' }, options, options])
  for (const next of pending) next.resolve({})
  await Promise.all(shown)
})

test('overlapping dialogs keep isOpen true until the last one closes', async () => {
  const { nativeDialogs, pending } = fixture()
  const first = nativeDialogs.showMessageBox(null, { message: 'a' })
  const second = nativeDialogs.showOpenDialog(null, {})
  pending[0]!.resolve({ response: 0 })
  await first
  assert.equal(nativeDialogs.isOpen(), true)
  pending[1]!.resolve({ canceled: true, filePaths: [] })
  await second
  assert.equal(nativeDialogs.isOpen(), false)
})

test('a rejecting dialog releases isOpen and propagates the rejection', async () => {
  const { nativeDialogs, pending } = fixture()
  const result = nativeDialogs.showOpenDialog(null, {})
  assert.equal(nativeDialogs.isOpen(), true)
  const failure = new Error('native dialog failed')
  pending[0]!.reject(failure)
  await assert.rejects(result, failure)
  assert.equal(nativeDialogs.isOpen(), false)
})
