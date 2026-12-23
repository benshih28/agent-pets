import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createHostHarness, type HostHarness } from './support/plugin-host-harness.mts'
import { seededRandom } from './support/seeded.mts'

const descriptor = (id: string, revision = '1') => ({ id, entry: 'worker.js', revision })

async function setup(context: TestContext, onRpc?: Parameters<typeof createHostHarness>[0]): Promise<HostHarness> {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const harness = await createHostHarness(onRpc)
  context.after(() => harness.controller.close())
  return harness
}

function starts(harness: HostHarness): Array<Record<string, unknown>> {
  return harness.fake.ports.flatMap(port => port.sent).filter(message => message.type === 'start')
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('a worker starts with a fresh token and a changed revision swaps it', async context => {
  const harness = await setup(context)
  harness.controller.sync([descriptor('alpha')])
  harness.window()!.finishLoad()
  harness.fake.log.length = 0
  harness.controller.sync([descriptor('alpha', '2')])
  assert.deepEqual(harness.fake.log, ['post:stop:alpha', 'revoke:alpha', 'reset:alpha', 'create:alpha', 'post:start:alpha'])
  assert.equal(harness.tokens.size, 1)
  harness.fake.log.length = 0
  harness.controller.sync([])
  assert.deepEqual(harness.fake.log, ['revoke:alpha', 'reset:alpha'])
  assert.equal(harness.tokens.size, 0)
})

test('a worker crash backs off, restarts through the same start message and gives up on the third', async context => {
  const harness = await setup(context)
  harness.controller.sync([descriptor('alpha')])
  harness.window()!.finishLoad()
  for (const [index, delay] of [250, 1_000].entries()) {
    harness.fake.log.length = 0
    harness.port()!.receive({ type: 'worker-crash', pluginId: 'alpha' })
    assert.deepEqual(harness.fake.log, ['revoke:alpha', 'reset:alpha', `crash:alpha:${index + 1}:worker`])
    context.mock.timers.tick(delay - 1)
    assert.equal(harness.tokens.size, 0)
    context.mock.timers.tick(1)
    assert.equal(harness.tokens.size, 1)
  }
  const [first, , third] = starts(harness)
  assert.deepEqual(Object.keys(third!), Object.keys(first!))
  harness.fake.log.length = 0
  harness.port()!.receive({ type: 'worker-crash', pluginId: 'alpha' })
  assert.deepEqual(harness.fake.log, ['revoke:alpha', 'reset:alpha', 'crash:alpha:3:worker', 'post:terminate:alpha'])
  context.mock.timers.tick(60_000)
  assert.equal(starts(harness).length, 3)
  assert.equal(harness.controller.diagnostics().desired, 0)
})

test('a silent worker times out, and a pong or a system resume keeps it alive', async context => {
  const harness = await setup(context)
  harness.controller.sync([descriptor('alpha')])
  harness.window()!.finishLoad()
  harness.clock.now += 20_000
  harness.port()!.receive({ type: 'pong', pluginId: 'alpha' })
  harness.clock.now += 29_999
  context.mock.timers.tick(10_000)
  assert.equal(harness.tokens.size, 1)
  harness.clock.now += 3_600_000
  harness.controller.handleSystemResume()
  context.mock.timers.tick(10_000)
  assert.equal(harness.tokens.size, 1)
  harness.clock.now += 30_000
  harness.fake.log.length = 0
  context.mock.timers.tick(10_000)
  assert.deepEqual(harness.fake.log, ['post:ping:', 'post:terminate:alpha', 'revoke:alpha', 'reset:alpha', 'crash:alpha:1:worker'])
})

test('rpc results of a replaced token are never delivered', async context => {
  let release: (value: unknown) => void = () => {}
  const harness = await setup(context, () => new Promise(resolve => { release = resolve }))
  harness.controller.sync([descriptor('alpha')])
  harness.window()!.finishLoad()
  const token = starts(harness)[0]!.token
  harness.port()!.receive({ type: 'rpc', pluginId: 'alpha', token: 'stale', request: { id: '1' } })
  harness.port()!.receive({ type: 'rpc', pluginId: 'alpha', token, request: { id: '2' } })
  await flush()
  harness.controller.sync([descriptor('alpha', '2')])
  release({ id: '2', ok: true })
  await flush()
  assert.equal(harness.port()!.sent.some(message => message.type === 'rpc-result'), false)
  harness.port()!.receive({ type: 'rpc', pluginId: 'alpha', token: starts(harness).at(-1)!.token, request: { id: '3' } })
  await flush()
  release({ id: 'other', ok: true })
  await flush()
  assert.deepEqual(harness.port()!.sent.at(-1), { type: 'rpc-result', pluginId: 'alpha', result: { id: '3', ok: false, error: 'invalid_request' } })
})

test('a host reload, a host crash and a memory overrun each release every token once', async context => {
  const harness = await setup(context)
  harness.controller.sync([descriptor('alpha'), descriptor('beta')])
  harness.window()!.finishLoad()
  harness.fake.log.length = 0
  harness.window()!.startLoading()
  assert.deepEqual(harness.fake.log, ['revoke:alpha', 'reset:alpha', 'revoke:beta', 'reset:beta'])
  harness.window()!.finishLoad()

  harness.fake.log.length = 0
  harness.window()!.processGone()
  assert.deepEqual(harness.fake.log, ['revoke:alpha', 'reset:alpha', 'crash:alpha:1:host', 'revoke:beta', 'reset:beta', 'crash:beta:1:host'])
  context.mock.timers.tick(250)
  assert.equal(harness.fake.windows.length, 2)
  harness.window()!.finishLoad()

  harness.fake.memoryKb = 100_000
  harness.fake.log.length = 0
  context.mock.timers.tick(30_000)
  context.mock.timers.tick(30_000)
  assert.equal(harness.fake.log.filter(line => line.startsWith('crash:')).length, 2)
  assert.equal(harness.tokens.size, 0)
})

test('seeded random lifecycles keep at most one token per desired plugin and balance revoke with reset', async context => {
  const ids = ['alpha', 'beta', 'gamma']
  for (let seed = 1; seed <= 40; seed += 1) {
    await context.test(`seed ${seed}`, async child => {
      const random = seededRandom(seed)
      const harness = await setup(child)
      let desired = new Set<string>()
      for (let step = 0; step < 200; step += 1) {
        const id = random.pick(ids)
        const from = harness.fake.log.length
        switch (random.int(9)) {
          case 0: {
            desired = new Set(ids.filter(() => random.chance(0.5)))
            harness.controller.sync([...desired].map(pluginId => descriptor(pluginId, String(random.int(2)))))
            break
          }
          case 1: harness.window()?.finishLoad(); break
          case 2: harness.window()?.startLoading(); break
          case 3: harness.window()?.processGone(); break
          case 4: harness.port()?.receive({ type: 'worker-crash', pluginId: id }); break
          case 5: harness.port()?.receive({ type: 'pong', pluginId: id }); break
          case 6: harness.clock.now += random.int(40_000); child.mock.timers.tick(random.int(30_000)); break
          case 7: harness.controller.handleSystemResume(); break
          default: child.mock.timers.tick(random.int(2_000))
        }
        const owners = [...harness.tokens.values()]
        assert.equal(new Set(owners).size, owners.length, 'one token per plugin')
        assert.ok(owners.every(owner => desired.has(owner)), 'no runtime outside desired')
        assert.equal(harness.controller.diagnostics().running, owners.length)
        const lines = harness.fake.log.slice(from)
        for (const [index, line] of lines.entries()) {
          if (line.startsWith('revoke:')) assert.equal(lines[index + 1], line.replace('revoke:', 'reset:'))
          if (line.startsWith('post:start:')) assert.ok(desired.has(line.slice('post:start:'.length)))
        }
      }
    })
  }
})

test('data changes go only to a wanted worker, locale changes only when one runs, and a changed topic list restarts it', async context => {
  const harness = await setup(context)
  const posted = () => harness.fake.log.filter(line => line.startsWith('post:'))
  harness.controller.notifyLocaleChanged('en-US')
  harness.controller.sync([{ ...descriptor('alpha'), dataTopics: ['usage'] }])
  harness.window()!.finishLoad()
  harness.fake.log.length = 0
  harness.controller.notifyDataChanged('beta', 'usage')
  assert.deepEqual(posted(), [])
  harness.controller.notifyDataChanged('alpha', 'usage')
  harness.controller.notifyLocaleChanged('en-US')
  assert.deepEqual(harness.port()!.sent.slice(-2), [{ type: 'data-changed', pluginId: 'alpha', topic: 'usage' }, { type: 'locale-changed', value: 'en-US' }])
  harness.controller.sync([{ ...descriptor('alpha'), dataTopics: ['usage', 'turns'] }])
  assert.deepEqual(starts(harness).map(message => message.dataTopics), [['usage'], ['usage', 'turns']])
})
