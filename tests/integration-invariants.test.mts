import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import type { IntegrationTarget } from '../electron/integrations/installer.ts'
import { claudeMcpClient } from '../electron/integrations/project-mcp/claude.ts'
import type { ProjectMcpClient } from '../electron/integrations/project-mcp/client.ts'
import { codexMcpClient } from '../electron/integrations/project-mcp/codex.ts'
import { openCodeMcpClient } from '../electron/integrations/project-mcp/opencode.ts'
import { AGENT_INSTALLERS, installIntegration, uninstallIntegration } from '../electron/integrations/registry.ts'
import { configureSetupEnvironment } from '../electron/setup-environment.ts'
import { tempDirectory } from './support/temp-dir.mts'

// 不變式：install 兩次 = 一次；uninstall(install(x)) 保留 x 中所有不屬於 Agent Pets 的內容。

const integrations = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'integrations')
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
const userGroup = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user' }] }
const userHooks = { description: 'mine', theme: 'dark', hooks: { PreToolUse: [userGroup], Custom: [userGroup] } }
const desktopConfig = process.platform === 'darwin'
  ? 'Library/Application Support/Claude/claude_desktop_config.json'
  : 'AppData/Claude/claude_desktop_config.json'

const SEEDS: Record<IntegrationTarget, Array<Record<string, string>>> = {
  opencode: [{}, { '.config/opencode/opencode.json': '{"theme":"x"}', '.config/opencode/plugin/other.js': 'export default 1\n' }],
  codex: [
    {},
    { '.codex/hooks.json': json(userHooks), '.codex/config.toml': 'model = "x"\n\n[features]\nfoo = true\n\n[other]\na = 1\n' },
    { '.codex/config.toml': '[features]\r\nhooks = true\r\n' },
  ],
  claude: [{}, { [desktopConfig]: json({ mcpServers: { x: {} } }) }],
  claudeCode: [{}, { '.claude/settings.json': json(userHooks) }],
}

function snapshot(root: string): Record<string, string> {
  const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(name => fs.statSync(path.join(root, name)).isFile() && !name.includes('.agent-pets-bak-'))
  return Object.fromEntries(files.sort().map(name => [name.split(path.sep).join('/'), fs.readFileSync(path.join(root, name), 'utf8')]))
}

for (const target of Object.keys(AGENT_INSTALLERS) as IntegrationTarget[]) {
  test(`${target}: installing twice equals once, and uninstall keeps what is not ours`, async (t) => {
    for (const seed of SEEDS[target]) {
      const home = tempDirectory(t, 'agent-pets-invariant-')
      configureSetupEnvironment({
        agentConfigEnv: () => ({}), homeDir: () => home, appData: () => path.join(home, 'AppData'),
        userData: () => path.join(home, 'userData'), isPackaged: () => false,
        integrationsDir: () => integrations, nodePath: () => process.execPath,
      })
      for (const [name, content] of Object.entries(seed)) {
        fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true })
        fs.writeFileSync(path.join(home, name), content)
      }
      await installIntegration(target)
      const once = snapshot(home)
      const again = await installIntegration(target)
      assert.ok(again.every(result => result.status === 'unchanged'))
      assert.deepEqual(snapshot(home), once)

      await uninstallIntegration(target)
      const after = snapshot(home)
      for (const [name, content] of Object.entries(seed)) {
        assert.ok(name in after, `${name} survives`)
        if (name.endsWith('.json')) assert.deepEqual(JSON.parse(after[name]!), JSON.parse(content), name)
        else assert.equal(after[name]!.trimEnd(), content.trimEnd(), name)
      }
    }
  })
}

const OPTIONS = { nodeExecutable: '/usr/bin/node', bridgePath: '/home/u/.desktop-pet/presentation-mcp.mjs' }
// 移除後留下的空容器不是使用者內容，比對前以它當預設值。
const MCP: Array<[string, ProjectMcpClient, Record<string, unknown> | null, string[]]> = [
  ['codex', codexMcpClient, null, ['', 'model = "a"\n\n[mcp_servers.other]\ncommand = "x"\n', 'a = 1\r\n']],
  ['claude', claudeMcpClient, { mcpServers: {} }, ['', json({ a: 1 }), '{\n\t"mcpServers": {"x": {"command": "y"}}\n}\n']],
  ['opencode', openCodeMcpClient, { mcp: {} }, ['', json({ theme: 'x' }), json({ mcp: { other: { type: 'local' }, servers: { keep: {} } } })]],
]

for (const [name, client, emptyContainer, seeds] of MCP) {
  test(`${name} project MCP: installing twice equals once, and remove keeps what is not ours`, () => {
    for (const seed of seeds) {
      const input = { filePath: '/p/config', options: OPTIONS }
      const installed = client.install({ ...input, content: seed }, false).content!
      const again = client.install({ ...input, content: installed }, false)
      assert.equal(again.status, 'already_configured')
      assert.equal(again.content, undefined)

      const removed = client.remove({ ...input, content: installed }).content!
      if (!emptyContainer) assert.equal(removed.trimEnd(), seed.trimEnd())
      else assert.deepEqual(JSON.parse(removed), { ...emptyContainer, ...JSON.parse(seed || '{}') })
    }
  })
}
