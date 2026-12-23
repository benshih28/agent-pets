import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parsePermissionUnit } from '../src/utils/plugin-permissions.ts'

const read = (file: string): Record<string, string> => JSON.parse(readFileSync(new URL(`../shared/locales/${file}`, import.meta.url), 'utf8')) as Record<string, string>

test('consent copy for localPorts matches the approved wording in both locales', () => {
  const zh = read('zh-TW.json')
  const en = read('en-US.json')
  assert.equal(zh.pluginPermissionLocalPortsList, '列出本機正在監聽的連接埠與程式名稱')
  assert.equal(zh.pluginPermissionLocalPortsOpen, '在瀏覽器開啟本機正在執行的服務（只開首頁）')
  assert.equal(zh.pluginPermissionLocalPortsTerminate, '結束占用連接埠的程式（每次都會再向你確認）')
  assert.ok(en.pluginPermissionLocalPortsList && en.pluginPermissionLocalPortsOpen && en.pluginPermissionLocalPortsTerminate)
  const zhHints = read('plugins/zh-TW.json')
  const enHints = read('plugins/en-US.json')
  for (const key of ['plugins.hintLocalPortsList', 'plugins.hintLocalPortsOpen', 'plugins.hintLocalPortsTerminate', 'plugins.ackReasonTerminate']) assert.ok(zhHints[key] && enHints[key], key)
})

test('localPorts units are classified as known, list and terminate as high risk and openInBrowser as medium risk', () => {
  assert.deepEqual([parsePermissionUnit('localPorts:list').risk, parsePermissionUnit('localPorts:list').known], ['high', true])
  assert.deepEqual([parsePermissionUnit('localPorts:openInBrowser').risk, parsePermissionUnit('localPorts:openInBrowser').known], ['medium', true])
  assert.deepEqual([parsePermissionUnit('localPorts:terminate').risk, parsePermissionUnit('localPorts:terminate').known], ['high', true])
  assert.equal(parsePermissionUnit('localPorts:terminateAll').known, false)
})
