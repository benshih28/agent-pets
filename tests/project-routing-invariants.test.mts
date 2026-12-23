import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ProjectRoutingStore } from '../electron/project-routing.ts'
import { dumpDatabase, seededRandom } from './support/seeded.mts'
import { tempDirectory } from './support/temp-dir.mts'

const DEFAULT = 'aang-airbender'
const PETS = [DEFAULT, 'wolf', 'plugin:skin-pack:winter-fox']

for (const seed of [21, 22]) {
  test(`random project routing operations (seed ${seed}) route by binding only and replay without effect`, (t) => {
    const directory = tempDirectory(t, 'agent-pets-routing-invariants-')
    const workspaces = ['one', 'two', 'three'].map(name => path.join(directory, name))
    for (const workspace of workspaces) fs.mkdirSync(workspace)
    const filePath = path.join(directory, 'project-routing.sqlite')
    let now = 1_700_000_000_000
    const store = new ProjectRoutingStore(filePath, { now: () => now })
    const random = seededRandom(seed)
    const bindings = new Map<string, string>()
    const identities = new Map<string, string>()
    try {
      for (let index = 0; index < 200; index += 1) {
        now += random.int(20_000)
        const available = new Set(PETS.filter(() => random.chance(0.7)))
        const workspace = random.pick(workspaces)
        const project = store.registerPath(workspace, now, available)
        assert.ok(project)
        assert.equal(project.projectId, identities.get(workspace) ?? project.projectId)
        identities.set(workspace, project.projectId)

        if (random.chance(0.5)) {
          const petId = random.pick([null, ...PETS])
          const result = store.setBinding(project.projectId, petId, available)
          if (petId === null) bindings.delete(project.projectId)
          else if (available.has(petId)) bindings.set(project.projectId, petId)
          else assert.equal(result, null)
        }

        const bound = bindings.get(project.projectId)
        const expected = !bound
          ? { fallback: false }
          : available.has(bound) ? { petId: bound, fallback: false } : { petId: DEFAULT, fallback: true }
        assert.deepEqual(store.route(project.projectId, available), expected)

        store.trackSeen(workspace, now)
        const before = dumpDatabase(filePath)
        store.trackSeen(workspace, now)
        store.route(project.projectId, available)
        assert.deepEqual(dumpDatabase(filePath), before, `replay #${index}`)
      }
      assert.equal(new Set(identities.values()).size, identities.size)
    } finally {
      store.close()
    }
  })
}
