import { contextBridge, ipcRenderer } from 'electron'
import { createRendererApi } from '#shared/ipc/renderer-api.ts'

contextBridge.exposeInMainWorld('electronAPI', createRendererApi(ipcRenderer))
