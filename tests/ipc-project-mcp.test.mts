import { createPathPicker } from '../electron/ipc/path-picker.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createProjectMcpIpc } from '../electron/ipc/project-mcp.ts'
import { createProjectMcpService } from '../electron/project-mcp-service.ts'
import type { ProjectMcpRegistryStore } from '../electron/project-mcp-registry.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { fakeService } from './support/fake-service.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'


test('project MCP IPC preserves setup, list, remove, and forget contracts through injected services', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: string[] = []
  const panelWindow = fakeBrowserWindow({ isDestroyed: () => false })
  const tracked = new Set<string>()
  const registry = {
    register: (projectPath: string) => { calls.push(`register:${projectPath}`); tracked.add(projectPath) },
    has: (projectPath: string) => tracked.has(projectPath),
    list: () => ({ ok: true, projects: [] }),
    forget: (projectPath: string) => { calls.push(`forget:${projectPath}`); return true },
  }
  registerIpc(ipcMain, ipcWindows, { projectMcp: createProjectMcpIpc({
    paths: createPathPicker({
      isOpen: () => false,
      showOpenDialog: async () => ({ canceled: false, filePaths: ['test-project'] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => panelWindow),
    locale: () => 'zh-TW',
    projects: createProjectMcpService({
      ensureScript: () => calls.push('ensure'),
      installOptions: () => ({ nodeExecutable: 'node', bridgePath: 'bridge-script' }),
      registry: fakeService<ProjectMcpRegistryStore>(registry),
      setup: {
        plan: (projectPath: string) => {
          calls.push(`plan:${projectPath}`)
          return { ok: true, projectPath, isGitRepo: false, clients: [] }
        },
        install: (projectPath: string, _options: unknown, selection: unknown) => {
          calls.push(`install:${projectPath}:${JSON.stringify(selection)}`)
          return { ok: true, projectPath, results: [{ client: 'claude', status: 'installed', configPath: 'x' }] }
        },
        remove: (projectPath: string) => {
          calls.push(`remove:${projectPath}`)
          return { ok: true, projectPath, results: [] }
        },
      },
    }),
  }) })

  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)
  assert.deepEqual([...handlers.keys()], [
    IPC.projectMcp.setupProjectMcp.channel,
    IPC.projectMcp.applyProjectMcp.channel,
    IPC.projectMcp.listProjectMcp.channel,
    IPC.projectMcp.removeProjectMcp.channel,
    IPC.projectMcp.forgetProjectMcp.channel,
  ])
  const request = { projectPath: 'test-project', clients: ['claude'], localOnly: true }
  assert.deepEqual(await invoke(IPC.projectMcp.applyProjectMcp.channel, request), {
    ok: false, results: [], error: 'Project folder was not chosen in this session',
  })
  assert.deepEqual(await invoke(IPC.projectMcp.setupProjectMcp.channel), { ok: true, projectPath: 'test-project', isGitRepo: false, clients: [] })
  assert.equal((await invoke(IPC.projectMcp.applyProjectMcp.channel, { ...request, clients: ['bogus'] }) as { ok: boolean }).ok, false)
  assert.equal((await invoke(IPC.projectMcp.applyProjectMcp.channel, { ...request, localOnly: 'yes' }) as { ok: boolean }).ok, false)
  assert.equal((await invoke(IPC.projectMcp.applyProjectMcp.channel, { ...request, clients: [] }) as { ok: boolean }).ok, false)
  assert.equal((await invoke(IPC.projectMcp.applyProjectMcp.channel, request) as { ok: boolean }).ok, true)
  assert.deepEqual(await invoke(IPC.projectMcp.listProjectMcp.channel), { ok: true, projects: [] })
  assert.deepEqual(await invoke(IPC.projectMcp.removeProjectMcp.channel, '/not/tracked'), {
    ok: false, projectPath: '/not/tracked', results: [], error: 'Project folder is not tracked',
  })
  assert.deepEqual(await invoke(IPC.projectMcp.removeProjectMcp.channel, 'test-project'), { ok: true, projectPath: 'test-project', results: [] })
  assert.deepEqual(await invoke(IPC.projectMcp.forgetProjectMcp.channel, 'test-project'), { ok: true, removed: true })
  assert.deepEqual(calls, [
    'ensure',
    'plan:test-project',
    'ensure',
    'register:test-project',
    'install:test-project:{"clients":["claude"],"localOnly":true,"updateStale":false}',
    'ensure',
    'ensure',
    'remove:test-project',
    'forget:test-project',
    'forget:test-project',
  ])
})
