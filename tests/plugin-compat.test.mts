// 已安裝的插件只依賴這三件事：API 的呼叫方式、manifest 的解讀、磁碟上的資料格式。
// 黃金檔由已發行的 1.15.0 原始碼經 support/plugin-compat.mts 產生；不相符代表既有插件會壞，不能重產黃金檔來過關。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadPluginModules, readPluginData, recordPluginContract, writePluginData } from './support/plugin-compat.mts'

const testRoot = path.dirname(fileURLToPath(import.meta.url))
const fixtureRoot = path.join(testRoot, 'fixtures', 'plugins')
const released = JSON.parse(fs.readFileSync(path.join(testRoot, 'fixtures', 'plugin-compat-1.15.0.json'), 'utf8')) as {
  workerApi: { calls: Record<string, unknown> }
  panelApi: Record<string, unknown>
  manifests: Record<string, unknown>
  data: { files: Record<string, unknown>; view: unknown }
}
const modules = await loadPluginModules(path.dirname(testRoot))
const current = await recordPluginContract(modules, fixtureRoot)

/** 發行後新增的 API。新成員不影響舊插件，但要明確列出，才不會不小心多開或改掉已發行的成員。 */
const ADDED_MEMBERS: readonly string[] = [
  'usage.list', 'usage.onChange', 'quota.get', 'quota.onChange', 'turns.list', 'turns.onChange', 'skills.list', 'locale.get', 'locale.onDidChange',
]

function releasedMembers(members: Record<string, unknown>): Record<string, unknown> {
  for (const name of ADDED_MEMBERS) assert.ok(Object.hasOwn(members, name), `${name} is listed as added but missing`)
  return Object.fromEntries(Object.entries(members).filter(([name]) => !ADDED_MEMBERS.includes(name)))
}

test('plugin code sees the same worker API, requests and events as in the released version', () => {
  const { calls, ...rest } = current.workerApi as typeof released.workerApi
  assert.deepEqual({ ...rest, calls: releasedMembers(calls) }, released.workerApi)
})

test('plugin panels see the same page API as in the released version', () => {
  assert.deepEqual(releasedMembers(current.panelApi as typeof released.panelApi), released.panelApi)
})

test('every manifest the released version accepted is read the same way', () => {
  for (const [pluginId, expected] of Object.entries(released.manifests)) assert.deepEqual(current.manifests[pluginId], expected, pluginId)
})

test('data written by the released version is read back unchanged', () => {
  assert.deepEqual(readPluginData(modules, released.data.files), released.data.view)
})

test('plugin data files keep the released names and format, so going back a version still works', () => {
  assert.deepEqual(writePluginData(modules, fixtureRoot), released.data.files)
})
