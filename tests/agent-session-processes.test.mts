import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { endedSessions } from '../electron/agent-session-processes.ts'
import { tempDirectory } from './support/temp-dir.mts'

function registry(t: TestContext) {
  const configDir = tempDirectory(t, 'agent-pets-session-processes-')
  const directory = path.join(configDir, 'sessions')
  fs.mkdirSync(directory)
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(directory, name), typeof value === 'string' ? value : JSON.stringify(value))
  const register = (pid: number, sessionId: string, extra: object = {}) => write(`${pid}.json`, { pid, sessionId, cwd: '/work', status: 'busy', ...extra })
  return { configDir, directory, write, register }
}

const ended = async (configDir: string, alive: readonly number[], processNamespace?: string) => (
  [...await endedSessions('claude', configDir, { isAlive: pid => alive.includes(pid), processNamespace: () => processNamespace ?? null })].sort()
)

test('a session ends when every process registered for it is gone', async t => {
  const r = registry(t)
  r.register(101, 'killed')
  r.register(102, 'running')
  r.register(103, 'resumed')
  r.register(104, 'resumed')
  assert.deepEqual(await ended(r.configDir, [102, 104]), ['killed'])
  assert.deepEqual(await ended(r.configDir, [102]), ['killed', 'resumed'])
})

test('nothing is concluded without a readable registration', async t => {
  const r = registry(t)
  r.write('201.json', '{"pid":201,"sess')
  r.write('202.json', { pid: 999, sessionId: 'other-pid' })
  r.write('203.json', { pid: 203 })
  r.write('204.json', '[]')
  r.write('205.abc.key', { pid: 205, sessionId: 'key-file' })
  r.write('0.json', { pid: 0, sessionId: 'own-process-group' })
  r.write('206.json', { pid: 206, sessionId: 'oversized', padding: 'x'.repeat(70_000) })
  fs.mkdirSync(path.join(r.directory, '207.json'))
  assert.deepEqual(await ended(r.configDir, []), [])
  assert.deepEqual(await ended(path.join(r.configDir, 'missing'), []), [])
})

test('a process id from another Linux container says nothing about this machine', async t => {
  const r = registry(t)
  r.register(301, 'container', { pidDomain: 'linux:0123:pid:[4026532999]' })
  r.register(302, 'here', { pidDomain: 'linux:0123:pid:[4026531836]' })
  r.register(303, 'other-platform', { pidDomain: 'darwin:0123' })
  assert.deepEqual(await ended(r.configDir, [], 'pid:[4026531836]'), ['here', 'other-platform'])
  assert.deepEqual(await ended(r.configDir, []), ['other-platform'])
})

test('a real process is seen as running until it is killed', async t => {
  const r = registry(t)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  r.register(child.pid!, 'real')
  assert.deepEqual([...await endedSessions('claude', r.configDir)], [])
  const exited = new Promise(resolve => child.once('exit', resolve))
  child.kill('SIGKILL')
  await exited
  assert.deepEqual([...await endedSessions('claude', r.configDir)], ['real'])
})

test('only Claude Code registers its processes', async t => {
  const r = registry(t)
  r.register(401, 'x')
  const nothingAlive = { isAlive: () => false, processNamespace: () => null }
  for (const [family, expected] of [['claude', ['x']], ['codex', []], ['opencode', []]] as const) {
    assert.deepEqual([...await endedSessions(family, r.configDir, nothingAlive)], expected, family)
  }
})
