import assert from 'node:assert/strict'
import test from 'node:test'
import { createPortInventory, PortInventoryUnavailableError, type PortInventoryProcFs, type PortInventoryRunner } from '../electron/port-inventory.ts'

interface Call {
  file: string
  args: readonly string[]
  env: NodeJS.ProcessEnv | undefined
}

type Reply = { stdout: string; exitCode?: number } | Error

function fakeRunner(replies: Record<string, Reply>, calls: Call[] = []): PortInventoryRunner {
  return async (file, args, options) => {
    calls.push({ file, args, env: options.env })
    const reply = replies[file]
    if (!reply) throw new Error(`unexpected tool ${file}`)
    if (reply instanceof Error) throw reply
    return { stdout: reply.stdout, exitCode: reply.exitCode ?? 0 }
  }
}

const NOW = Date.UTC(2026, 11, 11, 15, 0, 0)
const POSIX_ENV = { LC_ALL: 'C', LANG: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }
const PS_ENV = { ...POSIX_ENV, TZ: 'UTC0' }
const NETSTAT = 'C:\\Windows\\System32\\netstat.exe'
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

const PS_TEXT = [
  '  100   501 Thu Dec 11 13:56:56 2026',
  '  200   501 Thu Dec 11 14:00:00 2026',
  '  300     0 Thu Dec 11 08:00:00 2026',
].join('\n')

const LSOF_TEXT = [
  'p100', 'cControlCenter', 'f7', 'tIPv4', 'n*:5000', 'f8', 'tIPv4', 'n*:8080',
  'p200', 'cnode', 'f21', 'tIPv4', 'n127.0.0.1:5173', 'f22', 'tIPv6', 'n[::1]:5173',
  'p300', 'claunchd', 'f3', 'tIPv4', 'n*:22',
  'p400', 'cghost', 'f3', 'tIPv4', 'n*:9999',
].join('\n')

function darwinInventory(overrides: Record<string, Reply> = {}, calls: Call[] = []) {
  return createPortInventory({
    platform: 'darwin',
    currentUid: 501,
    now: () => NOW,
    runner: fakeRunner({ '/usr/sbin/lsof': { stdout: LSOF_TEXT }, '/bin/ps': { stdout: PS_TEXT }, ...overrides }, calls),
  })
}

const NETSTAT_TEXT = [
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1696',
  '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       9000',
  '  TCP    [::1]:5173             [::]:0                 LISTENING       9000',
  '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       7000',
  '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       7100',
].join('\r\n')

const WIN_PS = [
  'self 999999',
  '1696 1600000000000 997 svchost.exe',
  '9000 1700000000000 999999 node.exe\tC:\\dev\\node.exe',
  '7000 1700000005000 999999 wslrelay.exe',
  '7100 1700000006000 555555 other.exe',
  '5555 1700000007000 999999 self.exe',
].join('\r\n')

function windowsInventory(overrides: Record<string, Reply> = {}, extra: { systemRoot?: string } = {}, calls: Call[] = []) {
  return createPortInventory({
    platform: 'win32',
    systemRoot: extra.systemRoot ?? 'C:\\Windows',
    now: () => NOW,
    runner: fakeRunner({
      [NETSTAT]: { stdout: NETSTAT_TEXT },
      [POWERSHELL]: { stdout: WIN_PS },
      ...overrides,
    }, calls),
  })
}

test('darwin lists owned entries with details and hides foreign processes', async () => {
  const snapshot = await darwinInventory().list()
  assert.equal(snapshot.platformSupport, 'stable')
  assert.equal(snapshot.truncated, false)
  assert.equal(snapshot.capturedAt, NOW)
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.bind, entry.pid, entry.processName, entry.ownedByCurrentUser]), [
    [22, 'all', null, null, false],
    [5000, 'all', 100, 'ControlCenter', true],
    [5173, 'loopback', 200, 'node', true],
    [8080, 'all', 100, 'ControlCenter', true],
    [9999, 'all', null, null, false],
  ])
  const node = snapshot.entries.find(entry => entry.pid === 200)
  assert.equal(node?.startedAt, Date.UTC(2026, 11, 11, 14, 0, 0))
  const foreign = snapshot.entries.find(entry => entry.port === 22)
  assert.deepEqual(foreign, { port: 22, bind: 'all', processName: null, pid: null, ownedByCurrentUser: false, via: null, startedAt: null, knownService: null })
})

test('registry applies the AirPlay service only to its listed ports', async () => {
  const snapshot = await darwinInventory().list()
  assert.equal(snapshot.entries.find(entry => entry.port === 5000)?.knownService, 'airplay-receiver')
  assert.equal(snapshot.entries.find(entry => entry.port === 8080)?.knownService, null)
})

test('darwin names come from ps comm because lsof truncates the command', async () => {
  const snapshot = await darwinInventory({
    '/usr/sbin/lsof': { stdout: ['p500', 'ccom.docke', 'f9', 'tIPv4', 'n127.0.0.1:6443'].join('\n') },
    '/bin/ps': { stdout: '  500   501 Thu Dec 11 13:56:56 2026 /Applications/Docker.app/Contents/MacOS/com.docker.backend\n' },
  }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.processName, entry.via]), [[6443, 'com.docker.backend', 'container']])
})

test('darwin names are the executable the kernel ran, not the title a process gives itself', async () => {
  const titles: ReadonlyArray<readonly [kernel: string, argv0: string, name: string, path: string | null]> = [
    ['node', 'next-server (v15)', 'node', null],
    ['node', 'x: /a/limactl', 'node', null],
    ['limactl', '/Users/me/my-server', 'limactl', null],
    ['node', './node', 'node', null],
    ['node', '/opt/homebrew/bin/node', 'node', '/opt/homebrew/bin/node'],
    ['com.docker.backe', '/Applications/Docker.app/Contents/MacOS/com.docker.backend', 'com.docker.backend', '/Applications/Docker.app/Contents/MacOS/com.docker.backend'],
    ['Docker\\x20Desktop', '/Applications/Docker.app/Contents/MacOS/Docker Desktop', 'Docker Desktop', '/Applications/Docker.app/Contents/MacOS/Docker Desktop'],
    ['\\xe6\\xb8\\xac\\xe8\\xa9', 'title', '測', null],
  ]
  const snapshot = await darwinInventory({
    '/usr/sbin/lsof': { stdout: titles.flatMap(([kernel], index) => [`p${600 + index}`, `c${kernel}`, 'tIPv4', `n*:${7000 + index}`]).join('\n') },
    '/bin/ps': { stdout: titles.map(([, argv0], index) => `  ${600 + index}   501 Thu Dec 11 13:56:56 2026 ${argv0}`).join('\n') },
  }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.processName, entry.executablePath]), titles.map(([, , name, path]) => [name, path]))
})

test('the ssh connection Lima keeps open is a container forwarder on macOS and Linux, any other ssh is not', async () => {
  const titles = ['ssh: /Users/me/.colima/_lima/colima/ssh.sock [mux]', 'ssh: /Users/me/.ssh/cm-host [mux]', 'ssh']
  const expected = [['ssh', 'container'], ['ssh', null], ['ssh', null]]
  const darwin = await darwinInventory({
    '/usr/sbin/lsof': { stdout: titles.flatMap((_title, index) => [`p${600 + index}`, 'cssh', 'tIPv4', `n*:${7000 + index}`]).join('\n') },
    '/bin/ps': { stdout: titles.map((title, index) => `  ${600 + index}   501 Thu Dec 11 13:56:56 2026 ${title}`).join('\n') },
  }).list()
  assert.deepEqual(darwin.entries.map(entry => [entry.processName, entry.via]), expected)
  const linux = await linuxInventory({
    net: {
      '/proc/net/tcp': [PROC_HEADER, ...titles.map((_title, index) => procRow(index, `00000000:${(7000 + index).toString(16).toUpperCase()}`, '0A', 1000, 111 + index))].join('\n'),
      ...Object.fromEntries(titles.map((title, index) => [`/proc/${600 + index}/cmdline`, `${title}\0\0\0`])),
    },
    fds: Object.fromEntries(titles.map((_title, index) => [600 + index, { 3: `socket:[${111 + index}]` }])),
    exe: Object.fromEntries(titles.map((_title, index) => [600 + index, '/usr/bin/ssh'])),
  }).list()
  assert.deepEqual(linux.entries.map(entry => [entry.processName, entry.via]), expected)
})

test('darwin passes exact paths, args and a fixed environment', async () => {
  const calls: Call[] = []
  await darwinInventory({}, calls).list()
  assert.deepEqual(calls.map(call => call.file).sort(), ['/bin/ps', '/usr/sbin/lsof'])
  const lsof = calls.find(call => call.file === '/usr/sbin/lsof')
  const ps = calls.find(call => call.file === '/bin/ps')
  assert.deepEqual(lsof?.args, ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcnt'])
  assert.deepEqual(ps?.args, ['-A', '-o', 'pid=,uid=,lstart=,comm='])
  assert.deepEqual(lsof?.env, POSIX_ENV)
  assert.deepEqual(ps?.env, PS_ENV)
})

test('darwin accepts lsof exit 0 or 1 with strict parsing but other failures are unavailable', async () => {
  const empty = await darwinInventory({ '/usr/sbin/lsof': { stdout: '', exitCode: 1 } }).list()
  assert.deepEqual(empty.entries, [])
  await assert.rejects(darwinInventory({ '/usr/sbin/lsof': { stdout: 'p1\ncx\nnbroken', exitCode: 1 } }).list(), PortInventoryUnavailableError)
  await assert.rejects(darwinInventory({ '/usr/sbin/lsof': { stdout: '', exitCode: 2 } }).list(), PortInventoryUnavailableError)
  await assert.rejects(darwinInventory({ '/usr/sbin/lsof': new Error('timeout') }).list(), PortInventoryUnavailableError)
})

test('a malformed socket table line makes the inventory unavailable', async () => {
  await assert.rejects(darwinInventory({ '/usr/sbin/lsof': { stdout: 'p100\ncnode\nnbroken' } }).list(), PortInventoryUnavailableError)
})

test('the unavailable error carries a stable code and no tool details', async () => {
  await assert.rejects(darwinInventory({ '/usr/sbin/lsof': new Error('/secret/path leaked') }).list(), (error: unknown) => {
    assert.ok(error instanceof PortInventoryUnavailableError)
    assert.equal(error.code, 'port_inventory_unavailable')
    assert.ok(!error.message.includes('secret'))
    return true
  })
})

test('ps failure fails closed: nothing is owned', async () => {
  for (const ps of [new Error('boom'), { stdout: '', exitCode: 1 }] as Reply[]) {
    const snapshot = await darwinInventory({ '/bin/ps': ps }).list()
    assert.ok(snapshot.entries.length > 0)
    for (const entry of snapshot.entries) {
      assert.deepEqual([entry.pid, entry.processName, entry.startedAt, entry.ownedByCurrentUser], [null, null, null, false])
    }
  }
})

test('an unknown current uid fails closed', async () => {
  const inventory = createPortInventory({
    platform: 'darwin',
    currentUid: null,
    runner: fakeRunner({ '/usr/sbin/lsof': { stdout: LSOF_TEXT }, '/bin/ps': { stdout: PS_TEXT } }),
  })
  assert.ok((await inventory.list()).entries.every(entry => !entry.ownedByCurrentUser))
})

test('unowned entries on one port collapse and a wider bind wins', async () => {
  const lsof = ['p300', 'ca', 'tIPv4', 'n127.0.0.1:80', 'p301', 'cb', 'tIPv4', 'n*:80', 'p302', 'cc', 'tIPv4', 'n192.168.1.2:80'].join('\n')
  const snapshot = await darwinInventory({ '/usr/sbin/lsof': { stdout: lsof } }).list()
  assert.equal(snapshot.entries.length, 1)
  assert.equal(snapshot.entries[0]?.bind, 'all')
  assert.equal(snapshot.entries[0]?.pid, null)
})

test('owned sockets of one pid and port merge and sort by port then pid', async () => {
  const ps = '  10 501 Thu Dec 11 13:00:00 2026\n  20 501 Thu Dec 11 13:00:00 2026\n'
  const lsof = ['p20', 'cb', 'tIPv4', 'n*:80', 'p10', 'ca', 'tIPv4', 'n127.0.0.1:80', 'tIPv6', 'n[::1]:80', 'tIPv4', 'n192.168.1.2:80'].join('\n')
  const snapshot = await darwinInventory({ '/usr/sbin/lsof': { stdout: lsof }, '/bin/ps': { stdout: ps } }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.pid, entry.bind]), [[80, 10, 'other'], [80, 20, 'all']])
})

test('process names are sanitized', async () => {
  const lsof = 'p100\nc/opt/a\u202Eb\u0007c\ntIPv4\nn*:80'
  const snapshot = await darwinInventory({ '/usr/sbin/lsof': { stdout: lsof } }).list()
  assert.equal(snapshot.entries[0]?.processName, 'abc')
  const separators = await darwinInventory({ '/usr/sbin/lsof': { stdout: 'p100\nca\u2028b\u2029c\ntIPv4\nn*:80' } }).list()
  assert.equal(separators.entries[0]?.processName, 'abc')
})

interface FakeProc {
  net?: Record<string, string | Error>
  fds?: Record<number, Record<string, string> | Error>
  exe?: Record<number, string>
  pids?: string[]
}

function procRow(index: number, local: string, state: string, uid: number, inode: number): string {
  return `   ${index}: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 100 0 0 10 0`
}

const PROC_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'

function fakeProcFs(fake: FakeProc, reads: string[] = []): PortInventoryProcFs {
  const fds = fake.fds ?? {}
  const pids = fake.pids ?? Object.keys(fds)
  return {
    async readFile(target) {
      reads.push(target)
      const net = fake.net?.[target]
      if (net !== undefined) {
        if (net instanceof Error) throw net
        return net
      }
      throw new Error('ENOENT')
    },
    async readdir(target) {
      if (target === '/proc') return ['self', 'net', ...pids]
      const match = /^\/proc\/(\d+)\/fd$/.exec(target)
      const entry = match ? fds[Number(match[1])] : undefined
      if (!entry || entry instanceof Error) throw new Error('EACCES')
      return Object.keys(entry)
    },
    async readlink(target) {
      const exe = /^\/proc\/(\d+)\/exe$/.exec(target)
      if (exe) {
        reads.push(target)
        const value = fake.exe?.[Number(exe[1])]
        if (value === undefined) throw new Error('EACCES')
        return value
      }
      const match = /^\/proc\/(\d+)\/fd\/(.+)$/.exec(target)
      const entry = match ? fds[Number(match[1])] : undefined
      const link = entry && !(entry instanceof Error) ? entry[match![2]!] : undefined
      if (link === undefined) throw new Error('ENOENT')
      return link
    },
  }
}

function procStat(ticks: number): string {
  return `4 (node) S 1 4 4 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 ${ticks} 12345678 500 18446744073709551615`
}

const BOOT_SECONDS = 1_700_000_000

function linuxInventory(fake: FakeProc, options: { uid?: number; reads?: string[]; calls?: Call[] } = {}) {
  return createPortInventory({
    platform: 'linux',
    currentUid: options.uid ?? 1000,
    now: () => NOW,
    procFs: fakeProcFs(fake, options.reads),
    runner: fakeRunner({}, options.calls),
  })
}

test('linux reads kernel socket tables and fd links, marks support experimental', async () => {
  const calls: Call[] = []
  const reads: string[] = []
  const snapshot = await linuxInventory({
    net: {
      '/proc/net/tcp': [PROC_HEADER, procRow(0, '0100007F:1435', '0A', 1000, 111), procRow(1, '00000000:0016', '0A', 0, 222), procRow(2, '0100007F:C000', '01', 1000, 333)].join('\n'),
      '/proc/net/tcp6': [PROC_HEADER, procRow(0, '00000000000000000000000000000000:1F90', '0A', 1000, 444)].join('\n'),
      '/proc/stat': `cpu 1 2 3\nbtime ${BOOT_SECONDS}\n`,
      '/proc/1234/stat': procStat(12_345_678),
    },
    fds: { 1234: { 3: 'socket:[111]', 4: 'pipe:[9]' }, 1235: { 7: 'socket:[444]' }, 1: { 3: 'socket:[222]' } },
    exe: { 1234: '/usr/bin/node', 1235: '/usr/lib/python3.12/bin/python3 (deleted)' },
  }, { calls, reads }).list()
  assert.equal(snapshot.platformSupport, 'experimental')
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.pid, entry.processName, entry.bind, entry.ownedByCurrentUser]), [
    [22, null, null, 'all', false],
    [5173, 1234, 'node', 'loopback', true],
    [8080, 1235, 'python3', 'all', true],
  ])
  assert.equal(snapshot.entries.find(entry => entry.pid === 1234)?.startedAt, BOOT_SECONDS * 1000 + 123_456_780)
  assert.equal(snapshot.entries.find(entry => entry.pid === 1234)?.executablePath, '/usr/bin/node')
  assert.equal(snapshot.entries.find(entry => entry.pid === 1235)?.executablePath, '/usr/lib/python3.12/bin/python3')
  assert.equal(snapshot.entries.find(entry => entry.pid === 1235)?.startedAt, null)
  assert.deepEqual(calls, [])
  assert.ok(reads.includes('/proc/1234/stat') && reads.includes('/proc/stat'))
  assert.ok(reads.includes('/proc/1234/exe'))
  assert.ok(!reads.includes('/proc/1/exe'))
})

test('linux two pids sharing one listening inode yield two owned entries', async () => {
  const snapshot = await linuxInventory({
    net: { '/proc/net/tcp': [PROC_HEADER, procRow(0, '00000000:1F90', '0A', 1000, 111)].join('\n') },
    fds: { 2: { 3: 'socket:[111]' }, 1: { 5: 'socket:[111]', 6: 'socket:[111]' } },
    exe: { 1: '/usr/sbin/nginx', 2: '/usr/sbin/nginx' },
  }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.pid, entry.ownedByCurrentUser]), [[8080, 1, true], [8080, 2, true]])
})

test('linux foreign uid sockets and inodes without a readable pid are unowned', async () => {
  const snapshot = await linuxInventory({
    net: { '/proc/net/tcp': [PROC_HEADER, procRow(0, '00000000:0050', '0A', 0, 111), procRow(1, '00000000:0051', '0A', 1000, 222), procRow(2, '00000000:0052', '0A', 1000, 333)].join('\n') },
    fds: { 1: { 3: 'socket:[111]' }, 2: new Error('EACCES'), 3: { 3: 'socket:[333]' } },
    exe: { 3: '/opt/ok' },
    pids: ['1', '2', '3'],
  }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.pid, entry.processName, entry.ownedByCurrentUser]), [
    [80, null, null, false],
    [81, null, null, false],
    [82, 3, 'ok', true],
  ])
})

test('linux names come from the kernel exe link, so comm text cannot forge a pid and an unreadable exe leaves the name null', async () => {
  const snapshot = await linuxInventory({
    net: { '/proc/net/tcp': [PROC_HEADER, procRow(0, '00000000:0050', '0A', 1000, 111), procRow(1, '00000000:0051', '0A', 1000, 222)].join('\n') },
    fds: { 5: { 3: 'socket:[111]' }, 6: { 3: 'socket:[222]' } },
    exe: { 5: '/tmp/a",pid=7,fd=0)' },
  }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.pid, entry.processName]), [[80, 5, 'a",pid=7,fd=0)'], [81, 6, null]])
})

test('linux tolerates a missing tcp6 table but not a missing or malformed tcp table', async () => {
  const tcp = [PROC_HEADER, procRow(0, '00000000:0050', '0A', 1000, 111)].join('\n')
  const missing6 = await linuxInventory({ net: { '/proc/net/tcp': tcp, '/proc/net/tcp6': new Error('ENOENT') }, fds: { 4: { 3: 'socket:[111]' } } }).list()
  assert.deepEqual(missing6.entries.map(entry => entry.pid), [4])
  await assert.rejects(linuxInventory({ net: { '/proc/net/tcp': new Error('EACCES') } }).list(), PortInventoryUnavailableError)
  await assert.rejects(linuxInventory({ net: { '/proc/net/tcp': 'garbage line' } }).list(), PortInventoryUnavailableError)
  await assert.rejects(linuxInventory({ net: { '/proc/net/tcp': tcp, '/proc/net/tcp6': 'garbage line' } }).list(), PortInventoryUnavailableError)
})

test('linux without readable /proc/stat or process stat keeps ownership but has no start time', async () => {
  const fake: FakeProc = {
    net: { '/proc/net/tcp': [PROC_HEADER, procRow(0, '00000000:0050', '0A', 1000, 111)].join('\n') },
    fds: { 4: { 3: 'socket:[111]' } },
    exe: { 4: '/usr/bin/node' },
  }
  const noBoot = await linuxInventory({ ...fake, net: { ...fake.net, '/proc/4/stat': procStat(5) } }).list()
  const noStat = await linuxInventory({ ...fake, net: { ...fake.net, '/proc/stat': `btime ${BOOT_SECONDS}\n` } }).list()
  for (const snapshot of [noBoot, noStat]) {
    assert.deepEqual(snapshot.entries.map(entry => [entry.pid, entry.ownedByCurrentUser, entry.startedAt]), [[4, true, null]])
  }
})

test('linux with an unknown current uid owns nothing', async () => {
  const snapshot = await createPortInventory({
    platform: 'linux',
    currentUid: null,
    procFs: fakeProcFs({ net: { '/proc/net/tcp': [PROC_HEADER, procRow(0, '00000000:0050', '0A', 1000, 111)].join('\n') }, fds: { 4: { 3: 'socket:[111]' } } }),
    runner: fakeRunner({}),
  }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.pid, entry.ownedByCurrentUser]), [[null, false]])
})

test('windows owns only processes in the caller logon session and passes exact tool paths', async () => {
  const calls: Call[] = []
  const snapshot = await windowsInventory({}, {}, calls).list()
  assert.equal(snapshot.platformSupport, 'stable')
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.pid, entry.processName, entry.ownedByCurrentUser, entry.bind]), [
    [135, null, null, false, 'all'],
    [3000, 7000, 'wslrelay.exe', true, 'all'],
    [5173, 9000, 'node.exe', true, 'loopback'],
    [8080, null, null, false, 'all'],
  ])
  assert.equal(snapshot.entries.find(entry => entry.pid === 7000)?.via, 'wsl')
  assert.equal(snapshot.entries.find(entry => entry.pid === 9000)?.startedAt, 1700000000000)
  assert.equal(snapshot.entries.find(entry => entry.pid === 9000)?.executablePath, 'C:\\dev\\node.exe')
  assert.equal(snapshot.entries.find(entry => entry.pid === 7000)?.executablePath, null)
  assert.equal(snapshot.entries.find(entry => entry.port === 8080)?.via, null)
  const byFile = new Map(calls.map(call => [call.file, call]))
  assert.deepEqual(byFile.get(NETSTAT)?.args, ['-ano'])
  assert.equal(calls.length, 2)
  const powershell = byFile.get(POWERSHELL)
  assert.deepEqual(powershell?.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command'])
  assert.equal(powershell?.args.length, 5)
  assert.match(powershell?.args[4] ?? '', /^\[Console\]::OutputEncoding = \[Text\.Encoding\]::UTF8\n/)
  assert.match(powershell?.args[4] ?? '', /Win32_SessionProcess/)
  assert.match(powershell?.args[4] ?? '', /Win32_Process -Property ProcessId,CreationDate,Name/)
  assert.ok(calls.every(call => call.env === undefined))
})

test('windows merges loopback and wildcard sockets of one owned pid and port by the widest bind', async () => {
  const netstat = '  TCP    127.0.0.1:5173   0.0.0.0:0   LISTENING   9000\r\n  TCP    [::]:5173   [::]:0   LISTENING   9000\r\n'
  const snapshot = await windowsInventory({ [NETSTAT]: { stdout: netstat } }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.bind]), [[5173, 'all']])
})

test('windows PowerShell failure owns nothing but still lists ports from netstat', async () => {
  for (const reply of [new Error('timeout'), { stdout: '', exitCode: 1 }] as Reply[]) {
    const snapshot = await windowsInventory({ [POWERSHELL]: reply }).list()
    assert.deepEqual(snapshot.entries.map(entry => entry.port), [135, 3000, 5173, 8080])
    for (const entry of snapshot.entries) assert.deepEqual([entry.pid, entry.processName, entry.startedAt, entry.ownedByCurrentUser], [null, null, null, false])
  }
})

test('windows netstat failure is unavailable even when PowerShell works', async () => {
  await assert.rejects(windowsInventory({ [NETSTAT]: new Error('timeout') }).list(), PortInventoryUnavailableError)
  await assert.rejects(windowsInventory({ [NETSTAT]: { stdout: '', exitCode: 1 } }).list(), PortInventoryUnavailableError)
  await assert.rejects(windowsInventory({ [NETSTAT]: { stdout: '  TCP    broken' } }).list(), PortInventoryUnavailableError)
})

test('windows ownership needs the same logon session as the caller', async () => {
  const owned = (stdout: string) => windowsInventory({ [POWERSHELL]: { stdout } }).list().then(snapshot => snapshot.entries.filter(entry => entry.ownedByCurrentUser).map(entry => entry.pid))
  assert.deepEqual(await owned(WIN_PS), [7000, 9000])
  assert.deepEqual(await owned(WIN_PS.replace('self 999999', 'self 555555')), [7100])
  assert.deepEqual(await owned(WIN_PS.replace('self 999999\r\n', '')), [])
  assert.deepEqual(await owned(WIN_PS.replace('self 999999', 'self ')), [])
  assert.deepEqual(await owned(WIN_PS.replaceAll(' 999999 ', ' - ')), [])
})

test('windows names keep spaces and non-ASCII and are sanitized', async () => {
  const ps = ['self 1', '9000 1700000000000 1 My App 中文\u202E.exe'].join('\r\n')
  const snapshot = await windowsInventory({ [POWERSHELL]: { stdout: ps } }).list()
  assert.deepEqual(snapshot.entries.filter(entry => entry.pid === 9000).map(entry => entry.processName), ['My App 中文.exe'])
})

test('windows SystemRoot is validated and falls back to C:\\Windows', async () => {
  const calls: Call[] = []
  const custom = 'D:\\Windows'
  await createPortInventory({
    platform: 'win32',
    systemRoot: custom,
    runner: fakeRunner({
      [`${custom}\\System32\\netstat.exe`]: { stdout: '' },
      [`${custom}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`]: { stdout: '' },
    }, calls),
  }).list()
  assert.ok(calls.every(call => call.file.startsWith('D:\\Windows\\System32\\')))
  for (const bad of ['relative\\path', '\\\\server\\share', 'C:\\Win"dows', 'C:\\a|b', 'C:\\', '', 'C:\\a\nb']) {
    const badCalls: Call[] = []
    await windowsInventory({}, { systemRoot: bad }, badCalls).list()
    assert.ok(badCalls.every(call => call.file.startsWith('C:\\Windows\\System32\\')), bad)
  }
})

test('a process that started after the capture began is never owned (darwin, linux, win32)', async () => {
  const late = NOW + 1
  const lateParts = new Date(late)
  const pad = (value: number) => String(value).padStart(2, '0')
  const lstart = `Fri Dec 11 ${pad(lateParts.getUTCHours())}:${pad(lateParts.getUTCMinutes())}:${pad(lateParts.getUTCSeconds() + 1)} 2026`
  const darwin = await darwinInventory({ '/bin/ps': { stdout: `  200   501 ${lstart}\n` } }).list()
  assert.deepEqual(darwin.entries.filter(entry => entry.port === 5173).map(entry => [entry.pid, entry.processName, entry.startedAt, entry.ownedByCurrentUser]), [[null, null, null, false]])
  const linux = await linuxInventory({
    net: { '/proc/net/tcp': [PROC_HEADER, procRow(0, '00000000:0050', '0A', 1000, 111)].join('\n'), '/proc/stat': `btime ${NOW / 1000}\n`, '/proc/4/stat': procStat(100) },
    fds: { 4: { 3: 'socket:[111]' } },
    exe: { 4: '/usr/bin/node' },
  }).list()
  assert.deepEqual(linux.entries.map(entry => [entry.pid, entry.processName, entry.startedAt, entry.ownedByCurrentUser]), [[null, null, null, false]])
  const win = await windowsInventory({ [POWERSHELL]: { stdout: WIN_PS.replace('9000 1700000000000', `9000 ${late}`) } }).list()
  assert.deepEqual(win.entries.filter(entry => entry.port === 5173).map(entry => [entry.pid, entry.processName, entry.startedAt, entry.ownedByCurrentUser]), [[null, null, null, false]])
  const boundary = await windowsInventory({ [POWERSHELL]: { stdout: WIN_PS.replace('9000 1700000000000', `9000 ${NOW}`) } }).list()
  assert.equal(boundary.entries.find(entry => entry.port === 5173)?.pid, 9000)
})

test('output is truncated at 512 entries', async () => {
  const lines: string[] = ['p100', 'cnode']
  for (let port = 1; port <= 600; port += 1) lines.push('tIPv4', `n*:${port}`)
  const snapshot = await darwinInventory({ '/usr/sbin/lsof': { stdout: lines.join('\n') } }).list()
  assert.equal(snapshot.entries.length, 512)
  assert.equal(snapshot.truncated, true)
  assert.equal(snapshot.entries[511]?.port, 512)
  lines.length = 2 + 2 * 512
  const exact = await darwinInventory({ '/usr/sbin/lsof': { stdout: lines.join('\n') } }).list()
  assert.equal(exact.entries.length, 512)
  assert.equal(exact.truncated, false)
})

test('snapshots are cached for 5 seconds and refreshed afterwards', async () => {
  let clock = 10_000
  const calls: Call[] = []
  const inventory = createPortInventory({
    platform: 'darwin',
    currentUid: 501,
    now: () => clock,
    runner: fakeRunner({ '/usr/sbin/lsof': { stdout: LSOF_TEXT }, '/bin/ps': { stdout: PS_TEXT } }, calls),
  })
  const first = await inventory.list()
  clock += 4_999
  assert.equal(await inventory.list(), first)
  assert.equal(calls.length, 2)
  clock += 1
  const refreshed = await inventory.list()
  assert.notEqual(refreshed, first)
  assert.equal(refreshed.capturedAt, 15_000)
  assert.equal(calls.length, 4)
})

test('concurrent callers share one capture', async () => {
  const calls: Call[] = []
  const inventory = darwinInventory({}, calls)
  const [a, b, c] = await Promise.all([inventory.list(), inventory.list(), inventory.list()])
  assert.equal(a, b)
  assert.equal(b, c)
  assert.equal(calls.filter(call => call.file === '/usr/sbin/lsof').length, 1)
  assert.equal(calls.filter(call => call.file === '/bin/ps').length, 1)
})

test('failures are cached for the same 5 second window and then retried', async () => {
  let clock = 10_000
  let fail = true
  let lsofCalls = 0
  const runner: PortInventoryRunner = async file => {
    if (file === '/usr/sbin/lsof') {
      lsofCalls += 1
      if (fail) throw new Error('boom')
      return { stdout: LSOF_TEXT, exitCode: 0 }
    }
    return { stdout: PS_TEXT, exitCode: 0 }
  }
  const inventory = createPortInventory({ platform: 'darwin', currentUid: 501, now: () => clock, runner })
  const results = await Promise.allSettled([inventory.list(), inventory.list()])
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected'])
  assert.equal(lsofCalls, 1)
  fail = false
  clock += 4_999
  await assert.rejects(inventory.list(), PortInventoryUnavailableError)
  assert.equal(lsofCalls, 1)
  clock += 1
  assert.ok((await inventory.list()).entries.length > 0)
  assert.equal(lsofCalls, 2)
})

test('unsupported platforms are unavailable without running anything', async () => {
  const calls: Call[] = []
  for (const platform of ['freebsd', 'aix', 'sunos'] as NodeJS.Platform[]) {
    const inventory = createPortInventory({ platform, runner: fakeRunner({}, calls) })
    await assert.rejects(inventory.list(), PortInventoryUnavailableError)
  }
  assert.equal(calls.length, 0)
})

test('owned entries carry a host-only IPv4 flag derived from their socket addresses', async () => {
  const mixed = await darwinInventory().list()
  assert.equal(mixed.entries.find(entry => entry.pid === 200)?.ipv4, true)
  assert.equal(mixed.entries.find(entry => entry.pid === 100)?.ipv4, true)
  const v6Only = await darwinInventory({ '/usr/sbin/lsof': { stdout: ['p200', 'cnode', 'f21', 'tIPv6', 'n[::1]:5173', 'p100', 'cControlCenter', 'f7', 'tIPv6', 'n[::]:8080'].join('\n') } }).list()
  assert.equal(v6Only.entries.find(entry => entry.pid === 200)?.ipv4, false)
  assert.equal(v6Only.entries.find(entry => entry.pid === 100)?.ipv4, false)
  const mapped = await darwinInventory({ '/usr/sbin/lsof': { stdout: ['p200', 'cnode', 'f21', 'tIPv6', 'n[::ffff:127.0.0.1]:5173'].join('\n') } }).list()
  assert.equal(mapped.entries[0]?.ipv4, true)
  assert.ok(!('ipv4' in (mixed.entries.find(entry => entry.port === 22) ?? {})))
  const windows = await windowsInventory().list()
  assert.equal(windows.entries.find(entry => entry.pid === 9000)?.ipv4, true)
})

function gatedInventory() {
  let clock = 1_000
  const lsofCalls: Array<() => void> = []
  const runner: PortInventoryRunner = async file => {
    if (file !== '/usr/sbin/lsof') return { stdout: PS_TEXT, exitCode: 0 }
    await new Promise<void>(resolve => lsofCalls.push(resolve))
    return { stdout: LSOF_TEXT, exitCode: 0 }
  }
  const inventory = createPortInventory({ platform: 'darwin', currentUid: 501, now: () => clock, runner })
  return { inventory, lsofCalls, tick: (ms: number) => { clock += ms } }
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test('a fresh list never joins a capture that started before the call', async () => {
  const { inventory, lsofCalls, tick } = gatedInventory()
  const early = inventory.list()
  await settle()
  assert.equal(lsofCalls.length, 1)
  tick(10)
  const fresh = inventory.list({ fresh: true })
  const alsoFresh = inventory.list({ fresh: true })
  await settle()
  assert.equal(lsofCalls.length, 1, 'the earlier capture is still the only one running')
  lsofCalls[0]!()
  const first = await early
  tick(10)
  await settle()
  assert.equal(lsofCalls.length, 2, 'the fresh capture starts only after the call')
  lsofCalls[1]!()
  const [second, secondAgain] = await Promise.all([fresh, alsoFresh])
  assert.notEqual(second, first)
  assert.equal(second, secondAgain, 'fresh callers that arrived before it started share it')
  assert.ok(second.capturedAt >= first.capturedAt + 10)
  assert.equal(await inventory.list(), second, 'the fresh result becomes the cache')
  assert.equal(lsofCalls.length, 2)
})

test('a fresh list arriving while a fresh capture runs starts another one and bypasses cache and failure', async () => {
  const { inventory, lsofCalls } = gatedInventory()
  const first = inventory.list({ fresh: true })
  await settle()
  lsofCalls[0]!()
  const firstSnapshot = await first
  assert.equal(await inventory.list(), firstSnapshot)
  const second = inventory.list({ fresh: true })
  await settle()
  const third = inventory.list({ fresh: true })
  await settle()
  assert.equal(lsofCalls.length, 2)
  lsofCalls[1]!()
  const secondSnapshot = await second
  await settle()
  assert.equal(lsofCalls.length, 3, 'a call made after the second capture started needs its own capture')
  lsofCalls[2]!()
  const thirdSnapshot = await third
  assert.notEqual(secondSnapshot, firstSnapshot)
  assert.notEqual(thirdSnapshot, secondSnapshot)
})

test('a fresh list reports a failed capture and does not reuse a cached failure', async () => {
  let fail = true
  const runner: PortInventoryRunner = async file => {
    if (file === '/usr/sbin/lsof' && fail) throw new Error('boom')
    return { stdout: file === '/usr/sbin/lsof' ? LSOF_TEXT : PS_TEXT, exitCode: 0 }
  }
  const inventory = createPortInventory({ platform: 'darwin', currentUid: 501, now: () => 1_000, runner })
  await assert.rejects(inventory.list({ fresh: true }), PortInventoryUnavailableError)
  await assert.rejects(inventory.list(), PortInventoryUnavailableError)
  fail = false
  assert.ok((await inventory.list({ fresh: true })).entries.length > 0)
  assert.ok((await inventory.list()).entries.length > 0)
})

test('a wildcard lsof socket takes its IP family from the lsof type field, so an IPv6-only listener is never treated as IPv4', async () => {
  const lsof = ['p10', 'ca', 'f3', 'tIPv6', 'n*:7000', 'f4', 'tIPv4', 'n*:7001', 'p20', 'cb', 'f3', 'tIPv4', 'n*:7002', 'f4', 'tIPv6', 'n*:7002'].join('\n')
  const ps = '  10 501 Thu Dec 11 13:00:00 2026 /usr/local/bin/a\n  20 501 Thu Dec 11 13:00:00 2026 b\n'
  const snapshot = await darwinInventory({ '/usr/sbin/lsof': { stdout: lsof }, '/bin/ps': { stdout: ps } }).list()
  assert.deepEqual(snapshot.entries.map(entry => [entry.port, entry.ipv4]), [[7000, false], [7001, true], [7002, true]])
  assert.deepEqual(snapshot.entries.map(entry => entry.executablePath), ['/usr/local/bin/a', '/usr/local/bin/a', null])
})
