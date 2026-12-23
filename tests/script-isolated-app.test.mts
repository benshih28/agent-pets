import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { createIsolatedApp, sleep } from '../scripts/lib/isolated-app.mjs'
import { tempDirectory } from './support/temp-dir.mts'

const LIB = pathToFileURL(join(import.meta.dirname, '../scripts/lib/isolated-app.mjs')).href
// Windows 沒有 POSIX 訊號與行程群組，這幾個情境只在 POSIX 上成立。
const posixOnly = process.platform === 'win32' ? { skip: 'POSIX signals and process groups' } : {}

// 假啟動器：和真的一樣另外開一個「app」子程序，再印 info 與 READY 行。
const FAKE_LAUNCHER = `
const { spawn } = require('node:child_process')
const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
const root = process.argv[process.argv.indexOf('--root') + 1]
if (process.argv.includes('--fail')) {
  console.log('app pid ' + app.pid)
  process.exit(3)
}
console.log(JSON.stringify({ root, pid: app.pid }))
console.log('AGENT_PETS_E2E_READY {}')
setInterval(() => {}, 1000)
`

function fixtureDir(t: test.TestContext): string {
  const dir = tempDirectory(t, 'agent-pets-script-test-')
  writeFileSync(join(dir, 'launcher.cjs'), FAKE_LAUNCHER)
  return dir
}

function answersSignal(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function isAlive(pid: number): boolean {
  if (!answersSignal(pid)) return false
  // 被收養後尚未回收的殭屍程序已經結束。
  try { return !readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.startsWith('Z') }
  // 沒有 /proc 的平台，或程序剛好在這時消失。
  catch { return answersSignal(pid) }
}

async function assertGone(...pids: number[]): Promise<void> {
  for (let waited = 0; pids.some(isAlive) && waited < 5_000; waited += 20) await sleep(20)
  assert.deepEqual(pids.filter(isAlive), [])
}

test('close ends the launcher and its app and removes the root', async t => {
  const app = createIsolatedApp({ launcher: join(fixtureDir(t), 'launcher.cjs') })
  t.after(() => app.close())
  const run = app.start([])
  const started = await run.ready()

  assert.equal(started.root, app.root)
  app.close()
  app.close()
  await assertGone(run.child.pid!, started.pid)
  assert.equal(existsSync(app.root), false)
})

test('a launcher that dies before reporting still has its app ended', posixOnly, async t => {
  const app = createIsolatedApp({ launcher: join(fixtureDir(t), 'launcher.cjs') })
  t.after(() => app.close())
  const run = app.start(['--fail'])

  await assert.rejects(run.ready(), /app exited early \(code 3\) while waiting for launcher info/)
  const appPid = Number(/app pid (\d+)/.exec(run.log)![1])
  app.close()
  await assertGone(appPid)
  assert.equal(existsSync(app.root), false)
})

async function driverRun(t: test.TestContext, watchdogMs: number, signal: NodeJS.Signals | null) {
  const dir = fixtureDir(t)
  writeFileSync(join(dir, 'driver.mjs'), `
import { createIsolatedApp, guard } from ${JSON.stringify(LIB)}
const app = createIsolatedApp({ launcher: ${JSON.stringify(join(dir, 'launcher.cjs'))} })
guard(() => app.close(), { watchdogMs: ${watchdogMs} })
const run = app.start([])
const started = await run.ready()
console.log(JSON.stringify({ root: app.root, pids: [run.child.pid, started.pid] }))
`)
  const driver = spawn(process.execPath, [join(dir, 'driver.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => driver.kill('SIGKILL'))
  const exited = new Promise<number | null>(done => driver.once('exit', done))
  const line = await new Promise<string>(done => driver.stdout.once('data', chunk => done(String(chunk))))
  if (signal) driver.kill(signal)
  return { code: await exited, ...JSON.parse(line) as { root: string; pids: number[] } }
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
  test(`${signal} to the driver ends everything it started`, posixOnly, async t => {
    const result = await driverRun(t, 60_000, signal)

    assert.equal(result.code, code)
    await assertGone(...result.pids)
    assert.equal(existsSync(result.root), false)
  })
}

test('the watchdog cleans up and fails the run', posixOnly, async t => {
  const result = await driverRun(t, 3_000, null)

  assert.equal(result.code, 1)
  await assertGone(...result.pids)
  assert.equal(existsSync(result.root), false)
})
