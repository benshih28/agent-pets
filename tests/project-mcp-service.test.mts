import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { ProjectMcpRegistryStore } from '../electron/project-mcp-registry.ts'
import { createProjectMcpService } from '../electron/project-mcp-service.ts'
import { installProjectMcp, planProjectMcp, removeProjectMcp } from '../electron/project-mcp-setup.ts'
import { tempDirectory } from './support/temp-dir.mts'

const NODE = '/opt/node/bin/node'
const BRIDGE = '/opt/agent-pets/presentation-mcp.mjs'
const EXISTING_CLAUDE = '{\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n'

// 寫進使用者專案的內容，一個位元組都不能變。
const INSTALLED = {
  '.mcp.json': '{\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    },\n    "agent-pets": {\n      "type": "stdio",\n      "command": "/opt/node/bin/node",\n      "args": [\n        "/opt/agent-pets/presentation-mcp.mjs"\n      ]\n    }\n  }\n}\n',
  'opencode.json': '{\n  "mcp": {\n    "agent-pets": {\n      "type": "local",\n      "command": [\n        "/opt/node/bin/node",\n        "/opt/agent-pets/presentation-mcp.mjs"\n      ],\n      "enabled": true\n    }\n  }\n}\n',
  '.codex/config.toml': '# Agent Pets Presentation MCP\n[mcp_servers.agent-pets]\ncommand = "/opt/node/bin/node"\nargs = ["/opt/agent-pets/presentation-mcp.mjs"]\n',
}
const REMOVED = {
  '.mcp.json': '{\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n',
  'opencode.json': '{\n  "mcp": {}\n}\n',
  '.codex/config.toml': '',
}

function setup(t: TestContext) {
  const root = fs.realpathSync(tempDirectory(t, 'project-mcp-service-'))
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  fs.writeFileSync(path.join(project, '.mcp.json'), EXISTING_CLAUDE)
  const registry = new ProjectMcpRegistryStore(path.join(root, 'registry.json'))
  const log: string[] = []
  const service = createProjectMcpService({
    registry,
    ensureScript: () => { log.push('ensure') },
    installOptions: write => { log.push(`options:${write}`); return { nodeExecutable: NODE, bridgePath: BRIDGE } },
    setup: { plan: planProjectMcp, install: installProjectMcp, remove: removeProjectMcp },
  })
  const files = () => Object.fromEntries(Object.keys(INSTALLED).map(name => [name, fs.readFileSync(path.join(project, name), 'utf8')]))
  return { root, project, registry, service, log, files }
}

const request = (projectPath: string) => ({ projectPath, clients: ['codex', 'claude', 'opencode'] as Array<'codex' | 'claude' | 'opencode'>, localOnly: false, updateStale: false })

test('plan, apply and remove prepare the bridge script first and write fixed bytes', t => {
  const h = setup(t)
  assert.equal(h.service.apply(request(h.project)).error, 'Project folder was not chosen in this session')
  assert.deepEqual(h.log, [])

  assert.equal(h.service.plan(h.project).ok, true)
  assert.deepEqual(h.log.splice(0), ['ensure', 'options:false'])

  assert.equal(h.service.apply(request(h.project)).ok, true)
  assert.deepEqual(h.log.splice(0), ['ensure', 'options:true'])
  assert.deepEqual(h.files(), INSTALLED)
  assert.equal(h.registry.has(h.project), true)

  assert.equal(h.service.list().projects[0]?.status, 'connected')
  assert.deepEqual(h.log.splice(0), ['ensure', 'options:false'])

  assert.equal(h.service.remove(h.project).ok, true)
  assert.deepEqual(h.log.splice(0), ['ensure', 'options:false'])
  assert.deepEqual(h.files(), REMOVED)
  assert.equal(h.registry.has(h.project), false)
})

test('a project where nothing could be configured is not left tracked', t => {
  const h = setup(t)
  fs.writeFileSync(path.join(h.project, '.mcp.json'), 'not json')
  h.service.plan(h.project)
  const summary = h.service.apply({ ...request(h.project), clients: ['claude'] })
  assert.equal(summary.ok, false)
  assert.equal(h.registry.has(h.project), false)
})

test('remove refuses an untracked folder without touching anything', t => {
  const h = setup(t)
  assert.equal(h.service.remove(h.project).error, 'Project folder is not tracked')
  assert.deepEqual(h.log, [])
  assert.equal(fs.readFileSync(path.join(h.project, '.mcp.json'), 'utf8'), EXISTING_CLAUDE)
})
