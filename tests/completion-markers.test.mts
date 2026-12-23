import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, type Component } from 'vue'
import { FakeStorage } from './support/agent-store-harness.mts'
import { fakeElectronAPI } from './support/fake-electron-api.mts'
import { findAll, mountComponent, textOf, type FakeNode } from './support/sfc-mount.mts'
import { installBackend } from '../src/backend.ts'
import type { ElectronAPI } from '#shared/ipc/contract.ts'

// 寵物動畫要靠 Vite 注入的 `import.meta.env`，這裡只看完成標記，用空元件替換。
registerHooks({
  resolve: (specifier, context, nextResolve) => specifier.endsWith('/PetAnimation.vue')
    ? { url: 'data:text/javascript,export default { render: () => null }', shortCircuit: true }
    : nextResolve(specifier, context),
})

Object.assign(globalThis, {
  Element: class {},
  localStorage: new FakeStorage(),
  ResizeObserver: class { observe() {} disconnect() {} },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
})
Object.assign(document, { createElement: () => ({ style: {}, getContext: () => null, addEventListener() {}, setAttribute() {} }) })
installBackend(fakeElectronAPI().api as ElectronAPI)

const { useAgentStore } = await import('../src/stores/agentStore.ts')
const { default: DesktopPet } = await import('../src/components/DesktopPet.vue')
const { default: PetEdgePeekHandle } = await import('../src/components/desktop-pet/PetEdgePeekHandle.vue')

const hasClass = (name: string) => (node: FakeNode) => String(node.props.class ?? '').split(' ').includes(name)

async function markers(component: Component, props: Record<string, unknown>, names: string[], prepare: (store: ReturnType<typeof useAgentStore>) => void) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useAgentStore()
  prepare(store)
  const { root, unmount } = mountComponent(component, props, app => app.use(pinia))
  await nextTick()
  const shown = Object.fromEntries(names.map(name => [name, findAll(root, hasClass(name)).map(node => textOf(node).trim())]))
  unmount()
  store.$dispose()
  return shown
}

for (const [label, component, props, names, mode] of [
  ['the pet', DesktopPet, {}, ['unread-badge'], 'normal'],
  ['the mini pet', DesktopPet, {}, ['mini-status-count'], 'mini'],
  ['the edge handle', PetEdgePeekHandle, { freeze: true, lowFps: true, facing: 1 }, ['edge-peek-result-badge'], 'normal'],
] as const) {
  test(`${label} only renders completion markers while the preference is on`, async () => {
    for (const enabled of [true, false]) {
      const shown = await markers(component, props, [...names], store => {
        store.petWindowMode = { mode }
        store.completionMarkersEnabled = enabled
        store.unreadResults = { count: 2, hasError: false }
      })
      assert.deepEqual(shown, Object.fromEntries(names.map(name => [name, enabled ? ['2'] : []])))
    }
  })
}
