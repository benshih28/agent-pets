import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'
import { ipcRenderer } from 'electron'

ipcRenderer.on(PLUGIN_IPC.hostPort.channel, event => {
  const port = event.ports[0]
  if (!port) return
  window.postMessage('agent-pets-plugin-host-port', window.location.origin, [port])
})
