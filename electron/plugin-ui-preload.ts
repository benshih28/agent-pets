import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'
import { contextBridge, ipcRenderer } from 'electron'
import { createPluginPanelPublicApi } from './plugin-panel-view-bridge.ts'
import { installPluginPanelApi } from './plugin-panel-api-main-world.ts'
import { PLUGIN_ERROR_CODES } from '#shared/types/plugin-errors.ts'
import { PluginUserActivationGuard } from './plugin-user-activation.ts'
import { constructRootThemeSheet, createPluginThemeApplier, type PluginThemeDocument } from './plugin-theme-apply.ts'

for (const eventName of ['dragstart', 'dragenter', 'dragover', 'drop']) {
  window.addEventListener(eventName, event => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
}

const userActivation = new PluginUserActivationGuard()
for (const eventName of ['click', 'keydown'] as const) {
  window.addEventListener(eventName, event => {
    if (eventName === 'keydown') {
      if (event instanceof KeyboardEvent) userActivation.recordKeyboard(event)
      return
    }
    if (event instanceof MouseEvent) userActivation.recordClick(event)
  }, true)
}

function consumeUserActivation(): boolean {
  return userActivation.consume()
}

// 第一份快照以同步 IPC 取得，才能在頁面第一個 script 前生效；監聽先註冊，所以同步取值之後的推送一定比它新。
const applyThemeTokens = createPluginThemeApplier(document as unknown as PluginThemeDocument, constructRootThemeSheet)
ipcRenderer.on(PLUGIN_IPC.themeChanged.channel, (_event, snapshot: unknown) => applyThemeTokens(snapshot))
try {
  applyThemeTokens(ipcRenderer.sendSync(PLUGIN_IPC.initialTheme.channel))
} catch {}

function subscribe(channel: string) {
  return (listener: (value: unknown) => void): (() => void) => {
    const handler = (_event: unknown, value: unknown) => listener(value)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
  }
}

const api = createPluginPanelPublicApi({
  invoke: (method, args) => ipcRenderer.invoke(PLUGIN_IPC.api.channel, method, args),
  consumeUserActivation,
  onMessage: subscribe(PLUGIN_IPC.uiMessage.channel),
  onThemeChange: subscribe(PLUGIN_IPC.themeChanged.channel),
  onLocaleChange: subscribe(PLUGIN_IPC.localeChanged.channel),
  onDataChange: subscribe(PLUGIN_IPC.dataChanged.channel),
})

// contextBridge 複製 Error 時只保留 message 與 stack，所以在 main world 重建帶 code 的 Error。
contextBridge.executeInMainWorld({ func: installPluginPanelApi, args: [api, PLUGIN_ERROR_CODES] })
