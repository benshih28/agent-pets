import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalPortTokenSigner, LOCAL_PORT_TOKEN_TTL_MS } from '../electron/plugin-local-ports-token.ts'

const KEY = Buffer.alloc(32, 7)
const CLAIM = { pid: 4242, port: 5173, startedAt: 1_700_000_000_000 }
const ISSUED = 1_800_000_000_000

test('token round trip returns the signed claim', () => {
  const signer = createLocalPortTokenSigner(KEY)
  const token = signer.sign('plugin-a', CLAIM, ISSUED)
  assert.deepEqual(signer.verify('plugin-a', token, ISSUED + 1000), { ok: true, claim: CLAIM })
  const unowned = signer.sign('plugin-a', { pid: null, port: 22, startedAt: null }, ISSUED)
  assert.deepEqual(signer.verify('plugin-a', unowned, ISSUED), { ok: true, claim: { pid: null, port: 22, startedAt: null } })
})

test('token is bound to the plugin id and to the per-run key', () => {
  const signer = createLocalPortTokenSigner(KEY)
  const token = signer.sign('plugin-a', CLAIM, ISSUED)
  assert.deepEqual(signer.verify('plugin-b', token, ISSUED), { ok: false, error: 'entry_stale' })
  assert.deepEqual(createLocalPortTokenSigner(Buffer.alloc(32, 8)).verify('plugin-a', token, ISSUED), { ok: false, error: 'entry_stale' })
  assert.notEqual(createLocalPortTokenSigner().sign('plugin-a', CLAIM, ISSUED), createLocalPortTokenSigner().sign('plugin-a', CLAIM, ISSUED))
})

test('token expires after exactly 30 seconds and never validates from the future', () => {
  const signer = createLocalPortTokenSigner(KEY)
  const token = signer.sign('plugin-a', CLAIM, ISSUED)
  assert.equal(LOCAL_PORT_TOKEN_TTL_MS, 30_000)
  assert.equal(signer.verify('plugin-a', token, ISSUED + 30_000).ok, true)
  assert.deepEqual(signer.verify('plugin-a', token, ISSUED + 30_001), { ok: false, error: 'entry_stale' })
  assert.deepEqual(signer.verify('plugin-a', token, ISSUED - 1), { ok: false, error: 'entry_stale' })
})

test('tampering with any claim field or the signature is rejected as stale', () => {
  const signer = createLocalPortTokenSigner(KEY)
  const [payload, mac] = signer.sign('plugin-a', CLAIM, ISSUED).split('.') as [string, string]
  const forge = (claim: unknown[]) => `${Buffer.from(JSON.stringify(claim)).toString('base64url')}.${mac}`
  for (const claim of [
    [ISSUED + 5000, CLAIM.pid, CLAIM.port, CLAIM.startedAt],
    [ISSUED, CLAIM.pid! + 1, CLAIM.port, CLAIM.startedAt],
    [ISSUED, CLAIM.pid, 22, CLAIM.startedAt],
    [ISSUED, CLAIM.pid, CLAIM.port, CLAIM.startedAt! + 1],
    [ISSUED, null, CLAIM.port, CLAIM.startedAt],
  ]) assert.deepEqual(signer.verify('plugin-a', forge(claim), ISSUED), { ok: false, error: 'entry_stale' })
  const flipped = `${payload}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`
  assert.deepEqual(signer.verify('plugin-a', flipped, ISSUED), { ok: false, error: 'entry_stale' })
  assert.deepEqual(signer.verify('plugin-a', `${payload}.${mac.slice(2)}`, ISSUED), { ok: false, error: 'entry_stale' })
})

test('malformed ids, including URLs, are invalid requests', () => {
  const signer = createLocalPortTokenSigner(KEY)
  const token = signer.sign('plugin-a', CLAIM, ISSUED)
  const [payload, mac] = token.split('.') as [string, string]
  const spaced = `${Buffer.from(JSON.stringify([ISSUED, CLAIM.pid, CLAIM.port, CLAIM.startedAt]).replace(',', ', ')).toString('base64url')}.${mac}`
  const badFields = Buffer.from(JSON.stringify([ISSUED, 1.5, 5173, null])).toString('base64url')
  const badPort = Buffer.from(JSON.stringify([ISSUED, 1, 70_000, null])).toString('base64url')
  for (const value of [
    undefined, null, 5, {}, [], '', '.', 'a.b.c', 'http://127.0.0.1:8080/admin', 'http://evil.example/?x=1', `${token}.extra`,
    'x'.repeat(300), `${payload}`, `!!!.${mac}`, `${payload}.!!!`, spaced, `${badFields}.${mac}`, `${badPort}.${mac}`,
    `${Buffer.from('not json').toString('base64url')}.${mac}`, `${Buffer.from('{}').toString('base64url')}.${mac}`,
  ]) assert.deepEqual(signer.verify('plugin-a', value, ISSUED), { ok: false, error: 'invalid_request' }, String(value))
})
