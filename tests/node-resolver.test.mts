import assert from 'node:assert/strict'
import test from 'node:test'
import { nodeFloorList } from '#shared/utils/node-requirement.ts'
import { createNodeResolver, isSupportedNode, type NodeResolverDeps } from '../electron/node-resolver.ts'

function deps(overrides: Partial<NodeResolverDeps> & { files?: Set<string> } = {}): NodeResolverDeps & { calls: string[] } {
  const files = overrides.files ?? new Set<string>()
  const calls: string[] = []
  let clock = 0
  return {
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    exists: target => files.has(target),
    runSync: (file, args) => { calls.push(`sync:${file} ${args.join(' ')}`); throw new Error('no shell') },
    run: async (file, args) => { calls.push(`async:${file} ${args.join(' ')}`); throw new Error('no shell') },
    now: () => clock++,
    calls,
    ...overrides,
  }
}

test('prefers a non-interactive login shell, then falls back to the interactive one', async () => {
  const files = new Set(['/home/u/.nvm/node'])
  const d = deps({
    files,
    run: async (file, args) => {
      if (args[0] === '--version') return 'v24.24.0\n'
      if (args[0] === '-ilc') return 'noise from rc file\n/home/u/.nvm/node\n'
      throw new Error('login shell failed')
    },
  })
  const info = await createNodeResolver(d).resolve()
  assert.deepEqual(info, { path: '/home/u/.nvm/node', version: 'v24.24.0', supported: true })
})

test('returns null instead of a bare "node" when nothing is found', async () => {
  const resolver = createNodeResolver(deps())
  assert.equal(await resolver.resolve(), null)
  assert.equal(resolver.resolveSync(), null)
})

test('flags unsupported versions and revalidates a removed binary', async () => {
  const files = new Set(['/opt/homebrew/bin/node'])
  const d = deps({ files, run: async (_file, args) => { if (args[0] === '--version') return 'v16.0.0'; throw new Error('x') } })
  const resolver = createNodeResolver(d)
  const info = await resolver.resolve()
  assert.equal(info?.supported, false)
  assert.equal(resolver.peek()?.path, '/opt/homebrew/bin/node')
  files.delete('/opt/homebrew/bin/node')
  assert.equal(resolver.peek(), null, 'cache is dropped when the file disappears (nvm switch / uninstall)')
})

test('windows takes the first node on PATH without starting another program', async () => {
  const d = deps({
    platform: 'win32',
    env: { PATH: 'C:\\Windows;relative; "D:\\tools\\node" ;E:\\later;', ProgramFiles: 'C:\\Program Files' },
    files: new Set(['D:\\tools\\node\\node.exe', 'E:\\later\\node.exe', 'C:\\Program Files\\nodejs\\node.exe', 'relative\\node.exe']),
  })
  const version = { path: 'D:\\tools\\node\\node.exe', version: null, supported: false }
  assert.deepEqual(await createNodeResolver(d).resolve(), version)
  assert.deepEqual(createNodeResolver(d).resolveSync(), version)
  assert.deepEqual(d.calls, ['async:D:\\tools\\node\\node.exe --version', 'sync:D:\\tools\\node\\node.exe --version'])
})

test('windows falls back to the standard locations', async () => {
  const d = deps({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, files: new Set(['C:\\Program Files\\nodejs\\node.exe']) })
  assert.equal((await createNodeResolver(d).resolve())?.path, 'C:\\Program Files\\nodejs\\node.exe')
})

test('windows ignores cwd/downloads candidates on PATH', async () => {
  const d = deps({
    platform: 'win32',
    env: { PATH: 'C:\\Work\\evil\\;C:\\Users\\u\\Downloads\\app;D:\\tools\\node' },
    files: new Set(['C:\\Work\\evil\\node.exe', 'C:\\Users\\u\\Downloads\\app\\node.exe', 'D:\\tools\\node\\node.exe']),
    cwd: () => 'C:\\Work\\evil',
  })
  assert.equal((await createNodeResolver(d).resolve())?.path, 'D:\\tools\\node\\node.exe')
})

test('an unsupported answer is looked up again instead of being kept', async () => {
  let shellIsSlow = true
  const d = deps({
    files: new Set(['/usr/local/bin/node', '/home/u/.nvm/node']),
    run: async (file, args) => {
      if (args[0] === '--version') return file === '/home/u/.nvm/node' ? 'v24.24.0' : 'v22.24.0'
      if (shellIsSlow) throw new Error('timed out')
      return '/home/u/.nvm/node\n'
    },
  })
  const resolver = createNodeResolver(d)
  assert.equal((await resolver.resolve())?.supported, false)
  shellIsSlow = false
  assert.equal((await resolver.resolve())?.path, '/home/u/.nvm/node')
})

test('isSupportedNode follows engines.node', () => {
  for (const version of ['v24.22.3', 'v22.3.1', 'v26.15.0', null, 'garbage']) assert.equal(isSupportedNode(version), false, String(version))
  for (const version of ['v24.24.0', '26.15.1']) assert.equal(isSupportedNode(version), true, version)
})

test('nodeFloorList turns each alternative into its floor', () => {
  assert.equal(nodeFloorList('^24.24.0 || >=26.15.1'), '24.24.0+ / 26.15.1+')
})

test('resolveSync reads the version so the cache is always checked', () => {
  const files = new Set(['/usr/local/bin/node'])
  const version = { current: 'v24.22.3' }
  const d = deps({ files, runSync: (_file, args) => { if (args[0] === '--version') return `${version.current}\n`; throw new Error('no shell') } })
  const info = createNodeResolver(d).resolveSync()
  assert.deepEqual(info, { path: '/usr/local/bin/node', version: 'v24.22.3', supported: false })
})

test('resolveSync treats an unreadable version as unsupported', () => {
  const info = createNodeResolver(deps({ files: new Set(['/usr/local/bin/node']) })).resolveSync()
  assert.deepEqual(info, { path: '/usr/local/bin/node', version: null, supported: false })
})

test('inspect checks a fixed executable path', async () => {
  const resolver = createNodeResolver(deps({ run: async () => 'v22.0.0\n' }))
  assert.deepEqual(await resolver.inspect('/opt/node'), { path: '/opt/node', version: 'v22.0.0', supported: false })
  assert.equal(createNodeResolver(deps({ runSync: () => 'v26.15.1\n' })).inspectSync('/opt/node').supported, true)
})
