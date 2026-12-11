# Update Radar：X 帳號改為單一來源

日期：2026-12-11  
基準 commit：`adc40fe`（`feature/agent-updates-radar`）  
基準版本：`update-radar` `0.4.2`（外掛庫 PR #25 未合併）  
完成版本：`update-radar` `0.4.3`

## 問題與範圍

外掛庫維護者審查 0.4.2 時指出：追蹤帳號已換過三次（`tibo-x` → `x-ajambrosino` → `x-thsottiaux`），每次都要手動改 `dist/core.js`、`dist/main.js`、`ui/panel.js`、`ui/index.html` 約 17 處寫死的字串，根因是帳號沒有單一來源。要求改成以 `username` 為唯一來源後出 0.4.3。

## 修正

- `dist/core.js`：只有 `X_PROFILE_USERNAME` 寫帳號，`xProfileSource(username)` 推導 id、label、url、publicUrl。
- `dist/main.js`：通知改以 `definition.kind === 'x-public-profile'` 判斷，標題用 `${definition.label} 發了新貼文／新續文`；`emptySource` 對有 username 的來源多帶 `username`，面板因此能從狀態取得。
- `ui/panel.js`：移除 `X_PROFILE_USERNAME` 與 `labels` 裡的帳號；新增 `xProfileSource`／`xProfileUsername`／`xProfileLabel`／`renderXProfileLabels`。來源與貼文判斷改看 `provider === 'x'`；顯示文字、aria-label、頭像字母（`username[0]` 大寫）都由狀態推導。username 不符合 X 帳號格式時一律視為沒有：顯示 `X`，`safeSourceUrl` 不接受任何 x.com 連結。
- `ui/index.html`：不再寫帳號；總覽區塊 aria-label 與篩選選項由面板在每次收到狀態後填入。
- 獨立 CLI：`src/config.mjs` 同樣由單一 `X_PROFILE_USERNAME` 推導，`src/cli.mjs` 的啟動訊息改用 label。

## 驗證

| Gate | 結果 |
|---|---|
| `tests/update-radar-plugin.test.mts` | 94／94 通過，新增 3 項：打包內容（`dist/`、`ui/`）只出現一次帳號且其餘欄位皆推導；複製外掛改 username 後打包內容不含舊帳號，且 runtime 送給面板的狀態帶新 id／label／username；面板 helper 由狀態推導 label，缺 username 或格式不符時回到 `X` |
| `update-radar` 測試 | 36／36 通過 |
| 根目錄單元測試 | 1953 個，1950 通過、2 略過；失敗 1 個為既有的 `quota-parsing.test.mts` Codex `auth.json` 刷新，與本次無關 |
| `tsc -p tsconfig.tests.json` | 24 個錯誤，與改動前相同 |
| eslint | `update-radar/` 未宣告 browser globals 的既有 `no-undef`；`panel.js` 因新增兩個 `document.querySelector` 多 2 筆同類錯誤，其他檔案數量不變 |
| 換行字元檢查 | 通過 |

## 安全檢查

- 未新增網路或連結主機；x.com 連結仍只接受目前帳號的 `/status/<id>`。
- 面板從狀態取得的 username 先以 `^[A-Za-z0-9_]{1,15}$` 驗證再組 RegExp，格式不符時拒絕所有 x.com 連結。

## 殘留風險

- 面板第一次收到 0.4.2 以前格式的已存狀態（來源沒有 `username`）時，X 名稱會短暫顯示 `X`，主程序送出新狀態後即更新。
- 未在 App 內以 Electron 實機確認面板畫面；macOS／Linux 未測。
- 獨立網頁 `update-radar/public/` 不在外掛包內，仍寫死帳號，未在本次範圍。

## 版本

外掛 patch 升級：`update-radar` `0.4.2` → `0.4.3`（外掛庫維護者要求、使用者同意發新 PR）。
