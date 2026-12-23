import assert from 'node:assert/strict'
import test from 'node:test'
import { disableCodexHooksFeatureText, enableCodexHooksFeatureText, isCodexHooksFeatureEnabled } from '../electron/integrations/codex-config.ts'
import { codexMcpClient } from '../electron/integrations/project-mcp/codex.ts'
import { tomlTableRange } from '../electron/integrations/toml-table.ts'

// 使用者自己的段落可以用 TOML 允許的任何寫法；不變式：它們一個位元組都不會變。
const USER_TABLES = [
  '[other] # keep\nx = 1\n',
  '[[arr]]\nname = "a"\n',
  '  [ a . "b.c" ]   # note\nx = 1\n',
  "['quoted ] # not a comment']\nx = 1\n",
  '[other]\nlist = [\n  [1, 2],\n  ["a"],\n]\n',
]
const OPTIONS = { nodeExecutable: '/usr/bin/node', bridgePath: '/home/u/.desktop-pet/presentation-mcp.mjs' }

test('a table ends at the next header however that header is written', () => {
  for (const table of USER_TABLES) {
    const lines = `[features]\nhooks = true\n${table}`.split('\n')
    assert.deepEqual(tomlTableRange(lines, 'features'), [0, 2], table)
  }
  assert.deepEqual(tomlTableRange(['a = 1', ' [ mcp_servers . "agent-pets" ] # mine', 'x = 1'], 'mcp_servers', 'agent-pets'), [1, 3])
  for (const other of ['[[features]]', '[features.sub]', '["features.sub"]', '# [features]', '[features', 'x = "[features]"']) {
    assert.equal(tomlTableRange([other], 'features'), null, other)
  }
})

test('removing or refreshing the project MCP entry keeps every user table that follows it', () => {
  for (const table of USER_TABLES) {
    const stale = codexMcpClient.install({ filePath: 'c', content: 'model = "x"\n', options: { ...OPTIONS, nodeExecutable: '/old/node' } }, false).content!
    const content = `${stale}\n${table}`
    const removed = codexMcpClient.remove({ filePath: 'c', content, options: OPTIONS })
    assert.equal(removed.status, 'removed')
    assert.ok(removed.content!.endsWith(table), table)
    const refreshed = codexMcpClient.install({ filePath: 'c', content, options: OPTIONS }, true)
    assert.equal(refreshed.status, 'installed')
    assert.ok(refreshed.content!.includes(table), table)
    assert.equal(refreshed.content!.split('agent-pets]').length, 2)
  }
})

test('the features table is found once by install, check and uninstall', () => {
  for (const header of ['[features]', '[features] # mine', ' [ features ]', '["features"]']) {
    for (const table of ['', ...USER_TABLES]) {
      const original = `${header}\nfoo = true\n${table}`
      const enabled = enableCodexHooksFeatureText(original).content
      assert.equal(enabled.match(/features/g)!.length, 1, enabled)
      assert.equal(isCodexHooksFeatureEnabled(enabled), true, enabled)
      assert.equal(isCodexHooksFeatureEnabled(original), false)
      assert.ok(enabled.includes(table))
      assert.equal(disableCodexHooksFeatureText(enabled), original)
    }
  }
})

test('the second table an older version wrote is dropped, leaving the text the user had', () => {
  const extra = '[features]\nhooks = true\n'
  for (const header of ['[features] # mine', '[ features ]', '["features"]']) {
    for (const table of ['', ...USER_TABLES]) {
      const original = `${header}\nfoo = true\n${table}`
      const broken = `${original}\n${extra}`
      assert.equal(disableCodexHooksFeatureText(broken), original)
      const reinstalled = enableCodexHooksFeatureText(broken)
      assert.equal(reinstalled.content.match(/features/g)!.length, 1)
      assert.equal(reinstalled.added, true)
      assert.equal(disableCodexHooksFeatureText(reinstalled.content), original)
    }
  }
  const ownHooks = '[features] # mine\nhooks = true\n'
  assert.equal(disableCodexHooksFeatureText(`${ownHooks}\n${extra}`), ownHooks)
  const notOurs = '[features]\nfoo = true\n\n[features]\nhooks = true\nbar = true\n'
  assert.equal(disableCodexHooksFeatureText(notOurs), notOurs)
})
