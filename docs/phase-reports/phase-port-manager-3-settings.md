# Phase 3：設定、釘選停止通知、tray 暫停與徽章

> 分支：`feature/port-manager`（基準 `4695583`，App 1.14.8）
> 插件：`local-port-manager` 0.3.0（使用者確認 phase 3 後由 0.2.0 升級）

## 範圍

| 項目 | 內容 |
|---|---|
| settings | `language`（`auto`／`zh-TW`／`en-US`）、`pollSeconds`（30–600，預設 60）、`notifyNewServices`、`notifyPinnedStopped`、`badgePinnedStopped`、`badgeLan` |
| 釘選停止通知 | 上一次檢查還在執行、這次不見了的釘選服務合併成一則通知 |
| 指令與 tray | 「暫停通知 1 小時」「恢復通知」，兩個都放進 tray |
| 徽章 | 有停止的釘選服務時顯示「停 N」（`Off N`），否則在開啟設定時顯示「區網 N」（`LAN N`），都沒有就清除 |
| 面板 | 開啟時依 `language` 設定決定語言；Worker 透過 `ui.postMessage` 告知暫停狀態，面板顯示「通知已暫停到 HH:MM」 |

不在本 phase：「立即檢查」指令、暫停狀態跨重啟保留、打包簽章、README、正式驗收腳本。宿主程式沒有修改。

## 設計決定

- **settings 只用一個下拉選單**：宿主的設定表單把 enum 的原始值當選項文字，所以只有 `language` 用 enum，標題寫明「auto＝跟隨系統」；其他都用開關或數字。
- **規則與設定只有一份定義**：`core.js` 的 `SETTINGS` 表格；測試逐欄比對 `plugin.json` 的 `contributes.settings`（型別、enum、範圍、預設值）。
- **停止判斷用規則，不用 pid**：程式在兩次檢查之間重啟（pid 變了）仍算在執行。只有「上一次有在執行」的釘選規則才可能被判為停止，所以從沒執行過、剛被移除、或被忽略規則涵蓋的釘選都不會通知。忽略規則是否涵蓋已經不在的服務，由規則本身推出（`ruleIgnored`），不需要項目。
- **徽章計數與面板一致**：「停 N」就是面板上「未在執行」列的數量（同樣排除被忽略的）；「區網 N」只算自己的程式，排除系統服務與容器／WSL 轉發。
- **基準一律記錄**：通知開關關閉或暫停期間，Worker 照常更新「上一次看到的服務」，恢復後不會補發。
- **一個排程**：間隔改變時先取消舊排程再建立新的；值沒變就不動。
- **暫停只在記憶體**：重啟 App 會恢復通知，不需要改動 phase 2 的儲存格式。

## 驗證

| 檢查 | 結果 |
|---|---|
| `tests/port-manager-plugin.test.mts` | 54／54 通過（新增 16 項：settings 與 manifest 逐欄一致、標題長度、指令與 tray 互相引用、0.2.0 → 0.3.0 更新只新增 contributes 且不需額外勾選、settings 驗證與退回預設值、`settingsGet` 錯誤碼與型別檔比對、徽章在 1–999 與兩種語言都不超過 6 字、停止優先於區網、停止通知的長度上限、重啟不算停止、從沒執行／已移除／被忽略的釘選不通知、通知開關不補發、暫停剛好 1 小時的邊界與提早恢復、未知指令被忽略、徽章只在內容改變時更新且失敗後重試、區網計數的排除條件、間隔改 5 次後只剩 1 個排程、settings 讀取失敗仍輪詢、面板 hello 與 tray 指令） |
| `pnpm test:unit` | 2061 項：2058 通過、2 略過、1 失敗（同前兩個 phase 的 `quota-parsing` Codex 測試，與本 phase 無關） |
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm exec vite build` | 通過 |
| `git diff --check` | 通過 |
| 真實 Electron 驗收 | **72／72 通過**（macOS，離螢幕的隔離實例）；phase 1、2 的 61 項加上 phase 3 的 11 項 |

### 真實 Electron 的 phase 3 檢查

- 宿主接受 6 個設定值；把 `language` 設成 `en-US` 後，新服務通知的標題是「New local server」。
- 釘選一個子程序的連接埠、等 Worker 看到它在執行後結束它：收到一則「A pinned service stopped」，宿主的徽章清單顯示 `Off 1`、`tone: warning`。
- 從 **tray 選單** 點「暫停通知 1 小時」（直接呼叫宿主產生的選單項目的 `click`，與使用者點選相同的程式路徑）：面板顯示「通知已暫停到 下午10:45。」；之後啟動的 server 在 70 秒內沒有任何通知。
- 從 tray 點「恢復通知」：面板的暫停提示消失；新的 server 照常通知，暫停期間啟動的 server 沒有被補發。
- 以另一個 id 安裝沒有 phase 3 contributes 的 0.2.0 副本，再選擇 0.3.0 副本：安裝計畫是 `update`，新增的單位是 `contributes:badge`、`contributes:commands`、`contributes:tray`，`requiresReconsent: true`。`settings` 不是權限單位，所以不在清單中。

驗收腳本仍是暫存目錄中的副本（phase 4 正式放進 repo），repo 裡的 `scripts/e2e-port-manager.mjs` 沒有修改。

## 安全審查

- **權限沒有變**：仍是 `localPorts`、`schedule`、`storage`；只新增 contributes。測試確認加上 `network` 或 `links` 仍解析失敗。
- **設定值當成不可信任**：Worker 與面板都逐欄重建、檢查型別與範圍，不合法就用預設值；設定值不會被組成文字輸出（語言只用來選文案表）。
- **指令**：只處理兩個已宣告的 id，其他一律回傳 `false` 不動作；插件不能自己觸發指令（宿主規則）。
- **面板訊息**：Worker 只送 `{ type: 'status', snoozedUntil }`；面板只接受 `type === 'status'` 且 `snoozedUntil` 是 `null` 或未來的安全整數，其他訊息直接丟棄。面板關閉時訊息被丟棄，Worker 不會出錯。
- **徽章**：文字只來自內建文案與數字，不含程式名稱。
- **紀錄**：只記錄錯誤碼（`settings.get failed`、`badge.set failed`）。
- **依賴與密鑰**：沒有新增依賴；沒有憑證。

## 殘餘風險與缺口

- **面板不會即時套用語言**：面板頁 API 沒有 `settings.onChange`，所以改語言後要重新開啟面板。改設定時面板通常已關閉，影響不大。
- **實際檢查間隔可能比設定長**：宿主取「插件要求」「manifest 最小值 30 秒」「使用者全域最小值（預設 60 秒）」三者中最大的值，插件讀不到實際值。
- **暫停狀態重啟後消失**：依決定只存在記憶體。
- **徽章在 Mini、Edge 模式或寵物隱藏時看不到**：宿主規則。
- **tray 點擊是程式呼叫**：驗收直接呼叫宿主產生的選單項目 `click`，沒有用實體滑鼠點系統選單。
- **macOS 以外沒有實機驗證**。

## 版本建議

新增 6 個 settings key。宿主會保存使用者填的值，之後改名或移除都要做資料轉換，屬於持久化的公開介面，建議確認後插件升到 **0.3.0**。App 版本維持 1.14.8。
