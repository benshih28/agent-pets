import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { ProjectIdentityResolver, type ProjectFileSystem } from '../electron/project-routing/identity.ts'
import { routeFor } from '../electron/project-routing/rules.ts'

const directory = { isSymbolicLink: () => false, isDirectory: () => true }
const workspace = path.resolve('/workspace/app')

function fileSystem(state: { missing: boolean; calls: number }): ProjectFileSystem {
  const look = () => {
    state.calls += 1
    if (state.missing) throw new Error('ENOENT')
    return directory
  }
  return { lstat: look, stat: look, realpath: value => value }
}

test('verified paths are resolved once; unverified ones are retried until the filesystem answers', () => {
  const state = { missing: true, calls: 0 }
  const resolver = new ProjectIdentityResolver('0123456789abcdef', fileSystem(state))
  const first = resolver.resolve(workspace)
  assert.ok(first)
  resolver.resolve(workspace)
  assert.equal(state.calls, 2)
  state.missing = false
  assert.deepEqual(resolver.resolve(workspace), first)
  resolver.resolve(workspace)
  assert.equal(state.calls, 3)
  assert.equal(resolver.resolve(42), null)
})

test('a binding to a removed pet falls back to the default pet', () => {
  const available = new Set(['aang-airbender'])
  assert.deepEqual(routeFor(undefined, available, 'aang-airbender'), { fallback: false })
  assert.deepEqual(routeFor('wolf', available, 'aang-airbender'), { petId: 'aang-airbender', fallback: true })
})
