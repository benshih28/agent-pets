# Phase 5：面板頁錯誤保留 `error.code`（issue #55 衍生）

狀態：通過（Phase 2–5 完成後一次升 patch，本 phase 不升版）
開始：2026-12-11 17:12（UTC+8，回填：Phase 4 實作期間收到的追加範圍，最早的相關檔案修改證據 17:12）
完成：2026-12-11 18:20（UTC+8）
基準：`feat/local-ports-api` @ `39f12bf` 加上本工作樹的 Phase 4 未提交修改，`package.json` 版本 1.14.7，未修改版本號

## 問題與根因

文件與 `agent-pets-plugin.d.ts` 承諾面板頁的失敗呼叫會 reject 一個帶 `code` 的 `Error`，但實際上 `error.code` 是 `undefined`。

- 橋接層（`electron/plugin-panel-view-bridge.ts`）在 preload 的 isolated world 建立 `Object.assign(new Error(code), { code })`。
- `contextBridge.exposeInMainWorld('agentPetsPlugin', api)` 跨 world 複製 `Error` 時只保留 `message` 與 `stack`，自訂屬性被丟掉；頁面看到的 `error.code` 是 `undefined`，只有 `error.message`（等於錯誤碼）。
- 受害者是所有讀 `error.code` 的範例（`break-reminder`、`panel-demo`）；`port-manager` 靠 `error.code ?? error.message` 繞過。

資料不變量：每一個有碼的錯誤都滿足 `message === code`，而且 `code ∈ PLUGIN_ERROR_CODES`。所以不需要改任何呼叫端，只要在頁面的 main world 把「message 是已知錯誤碼」的錯誤重建成帶 `code` 的 `Error`。

## 修正

- `electron/plugin-panel-api-main-world.ts`：`installPluginPanelApi(rawApi, codes, target = globalThis)`，完全自給自足（會被序列化到 main world 執行，不能引用模組作用域）。遞迴包裝 raw API 的每個函式：同步 throw 與 Promise reject 的 `message` 若在 `codes` 內，就在 main world 重新丟出 `Object.assign(new Error(message), { code: message })`；其他值（包含 `onMessage`／`onDidChange` 回傳的取消訂閱函式、非錯誤碼的錯誤）原樣通過。結果物件遞迴 `Object.freeze`，`window.agentPetsPlugin` 以不可寫、不可設定的屬性定義。
- `electron/plugin-ui-preload.ts`：改用 `contextBridge.executeInMainWorld({ func: installPluginPanelApi, args: [api, PLUGIN_ERROR_CODES] })`。raw API 不會以任何名稱出現在 `window` 上。
- 在 Electron 43 實測可行：函式引數可以跨橋傳入（由橋代理），`vite build` 後的 preload 中該函式仍是自給自足的（沒有編譯器注入的輔助函式）。
- 查詢 `Set` 的成本：建立 O(|codes|)，每次錯誤查詢 O(1)；包裝樹只在載入時建立一次。

## 同類搜尋

- `contextBridge.exposeInMainWorld` 共兩處：`plugin-ui-preload.ts`（已修）與 `electron/preload.ts` 的 `electronAPI`。
- `electronAPI` 的失敗經由 `ipcRenderer.invoke`，主程序丟出的錯誤本來就只剩 `message`；`src/` 內沒有任何呼叫端讀取被丟出錯誤的自訂屬性（搜尋 `.code` 的結果都是回傳結果物件的欄位，不是 `catch` 到的 `Error`）。沒有真實相依，所以不修改。

## 隨之清理

- `docs/plugins/examples/port-manager/ui/panel.js`：移除繞過的註解與 `?? error.message`，改為 `error?.code`。
- `docs/plugins/panel-view.md`、`panel-view.zh-TW.md`：移除 Phase 3 加上的「錯誤沒有 `code`」說明，改為描述現況。
- `break-reminder`、`panel-demo` 沒有修改；它們讀 `error.code` 的程式碼現在會拿到值。

## 驗證

| 項目 | 結果 |
|---|---|
| 單元測試 `tests/plugin-panel-api-main-world.test.mts`（7 項） | 通過：已知錯誤碼（逐一涵蓋 `PLUGIN_ERROR_CODES`）、同步 throw、未知錯誤與非物件 throw 原樣通過、訊息只是包含錯誤碼不算、值與取消訂閱函式通過且樹被凍結、屬性不可寫不可設定、`vm` 新 context 內只用函式原始碼即可執行（證明自給自足） |
| 真實 Electron（`scripts/e2e-port-manager.mjs`） | 面板頁以程式化呼叫 `api.ports.openInBrowser` 得到的 rejection：`error instanceof Error`、`error.code === 'denied'`、`error.message === 'denied'` |

完整的 vue-tsc、lint、單元測試（1988／1949／0／39）、e2e（32/32）結果合併記錄在 Phase 4 報告。

## 檔案變更

| 路徑 | 狀態 |
|---|---|
| `electron/plugin-panel-api-main-world.ts`、`tests/plugin-panel-api-main-world.test.mts` | 新增 |
| `electron/plugin-ui-preload.ts` | 修改 |
| `docs/plugins/examples/port-manager/ui/panel.js`、`docs/plugins/panel-view.md`、`docs/plugins/panel-view.zh-TW.md` | 修改 |
| `scripts/e2e-port-manager.mjs` | 修改（新增檢查，與 Phase 4 同檔） |
| `docs/security/ipc-inventory.md` | 重新產生 |

## 既有測試的刻意變更

| 檔案 | 變更 | 原因 |
|---|---|---|
| `tests/ipc-inventory.test.mts` | preload 原始碼斷言由 `exposeInMainWorld('agentPetsPlugin', api)` 改為 `executeInMainWorld(...)`，並斷言不再使用 `exposeInMainWorld` | 暴露方式刻意改變，是這個 phase 的修正本身 |

## 殘餘風險

- 面板頁只有在載入時一次呼叫 `executeInMainWorld`；若 preload 在頁面腳本之後才執行，頁面會看不到 `window.agentPetsPlugin`。現有 preload 在文件建立前執行，e2e 已確認頁面腳本可用。
- 錯誤的 `stack` 是 main world 的重建堆疊，不含 preload 內部細節；這是預期的差異。
