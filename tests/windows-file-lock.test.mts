import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { codeDirectoryOf, PluginRegistry } from '../electron/plugin-registry.ts'
import { writeConfigSafelyAsync } from '../electron/safe-config-write.ts'
import { RecoverableJsonFile } from '../electron/storage/json-file.ts'
import { pluginArchive, testManifest } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'

// 其他測試用注入的錯誤模擬檔案被占用；這裡由另一個程序真的鎖住。只有 Windows 的開檔會擋住改名與刪除。
const ONLY_WINDOWS = process.platform === 'win32' ? false : 'only Windows refuses to rename or delete a file another process has open'

type Share = 'None' | 'Read'

const LOCKER = `
$held = $null
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $action, $share, $ms, $file = $line.Split('|', 4)
  if ($held) { $held.Dispose(); $held = $null }
  if ($action -eq 'lock') { $held = [IO.File]::Open($file, 'Open', 'Read', $share) }
  [Console]::Out.WriteLine('done')
  if ([int]$ms -gt 0) { Start-Sleep -Milliseconds ([int]$ms); $held.Dispose(); $held = $null }
}`

function locker(t: TestContext) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LOCKER], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  t.after(() => new Promise(resolve => { child.once('exit', resolve); child.stdin.end() }))
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = async (line: string) => {
    child.stdin.write(`${line}\n`)
    assert.equal((await answers.next()).value, 'done')
  }
  return {
    lock: (file: string, share: Share, releaseAfterMs = 0) => send(`lock|${share}|${releaseAfterMs}|${file}`),
    release: () => send('release|||'),
  }
}

const contents = (directory: string): Record<string, string> => Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => path.join(entry.parentPath, entry.name))
  .map(file => [path.relative(directory, file).replaceAll('\\', '/'), fs.readFileSync(file, 'utf8')]))

const settingsFile = (file: string) => new RecoverableJsonFile<unknown>(file, {
  maxBytes: 1024, parse: value => ({ value, complete: true }), empty: () => 'empty', irregular: 'refuse', unsafeError: () => new Error('unsafe'),
})

test('a save while another process holds the file keeps the old file, or waits for a short hold', { skip: ONLY_WINDOWS }, async t => {
  const directory = tempDirectory(t)
  const file = path.join(directory, 'settings.json')
  const other = locker(t)
  fs.writeFileSync(file, '"old"')
  for (const share of ['None', 'Read'] as const) {
    const store = settingsFile(file)
    store.get()
    const before = contents(directory)
    await other.lock(file, share)
    assert.throws(() => store.write('new'), share)
    if (share === 'None') {
      const started = settingsFile(file)
      assert.equal(started.get(), 'empty')
      assert.throws(() => started.write('empty'), /unsafe/)
    }
    await other.release()
    assert.deepEqual(contents(directory), before, share)
    await other.lock(file, share, 200)
    store.write(`saved ${share}`)
    assert.deepEqual(contents(directory), { 'settings.json': `"saved ${share}"` })
  }
})

test('a config of another tool that is held open is left as it was', { skip: ONLY_WINDOWS }, async t => {
  const directory = tempDirectory(t)
  const file = path.join(directory, 'config.json')
  fs.writeFileSync(file, 'old')
  const other = locker(t)
  for (const share of ['None', 'Read'] as const) {
    await other.lock(file, share)
    await assert.rejects(writeConfigSafelyAsync(file, 'new'), share)
    await other.release()
    assert.equal(fs.readFileSync(file, 'utf8'), 'old', share)
    assert.deepEqual(Object.keys(contents(directory)).filter(name => name.endsWith('.tmp')), [], share)
  }
})

const ID = 'sample'
const archive = (version: string) => pluginArchive(testManifest({ version, entry: 'main.js', permissions: { storage: true } }), { 'main.js': `// ${version}`, 'ui/a.css': version })

function install(registry: PluginRegistry, version: string) {
  const planned = registry.planInstall(archive(version))
  return planned.ok ? registry.install(planned.value.token, true, true) : planned
}

/** 清單指到的程式與資料；沒被清單指到的殘留不會執行，另外檢查會被清掉。 */
function state(userData: string, registry: PluginRegistry) {
  const entry = registry.list()[0]
  const home = path.join(userData, 'plugins', ID)
  const data = path.join(home, 'data')
  return {
    version: entry?.currentVersion ?? null,
    code: entry ? contents(codeDirectoryOf(home, entry)) : null,
    data: fs.existsSync(data) ? contents(data) : null,
  }
}

const OPERATIONS: Readonly<Record<string, (registry: PluginRegistry) => { ok: boolean }>> = {
  update: registry => install(registry, '2.0.0'),
  reinstall: registry => install(registry, '1.0.0'),
  'remove, keep data': registry => registry.remove(ID, true),
  'remove, delete data': registry => registry.remove(ID, false),
}

for (const [name, operate] of Object.entries(OPERATIONS)) {
  test(`${name}: a file held by another process leaves exactly the old or the new plugin`, { skip: ONLY_WINDOWS }, async t => {
    const other = locker(t)
    const setup = () => {
      const userData = fs.realpathSync.native(tempDirectory(t))
      const registry = new PluginRegistry(userData)
      assert.ok(install(registry, '1.0.0').ok)
      const plugin = path.join(userData, 'plugins', ID)
      fs.mkdirSync(path.join(plugin, 'data'))
      fs.writeFileSync(path.join(plugin, 'data', 'storage.json'), '{"kept":1}')
      return { userData, registry, plugin }
    }
    const reference = setup()
    const before = state(reference.userData, reference.registry)
    assert.ok(operate(reference.registry).ok)
    const after = state(reference.userData, reference.registry)
    const leftAfter = Object.keys(contents(path.join(reference.userData, 'plugins'))).length

    for (const locked of ['registry.json', `${ID}/1.0.0/main.js`, `${ID}/1.0.0/ui/a.css`, `${ID}/data/storage.json`]) {
      for (const share of ['None', 'Read'] as const) {
        const label = `${locked} ${share}`
        const { userData, registry } = setup()
        await other.lock(path.join(userData, 'plugins', ...locked.split('/')), share)
        const { ok } = operate(registry)
        // 鎖住期間重新啟動也不能讓狀態變成第三種。
        new PluginRegistry(userData)
        await other.release()
        assert.deepEqual(state(userData, registry), ok ? after : before, `${label}: ${ok ? 'done' : 'refused'}`)
        const restarted = new PluginRegistry(userData)
        assert.deepEqual(state(userData, restarted), ok ? after : before, `${label}: after a restart`)
        t.diagnostic(`${label}: ${ok ? 'new' : 'old'} state`)
        if (!ok) assert.ok(operate(restarted).ok, `${label}: works once released`)
        assert.deepEqual(state(userData, new PluginRegistry(userData)), after, `${label}: finished`)
        assert.equal(Object.keys(contents(path.join(userData, 'plugins'))).length, leftAfter, `${label}: nothing is left behind`)
      }
    }
  })
}
