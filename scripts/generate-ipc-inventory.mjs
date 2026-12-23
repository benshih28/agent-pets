import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { IPC } from '#shared/ipc/contract.ts'
import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const inventoryPath = resolve(root, 'docs/security/ipc-inventory.md')

const SENDERS = {
  pet: '寵物視窗 main frame',
  panel: '設定面板 main frame',
  app: '寵物或設定面板 main frame',
}

export function ipcInventoryRows() {
  return Object.entries(IPC).flatMap(([group, members]) => Object.entries(members)
    .map(([member, { kind, channel, sender }]) => ({ group, member, kind, channel, sender })))
}

export function renderIpcInventory() {
  const rows = ipcInventoryRows()
  const requests = rows.filter(row => row.kind !== 'event')
  const events = rows.filter(row => row.kind === 'event')
  return [
    '# IPC 安全清單',
    '',
    `由 \`node scripts/generate-ipc-inventory.mjs --write\` 從契約表 \`shared/ipc/contract.ts\` 產生；目前 ${requests.length} 個請求頻道、${events.length} 個推送頻道。preload、型別與主程序註冊都由同一張表導出，所以漏接 handler 無法編譯。`,
    '',
    '## renderer → 主程序',
    '',
    '寄件者由 `electron/ipc/register.ts` 統一驗證：必須是可信 URL 的 main frame，且 webContents 屬於下列視窗。`invoke` 不符時拋出錯誤，`send` 不符時忽略。`tests/ipc-contract.test.mts` 對每個頻道窮舉寄件者。',
    '',
    'handler 收到的參數型別一律是 `unknown`，沒有驗證就使用會編譯失敗；驗證規則寫在 `electron/ipc/` 對應的檔案，並由各自的測試固定。',
    '',
    '| 頻道 | 類型 | 允許的寄件者 | electronAPI | 群組 |',
    '| --- | --- | --- | --- | --- |',
    ...requests.map(row => `| \`${row.channel}\` | \`${row.kind}\` | ${SENDERS[row.sender]} | \`${row.member}\` | \`${row.group}\` |`),
    '',
    '## 主程序 → renderer',
    '',
    '| 頻道 | electronAPI | 群組 |',
    '| --- | --- | --- |',
    ...events.map(row => `| \`${row.channel}\` | \`${row.member}\` | \`${row.group}\` |`),
    '',
    '## 插件頁面與插件宿主',
    '',
    '寄件者是不受信任的插件內容，定義在 `shared/ipc/plugin-contract.ts`，不經過視窗寄件者規則。',
    '',
    `- \`${PLUGIN_IPC.api.channel}\`（invoke）：只接受 main frame，再由 \`PluginPanelViewController.handleApiRequest\` 驗證目前 active WebContents、方法 allowlist、JSON 形狀與訊息大小；不符時回 \`not_permitted\`。`,
    `- \`${PLUGIN_IPC.initialTheme.channel}\`（sendSync）：只回給目前開啟的插件頁面 main frame，其他一律回 \`null\`。`,
    `- \`${PLUGIN_IPC.themeChanged.channel}\`、\`${PLUGIN_IPC.uiMessage.channel}\`（推送）：只送往目前開啟的插件頁面。`,
    `- \`${PLUGIN_IPC.hostPort.channel}\`（postMessage）：把 MessagePort 轉移給插件宿主視窗。`,
    '',
  ].join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const expected = renderIpcInventory()
  if (process.argv.includes('--write')) {
    mkdirSync(resolve(root, 'docs/security'), { recursive: true })
    writeFileSync(inventoryPath, expected)
    process.stdout.write(`Wrote IPC inventory (${ipcInventoryRows().length} channels).\n`)
  } else if (process.argv.includes('--check')) {
    let current = ''
    try { current = readFileSync(inventoryPath, 'utf8') } catch {}
    if (current !== expected) {
      process.stderr.write('IPC inventory is stale. Run node scripts/generate-ipc-inventory.mjs --write.\n')
      process.exitCode = 1
    } else {
      process.stdout.write(`IPC inventory matches ${ipcInventoryRows().length} channels.\n`)
    }
  } else {
    process.stdout.write(expected)
  }
}
