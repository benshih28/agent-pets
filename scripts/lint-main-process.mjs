#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

// URL.pathname 在 Windows 會變成 `/C:/...`，再被 join 成 `C:\C:\...`；fileURLToPath 才是跨平台的轉法。
const root = fileURLToPath(new URL('..', import.meta.url))
const problems = []

const main = readFileSync(join(root, 'electron/main.ts'), 'utf8')
if (!/installCrashGuard\(/.test(main)) problems.push('electron/main.ts must install the crash guard (uncaughtException / unhandledRejection)')
if (!/whenReady\(\)\.then\([\w.]+\)\.catch\(/.test(main)) problems.push('app.whenReady() chain must end with .catch()')

for (const file of readdirSync(join(root, 'electron'), { recursive: true })) {
  const path = String(file).replaceAll('\\', '/')
  if (!path.endsWith('.ts') || path === 'main/native-dialogs.ts') continue
  if (/\bdialog\.show\w+\(/.test(readFileSync(join(root, 'electron', path), 'utf8'))) {
    problems.push(`electron/${path}: open native dialogs through nativeDialogs so the panel knows a dialog is open`)
  }
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const electronNode = execFileSync(createRequire(import.meta.url)('electron'), ['-p', 'process.versions.node'], {
  encoding: 'utf8',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
}).trim()
if (!semver.satisfies(electronNode, pkg.engines.node)) {
  problems.push(`Electron ${pkg.devDependencies.electron} bundles Node ${electronNode}, which does not satisfy engines.node ${pkg.engines.node}; upgrade electron`)
}

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('main-process lint passed')
