import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createPluginFeedIpc, type PluginFeedIpcDependencies } from '../electron/ipc/plugin-feed.ts'
import type { PluginBadgeController } from '../electron/plugin-badges.ts'
import type { PluginEventSourceController } from '../electron/plugin-event-source.ts'
import type { PluginFeedController } from '../electron/plugin-feed.ts'
import type { PluginContext } from '../electron/main/plugin-contexts.ts'
import { fakeService } from './support/fake-service.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

function baseDeps(): PluginFeedIpcDependencies {
  return {
    suite: () => null,
    contexts: { get: () => null, isLinkHostAllowed: () => false, takeSkinFallbacks: () => [] },
    fallbackCopy: () => ({ title: '', body: '' }),
    openExternal: async () => undefined,
  }
}

// 只放本組測試會呼叫的控制器方法。
function suiteOf(members: { feed?: unknown; badges?: unknown; eventSource?: unknown }) {
  return () => members as NonNullable<ReturnType<PluginFeedIpcDependencies['suite']>>
}

test('plugin feed IPC keeps pet and panel sender scopes and bounded payload checks', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const completed: string[] = []
  const opened: string[] = []
  const notifications: string[] = []
  const pendingFallbacks = new Map([['plugin:plugin-a:blue-cat', {
    pluginId: 'plugin-a',
    pluginName: { 'zh-TW': '範例', 'en-US': 'Example' },
    skinName: { 'zh-TW': '藍貓', 'en-US': 'Blue Cat' },
  }]])
  const feed = {
    unreadCount: () => 3,
    complete: (id: string) => { completed.push(id); return true },
    listNotifications: () => [{ item: { id: 'feed-item-123', pluginId: 'plugin-a', link: 'https://example.test/report' } }],
    markRead: (id: string) => id === 'feed-item-123',
    markAllRead: (pluginId?: string) => pluginId === undefined ? 7 : 2,
    clear: (pluginId?: string) => pluginId === undefined ? 4 : 1,
    addSystemNotification: (pluginId: string, _pluginName: unknown, title: string, body: string) => {
      notifications.push(`${pluginId}:${title}:${body}`)
      return true
    },
  }
  const badges = { list: () => [{ id: 'badge' }] }
  const eventSource = { list: () => [{ id: 'source' }] }
  registerIpc(ipcMain, ipcWindows, { pluginFeed: createPluginFeedIpc({
    ...baseDeps(),
    suite: suiteOf({
      feed: fakeService<PluginFeedController>(feed),
      badges: fakeService<PluginBadgeController>(badges),
      eventSource: fakeService<PluginEventSourceController>(eventSource),
    }),
    contexts: {
      // IPC 只判斷插件在不在。
      get: pluginId => (pluginId === 'plugin-a' ? ({} as PluginContext) : null),
      isLinkHostAllowed: (pluginId, host) => pluginId === 'plugin-a' && host === 'example.test',
      takeSkinFallbacks: petIds => petIds.flatMap(petId => {
        const info = pendingFallbacks.get(petId)
        pendingFallbacks.delete(petId)
        return info ? [info] : []
      }),
    },
    fallbackCopy: () => ({ title: 'Fallback', body: 'Plugin skin changed' }),
    openExternal: async url => { opened.push(url) },
  }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)

  assert.deepEqual([...handlers.keys()], [
    IPC.pluginFeed.getPluginFeedUnreadCount.channel,
    IPC.pluginFeed.getPluginBadges.channel,
    IPC.pluginFeed.getPluginEventSourceStatuses.channel,
    IPC.pluginFeed.completePluginFeed.channel,
    IPC.pluginFeed.listPluginNotifications.channel,
    IPC.pluginFeed.markPluginNotificationRead.channel,
    IPC.pluginFeed.markAllPluginNotificationsRead.channel,
    IPC.pluginFeed.clearPluginNotifications.channel,
    IPC.pluginFeed.notifyPluginSkinFallback.channel,
    IPC.pluginFeed.openPluginFeedLink.channel,
  ])
  assert.equal(await invoke(IPC.pluginFeed.getPluginFeedUnreadCount.channel), 3)
  assert.deepEqual(await invoke(IPC.pluginFeed.getPluginBadges.channel), [{ id: 'badge' }])
  assert.deepEqual(await invoke(IPC.pluginFeed.getPluginEventSourceStatuses.channel), [{ id: 'source' }])
  assert.equal(await invoke(IPC.pluginFeed.completePluginFeed.channel, 'short'), false)
  assert.equal(await invoke(IPC.pluginFeed.completePluginFeed.channel, 'feed-item-123'), true)
  assert.deepEqual(completed, ['feed-item-123'])
  assert.deepEqual(await invoke(IPC.pluginFeed.listPluginNotifications.channel), {
    ok: true,
    value: [{ item: { id: 'feed-item-123', pluginId: 'plugin-a', link: 'https://example.test/report' } }],
  })
  assert.deepEqual(await invoke(IPC.pluginFeed.markPluginNotificationRead.channel, 'feed-item-123'), { ok: true, value: { read: true } })
  assert.deepEqual(await invoke(IPC.pluginFeed.markAllPluginNotificationsRead.channel), { ok: true, value: { marked: 7 } })
  assert.deepEqual(await invoke(IPC.pluginFeed.markAllPluginNotificationsRead.channel, 'plugin-a'), { ok: true, value: { marked: 2 } })
  assert.deepEqual(await invoke(IPC.pluginFeed.markAllPluginNotificationsRead.channel, { bad: true }), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await invoke(IPC.pluginFeed.clearPluginNotifications.channel), { ok: true, value: { removed: 4 } })
  assert.equal(await invoke(IPC.pluginFeed.notifyPluginSkinFallback.channel, ['plugin:plugin-a:blue-cat']), 1)
  assert.deepEqual(notifications, [
    'plugin-a:Fallback:Plugin skin changed',
  ])
  assert.equal(pendingFallbacks.size, 0)
  assert.equal(await invoke(IPC.pluginFeed.openPluginFeedLink.channel, 'feed-item-123'), true)
  assert.deepEqual(opened, ['https://example.test/report'])
  assert.equal(await invoke(IPC.pluginFeed.openPluginFeedLink.channel, 'bad'), false)
})

test('plugin badges can be read by the pet and by the panel (dashboard plugin tabs), nobody else', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const badges = { list: () => [{ id: 'badge' }] }
  registerIpc(ipcMain, ipcWindows, { pluginFeed: createPluginFeedIpc({
    ...baseDeps(),
    suite: suiteOf({ badges: fakeService<PluginBadgeController>(badges) }),
  }) })
  const get = handlers.get(IPC.pluginFeed.getPluginBadges.channel)!
  assert.deepEqual(await get(ipcEvent('pet')), [{ id: 'badge' }])
  assert.deepEqual(await get(ipcEvent('panel')), [{ id: 'badge' }])
  assert.throws(() => get(fakeIpcSource()), /Unauthorized/)
})
