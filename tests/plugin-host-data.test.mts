import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import type { PluginManifest } from '#shared/types/plugin.ts'
import { grantedPermissionUnits } from '#shared/utils/plugin-permission-units.ts'
import { newDataEgress, PLUGIN_HOST_DATA, PLUGIN_HOST_DATA_KINDS } from '#shared/utils/plugin-host-data.ts'
import { parsePluginManifest } from '../electron/plugin-manifest.ts'
import { PluginRegistry } from '../electron/plugin-registry.ts'
import { pluginStorageDirectoryName } from '../electron/plugin-storage-directory.ts'
import { installAcknowledgementReasons } from '../src/utils/plugin-permissions.ts'
import { pluginArchive } from './support/plugin-fixtures.mts'
import { seededRandom } from './support/seeded.mts'
import { tempDirectory } from './support/temp-dir.mts'

type Permissions = PluginManifest['permissions']
const units = (permissions: Permissions) => grantedPermissionUnits({ permissions, contributes: {} })
const permissionOf = (kind: string) => ({ [kind]: kind === 'localPorts' ? { list: true } : true })
const MANIFEST = { id: 'sample-plugin', name: { 'zh-TW': 'x', 'en-US': 'x' }, version: '1.0.0', apiVersion: '1', author: 'a', entry: 'main.js', contributes: {} }
const parse = (permissions: unknown) => parsePluginManifest({ ...MANIFEST, permissions })

test('data permissions are plain booleans', () => {
  for (const key of ['usage', 'quota', 'turns', 'skills']) {
    assert.equal(parse({ [key]: true }).ok, true, key)
    for (const value of ['true', 1, {}, null]) assert.deepEqual(parse({ [key]: value }), { ok: false, error: 'invalid_permissions' }, key)
  }
})

test('isolated data excludes every way out and is stored apart; other data does neither', () => {
  for (const kind of PLUGIN_HOST_DATA_KINDS) {
    const { isolated } = PLUGIN_HOST_DATA[kind]
    for (const exit of [{ network: { hosts: ['a.example'] } }, { links: { hosts: ['a.example'] } }]) {
      assert.equal(parse({ ...permissionOf(kind), ...exit }).ok, !isolated, `${kind} ${JSON.stringify(exit)}`)
    }
    const parsed = parse(permissionOf(kind))
    assert.ok(parsed.ok)
    const plain = parse({})
    assert.ok(plain.ok)
    assert.equal(pluginStorageDirectoryName(parsed.manifest) !== pluginStorageDirectoryName(plain.manifest), isolated, kind)
  }
})

test('new egress is exactly the source and destination pairs the previous version did not have', () => {
  const random = seededRandom(20_261_223)
  const pick = <T,>(values: readonly T[]) => values.filter(() => random.chance(0.4))
  const permissions = (): Permissions => {
    const hosts = pick(['a.example', 'b.example'])
    const links = pick(['b.example', 'c.example'])
    const userGranted = random.chance(0.3)
    return {
      ...Object.fromEntries(pick(['agentStatus', 'usage', 'quota', 'turns', 'storage'] as const).map(key => [key, true])),
      ...(hosts.length || userGranted ? { network: { hosts, ...(userGranted ? { userGranted: true } : {}) } } : {}),
      ...(links.length ? { links: { hosts: links } } : {}),
    }
  }
  const pairs = (value: Permissions, stored: boolean) => {
    const sources = [...(['agentStatus', 'usage', 'quota', 'turns'] as const).filter(key => value[key]), ...(stored && value.storage ? ['stored'] : [])]
    const destinations = [...(value.network?.hosts ?? []), ...(value.links?.hosts ?? []), ...(value.network?.userGranted ? ['*'] : [])]
    return new Set(sources.flatMap(source => destinations.map(destination => `${source}>${destination}`)))
  }
  let asked = 0
  for (let round = 0; round < 3_000; round += 1) {
    const [previous, next, stored] = [permissions(), permissions(), random.chance(0.5)]
    // 同一個網站，從「點了才開」變成「背景可以送」也算新的。
    const inBackground = (value: Permissions, pair: string) => pair.endsWith('>*') || (value.network?.hosts ?? []).includes(pair.split('>')[1]!)
    const added = [...pairs(next, stored)].filter(pair => !pairs(previous, stored).has(pair) || (inBackground(next, pair) && !inBackground(previous, pair)))
    const egress = newDataEgress(units(next), units(previous), stored)
    assert.equal(egress !== null, added.length > 0, JSON.stringify({ previous, next, stored }))
    if (!egress) continue
    asked += 1
    assert.deepEqual([...egress.data].sort(), [...new Set(added.map(pair => pair.split('>')[0]))].sort())
    assert.deepEqual([...egress.hosts, ...(egress.anySite ? ['*'] : [])].sort(), [...new Set(added.map(pair => pair.split('>')[1]))].sort())
  }
  assert.ok(asked > 500 && asked < 2_900, String(asked))
})

test('data kept from an earlier install counts when the plugin comes back with network access', t => {
  const userData = tempDirectory(t, 'plugin-egress-')
  const registry = new PluginRegistry(userData)
  const archive = (permissions: Permissions, version: string) => pluginArchive({ ...MANIFEST, version, permissions }, { 'main.js': '' })
  const plan = (permissions: Permissions, version: string) => {
    const result = registry.planInstall(archive(permissions, version))
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  const network = { hosts: ['a.example'] }
  assert.equal(plan({ storage: true, network }, '1.0.0').dataEgress, undefined, 'nothing stored yet')
  const first = plan({ storage: true, usage: true }, '1.0.0')
  assert.equal(first.dataEgress, undefined)
  assert.equal(registry.install(first.token).ok, true)
  const data = path.join(userData, 'plugins', 'sample-plugin', 'data')
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(path.join(data, 'storage.json'), '{"usage":1}')
  assert.equal(registry.remove('sample-plugin', true).ok, true)

  const back = plan({ storage: true, network }, '2.0.0')
  assert.equal(back.kind, 'new')
  assert.deepEqual(back.dataEgress, { data: ['stored'], hosts: ['a.example'], anySite: false })
  assert.deepEqual(installAcknowledgementReasons(back), ['data-egress'])
})

test('data an installed version may already have stored counts even before it reaches the disk', t => {
  const network = { hosts: ['a.example'] }
  const local = { localPorts: { list: true } }
  for (const [previous, next, data] of [
    [{ storage: true, usage: true }, { storage: true, network }, ['stored']],
    [{ storage: true }, { storage: true, usage: true, network }, ['usage', 'stored']],
    [{ usage: true }, { storage: true, network }, undefined],
    [{ storage: true, usage: true }, { network }, undefined],
    // 換了儲存目錄，讀不到舊資料。
    [{ storage: true, ...local }, { storage: true, network }, undefined],
  ] as Array<[Permissions, Permissions, string[] | undefined]>) {
    const registry = new PluginRegistry(tempDirectory(t, 'plugin-egress-'))
    const plan = (permissions: Permissions, version: string) => {
      const result = registry.planInstall(pluginArchive({ ...MANIFEST, version, permissions }, { 'main.js': '' }))
      if (!result.ok) throw new Error(result.error)
      return result.value
    }
    assert.equal(registry.install(plan(previous, '1.0.0').token).ok, true)
    assert.deepEqual(plan(next, '2.0.0').dataEgress?.data, data, JSON.stringify({ previous, next }))
  }
})

test('a destination the previous version already covered is not new, a wider one is', () => {
  const asked = (previous: Permissions, next: Permissions) => newDataEgress(units({ usage: true, ...next }), units({ usage: true, ...previous }), false)?.hosts ?? null
  const network = (...hosts: string[]) => ({ network: { hosts } })
  const links = (...hosts: string[]) => ({ links: { hosts } })
  assert.equal(asked(network('*.a.com'), network('api.a.com')), null)
  assert.equal(asked(network('*.a.com'), { ...network('*.a.com'), ...links('www.a.com') }), null)
  assert.deepEqual(asked(network('*.a.com'), network('a.com')), ['a.com'])
  assert.deepEqual(asked(network('api.a.com'), network('*.a.com')), ['*.a.com'])
  assert.deepEqual(asked(links('a.com'), network('a.com')), ['a.com'])
})
