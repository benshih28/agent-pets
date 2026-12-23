import { event } from './define.ts'

/**
 * 插件頁面與插件宿主用的頻道，和 electronAPI 的契約表分開：寄件者是不受信任的插件內容，
 * 由 `registerPluginViewIpc` 逐一比對目前開啟的 webContents，不走視窗寄件者規則。
 */
export const PLUGIN_IPC = {
  api: { kind: 'invoke', channel: 'plugin-panel-api', denied: Object.freeze({ ok: false, error: 'not_permitted' } as const) },
  /** sendSync：頁面第一個 script 執行前就要拿到主題。 */
  initialTheme: { kind: 'sync', channel: 'plugin-panel-theme-initial', denied: null },
  themeChanged: event<[snapshot: unknown]>('plugin-panel-theme-changed'),
  localeChanged: event<[locale: string]>('plugin-panel-locale-changed'),
  /** 只送主題名；資料要面板自己再讀。 */
  dataChanged: event<[topic: string]>('plugin-panel-data-changed'),
  uiMessage: event<[message: unknown]>('plugin-panel-ui-message'),
  /** 以 postMessage 轉移 MessagePort，只能送往插件宿主視窗。 */
  hostPort: { kind: 'port', channel: 'plugin-host-port' },
} as const
