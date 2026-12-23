import * as path from 'node:path'
import { bridgeName, nodeCommand, type ProjectMcpInstallOptions } from './client.ts'
import { jsonMcpClient } from './json-client.ts'

const legacyEntry = (options: ProjectMcpInstallOptions) => ({ type: 'local', command: [options.nodeExecutable, options.bridgePath] })

export const openCodeMcpClient = jsonMcpClient({
  name: 'OpenCode',
  configFile: ['opencode.json'],
  detect: (projectPath, userDirs, exists) => exists(path.join(projectPath, 'opencode.json')) || exists(userDirs.opencode.path),
  parentKey: 'mcp',
  entry: options => ({ ...legacyEntry(options), enabled: true }),
  // Extra keys (env, headers, ...) mean the user customized the entry: never treat it as ours.
  looksLikeOurs: entry => Object.keys(entry).every(key => ['type', 'command', 'enabled'].includes(key))
    && entry.type === 'local' && Array.isArray(entry.command) && entry.command.length === 2
    && nodeCommand(entry.command[0]) && bridgeName(entry.command[1]),
  legacy: { key: 'servers', entry: legacyEntry },
})
