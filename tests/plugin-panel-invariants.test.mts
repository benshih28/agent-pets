import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PluginPanelViewController, type PluginPanelNativeView, type PluginPanelViewSession } from '../electron/plugin-panel-view.ts'
import { PluginUiMessageGuard } from '../electron/plugin-ui-messages.ts'
import { seededRandom } from './support/seeded.mts'
import { fakeProxiedSession } from './support/fake-proxied-session.mts'

const bounds = { x: 0, y: 0, width: 100, height: 100 }

test('seeded random open/close races keep one live view, one token and one protocol registration per partition', async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const random = seededRandom(seed)
    const live = new Set<PluginPanelNativeView>()
    const tokens = new Set<string>()
    const registrations = new Map<string, number>()
    let sequence = 0
    const parent = {
      isDestroyed: () => false,
      isVisible: () => true,
      addChildView: (view: PluginPanelNativeView) => { live.add(view) },
      removeChildView: (view: PluginPanelNativeView) => { live.delete(view) },
    }
    const controller = new PluginPanelViewController({
      preloadPath: '/preload.js',
      tokensCss: '',
      getParentWindow: () => parent,
      createSession: (partition): PluginPanelViewSession => ({
        protocol: { handle: () => { registrations.set(partition, (registrations.get(partition) ?? 0) + 1) } },
        webRequest: { onBeforeRequest: () => {} },
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        clearStorageData: async () => {},
        ...fakeProxiedSession(async () => { if (random.chance(0.1)) throw new Error('proxy') }),
        on: () => {},
      }),
      createView: () => ({
        webContents: {
          setWebRTCIPHandlingPolicy: () => {},
          setWindowOpenHandler: () => {},
          on: () => {},
          loadURL: async () => {},
          send: () => {},
          destroy: () => {},
          isDestroyed: () => false,
        },
        setBounds: () => {},
        setVisible: () => {},
      }),
      createToken: () => {
        const token = `123e4567-e89b-42d3-a456-${String(++sequence).padStart(12, '0')}`
        tokens.add(token)
        return token
      },
      revokeToken: (_pluginId, token) => { assert.ok(tokens.delete(token), 'token revoked once') },
      pluginRootForToken: () => null,
      messageGuard: new PluginUiMessageGuard(() => 1),
      onApiRequest: () => ({ ok: true }),
    })
    let openToken = 0
    let newest = 0
    const pending: Array<Promise<unknown>> = []
    for (let step = 0; step < 100; step += 1) {
      const stale = openToken > 1 ? 1 + random.int(openToken - 1) : 0
      switch (random.int(5)) {
        case 0: {
          newest = ++openToken
          pending.push(controller.open({
            pluginId: random.pick(['alpha', 'beta']), entry: 'index.html', revision: '1', openToken: newest, bounds,
          }))
          break
        }
        case 1: controller.close('closed'); break
        case 2: {
          const before = controller.activePluginId()
          controller.close('closed', stale)
          assert.equal(controller.activePluginId(), before, 'stale close is ignored')
          break
        }
        case 3: assert.equal(controller.setBounds(stale, bounds), false); break
        default: await Promise.resolve()
      }
      assert.ok(live.size <= 1 && tokens.size <= 1)
      assert.equal(live.size, controller.activePluginId() ? 1 : 0)
    }
    await Promise.all(pending)
    controller.close()
    assert.equal(tokens.size + live.size, 0)
    assert.ok([...registrations.values()].every(count => count === 1))
  }
})
