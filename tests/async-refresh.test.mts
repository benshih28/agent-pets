import assert from 'node:assert/strict'
import test from 'node:test'
import { followBackend } from '../src/utils/async-refresh.ts'

test('a pushed value is never replaced by the older initial response, and nothing applies after stopping', async () => {
  for (const [pushes, stop, expected] of [
    [[], false, ['initial']],
    [['push'], false, ['push']],
    [[], true, []],
    [['push'], true, ['push']],
  ] as Array<[string[], boolean, string[]]>) {
    const seen: string[] = []
    const { promise, resolve } = Promise.withResolvers<string>()
    let push: (value: string) => void = () => assert.fail('subscribe must come first')
    let subscribed = false
    const dispose = followBackend<string>({
      subscribe: apply => { push = apply; subscribed = true; return () => { subscribed = false } },
      load: () => { assert.ok(subscribed); return promise },
      apply: value => { seen.push(value) },
    })
    pushes.forEach(value => push(value))
    if (stop) dispose()
    resolve('initial')
    await promise
    await Promise.resolve()
    assert.deepEqual(seen, expected)
    assert.equal(subscribed, !stop)
  }
})
