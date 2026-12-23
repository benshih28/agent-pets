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
  workerApi: unknown
  panelApi: unknown
  manifests: Record<string, unknown>
  data: { files: Record<string, unknown>; view: unknown }
}
const modules = await loadPluginModules(path.dirname(testRoot))
const current = await recordPluginContract(modules, fixtureRoot)

test('plugin code sees the same worker API, requests and events as in the released version', () => {
  assert.deepEqual(current.workerApi, released.workerApi)
})

test('plugin panels see the same page API as in the released version', () => {
  assert.deepEqual(current.panelApi, released.panelApi)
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
