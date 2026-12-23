import { createPinia, setActivePinia } from 'pinia'
import { createRenderer, defineComponent, nextTick } from 'vue'
import type { ElectronAPI } from '#shared/ipc/contract.ts'
import { installBackend } from '../../src/backend.ts'
import { fakeElectronAPI, type ApiOverrides, type FakeElectronAPI } from './fake-electron-api.mts'

const { createApp } = createRenderer<object, object>({
  patchProp: () => {}, insert: () => {}, remove: () => {},
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setText: () => {}, setElementText: () => {}, parentNode: () => null, nextSibling: () => null,
})

export function useFakeBackend(overrides: ApiOverrides = {}): FakeElectronAPI {
  const fake = fakeElectronAPI(overrides)
  installBackend(fake.api as ElectronAPI)
  return fake
}

export function mountComposable<T>(setup: () => T): { result: T; unmount: () => void } {
  const pinia = createPinia()
  setActivePinia(pinia)
  let result!: T
  const app = createApp(defineComponent({ setup() { result = setup(); return () => null } }))
  app.use(pinia)
  app.mount({})
  return { result, unmount: () => app.unmount() }
}

export async function flush(rounds = 8): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await nextTick()
    await Promise.resolve()
  }
}
