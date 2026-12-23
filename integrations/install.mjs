#!/usr/bin/env node

import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)

const TARGETS = {
  '--opencode': 'opencode',
  '--codex': 'codex',
  '--claude-code': 'claudeCode',
}

let setup
let environment
try {
  environment = await import('../electron/setup-environment.ts')
  setup = {
    ...await import('../electron/integrations/registry.ts'),
    ...await import('../electron/integrations/node-runtime.ts'),
  }
} catch (error) {
  console.error('Could not load the Agent Pets installer.')
  console.error('Run this from a repository checkout with a Node.js version that satisfies engines.node in package.json.')
  console.error(String(error && error.message ? error.message : error))
  process.exit(1)
}

environment.configureSetupEnvironment({
  integrationsDir: () => here,
  nodePath: () => (process.platform === 'win32' ? process.execPath : null),
})

const unknown = args.filter(arg => !Object.hasOwn(TARGETS, arg) && !['--uninstall', '--everything', '--list', '--all'].includes(arg))
if (unknown.length > 0) {
  console.error(`Unknown option: ${unknown.join(' ')}`)
  process.exit(2)
}
const flags = [...new Set(args.filter(arg => Object.hasOwn(TARGETS, arg)))]
if (flags.length > 1) {
  console.error(`Choose only one target: ${flags.join(' ')}`)
  process.exit(2)
}

if (args.includes('--list')) {
  for (const [flag, target] of Object.entries(TARGETS)) console.log(`${flag}  (${target})`)
  process.exit(0)
}

const uninstall = args.includes('--uninstall')
const everything = args.includes('--everything')
const target = flags.length > 0 ? TARGETS[flags[0]] : undefined

try {
  if (uninstall) {
    await setup.uninstallIntegration(target ?? (everything ? 'all' : undefined))
    console.log('Agent Pets integrations removed. Restart your coding tools.')
  } else {
    if (target !== 'opencode') {
      // Resolve Node.js up front so a missing install fails before any file is touched.
      await setup.prepareNodeForInstall()
    }
    const results = await setup.installIntegration(target)
    for (const result of results) {
      console.log(`${result.status === 'written' ? 'wrote     ' : 'unchanged '} ${result.path}`)
      if (result.backupPath) console.log(`  backup: ${result.backupPath}`)
    }
    console.log('Done. Restart your coding tools for the hooks to load.')
  }
} catch (error) {
  console.error(String(error && error.message ? error.message : error))
  process.exit(1)
}
