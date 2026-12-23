import * as path from 'node:path'
import { bridgeName, nodeCommand } from './client.ts'
import { jsonMcpClient } from './json-client.ts'

export const claudeMcpClient = jsonMcpClient({
  name: 'Claude Code',
  configFile: ['.mcp.json'],
  detect: (projectPath, userDirs, exists) => exists(path.join(projectPath, '.mcp.json'))
    || exists(path.join(projectPath, '.claude')) || exists(userDirs.claude.path),
  parentKey: 'mcpServers',
  entry: options => ({ type: 'stdio', command: options.nodeExecutable, args: [options.bridgePath] }),
  // Extra keys (env, headers, ...) mean the user customized the entry: never treat it as ours.
  looksLikeOurs: entry => Object.keys(entry).every(key => ['type', 'command', 'args'].includes(key))
    && entry.type === 'stdio' && nodeCommand(entry.command)
    && Array.isArray(entry.args) && entry.args.length === 1 && bridgeName(entry.args[0]),
})
