import type { ProxiedSession } from '../../electron/plugin-session-egress.ts'

/** 像 Electron 的 session 一樣：設定成功之後才問得到 proxy。 */
export function fakeProxiedSession(setProxy: ProxiedSession['setProxy'] = async () => {}): ProxiedSession {
  let active = 'DIRECT'
  return {
    setProxy: async config => {
      await setProxy(config)
      active = `PROXY ${new URL(config.proxyRules).host}`
    },
    resolveProxy: async () => active,
  }
}
