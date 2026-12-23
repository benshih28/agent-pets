// ci-keychain-check.mjs 啟動的 Electron 主程序：真正的 safeStorage 加上 app 的 PluginSecretsStore。
import { app, safeStorage } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createSafeStorageEncryption, PluginSecretsStore } from '../electron/plugin-secrets.ts'

const [phase, userData, secret] = process.argv.slice(-3)
const PLUGIN = 'ci-keychain'
const KEY = 'apiKey'

app.setName('agent-pets-keychain-check')
app.setPath('userData', userData)

app.whenReady().then(() => {
  // 已安裝的插件一定有自己的目錄，PluginSecretsStore 不替它建。
  mkdirSync(join(userData, 'plugins', PLUGIN), { recursive: true })
  const encryption = createSafeStorageEncryption(safeStorage)
  const store = new PluginSecretsStore(userData, encryption)
  const result = {
    available: encryption.isEncryptionAvailable(),
    backend: process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : null,
  }
  try {
    if (phase === 'write') store.set(PLUGIN, KEY, secret, [KEY])
    else result.matches = store.get(PLUGIN, KEY, [KEY]) === secret
  } catch (error) {
    result.error = error.code ?? error.message
  }
  console.log(`KEYCHAIN_RESULT ${JSON.stringify(result)}`)
  // quit 而不是 exit：Windows 的加密金鑰寫在 Local State，要走正常關閉才會落盤。
  app.quit()
}).catch(error => {
  console.error(error)
  app.exit(1)
})
