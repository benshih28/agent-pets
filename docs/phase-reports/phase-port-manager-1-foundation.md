# Phase 1：本機連接埠管理插件骨架、繁中通知、白話錯誤碼與面板自動更新

> 分支：`feature/port-manager`（基準 `9c139c7`，App 1.14.8）
> 插件：`local-port-manager` 0.1.0（`port-manager/plugin/`）
> 上游 API：#55（#56、#58），後續缺口 #57

## 範圍

| 項目 | 內容 |
|---|---|
| 結構 | 仿照 `update-radar/`：`port-manager/plugin/plugin.json`、`dist/core.js`（純函式與文案，Worker 與面板共用）、`dist/main.js`（Worker）、`ui/{index.html,panel.js,panel.css}`；測試在 `tests/port-manager-plugin.test.mts` |
| 通知 | 標題與內文有 zh-TW、en-US；標題依數量變化（「有新的本機服務」「有 3 個新的本機服務」）；中文清單用「、」分隔 |
| 錯誤碼 | `list`／`openInBrowser`／`terminate` 的全部 reject 碼都有兩種語言的白話說明，內容是「發生什麼事＋可以怎麼做」；以 `<操作>.<錯誤碼>` → `<錯誤碼>` → 通用說明（附原始碼）的查表順序決定 |
| 自動更新 | 面板每 10 秒更新一次；相鄰兩次至少隔 7 秒，太快的手動更新改排在間隔結束時；同一時間只有一個請求；`rate_limited`、`port_inventory_unavailable` 以 15／30／60 秒退避；`not_permitted`、`disabled` 停止自動更新，直到使用者手動重新整理；頁面隱藏時不排程 |
| 畫面 | 以 `pid:port:bind` 為鍵沿用未變的列，只更新 id 與「啟動於」文字；清單有變化時保留焦點與捲動位置；顯示「最後更新 N 秒前」；按鈕在按下時才讀最新 id |

不在本 phase：搜尋、篩選、分組、釘選、忽略清單、settings、tray、badge、打包簽章、README。宿主程式（`electron/`、`src/`）與上游範例 `docs/plugins/examples/port-manager/` 都沒有修改。

## 設計決定

- **插件 id 用 `local-port-manager`**：和上游範例 `port-manager` 同時安裝時不會撞 id，儲存目錄也分開。
- **面板自己呼叫 `list()`，Worker 只負責通知**：`id` 從呼叫 `list()` 起算只有效 30 秒，Worker 每 30 秒輪詢一次，推給面板的 id 會剛好過期。
- **額度推導**：`ports.list` 每插件每 60 秒 12 次，Worker 和面板共用。滑動視窗含兩端，間隔 g 的呼叫在 60 秒內最多 ⌊60000 ÷ g⌋ + 1 次：Worker 30 秒 → 3 次、面板最小間隔 7 秒 → 9 次，合計 12。測試以 `callsPerMinute()` 驗證這個不等式，並確認面板的更新間隔小於 id 效期。
- **語系**：App 的語言設定（`desktopPreferences.locale`）不會交給插件。Worker 與面板都用 `navigator.language`（系統語系），兩邊一致；取不到時預設 zh-TW。所以如果使用者的系統是英文、但 App 設成中文，插件會顯示英文。phase 3 的 settings 會加入語言覆寫。

## 驗證

| 檢查 | 結果 |
|---|---|
| `tests/port-manager-plugin.test.mts` | 20／20 通過（manifest 解析與加上 `network`／`links` 後解析失敗、額度不等式、語系、錯誤碼與 `agent-pets-plugin.d.ts` 的 Rejects 逐一比對、terminate 結果、通知長度上限、Worker 基準與靜默錯誤、排程器的間隔／延後／合併／退避／停止／隱藏、只用 DOM 文字 API、長名稱省略號） |
| 上游範例測試 `tests/plugin-example-port-manager.test.mts` | 6／6 通過（未受影響） |
| `pnpm test:unit` | 2027 項：2024 通過、2 略過、1 失敗。失敗的是 `tests/quota-parsing.test.mts`「Codex refresh rewrites only the token fields…」，單獨執行也失敗；這個檔案和本 phase 的檔案沒有任何引用關係，錯誤訊息和本機 CLI 登入狀態有關，判斷為環境造成的既有問題 |
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm exec vite build` | 通過 |
| `pnpm check:design:strict` | 通過（0 個問題）；但這個檢查只掃 `src/**`，不涵蓋插件 CSS。插件 CSS 用到的 token 已逐一確認存在於 `tokens.css` 或 `--ap-*` 契約 |
| `git diff --check` | 通過 |
| 真實 Electron 驗收 | **44／44 通過**（macOS，離螢幕的隔離實例） |

### 真實 Electron 驗收的做法

`scripts/e2e-port-manager.mjs` 寫死了範例的路徑與 id。本 phase 沒有修改它，而是複製一份到暫存目錄，只做以下調整：

1. 路徑改成 `port-manager/plugin`，id 改成 `local-port-manager`。
2. 操作結果改讀 `#notice`（範例寫在 `#status`）。
3. 未受信任點擊與冷卻鎖定改為比對白話文案（範例比對原始碼 `denied`）。
4. 重新整理後改為等待超過最小間隔（範例用「列元素被換掉」判斷，但本插件會刻意沿用未變的列）。

安全相關的判斷（瀏覽器開啟次數、對話框次數、程序存活、sink 收到的位元組、紅隊 H1／H2／M3）完全沒有改動。通過的重點項目：

- Worker 通知是繁中：`{"title":"有新的本機服務","body":"node :<port>"}`，基準輪詢不通知。
- 未受信任的點擊不開啟任何網址，面板顯示「需要你親自點按鈕才能開啟」；受信任的點擊只開 `http://127.0.0.1:<port>/`。
- 結束：取消只跳一次宿主對話框、伺服器仍在；確認只結束指定的子程序；連續取消 3 次後的下一次呼叫不跳對話框，面板顯示冷卻說明。
- 面板頁的 HTTP、WebRTC UDP／TCP、WebTransport 都送不出本機；紅隊 H1／H2／M3 全部通過。

## 安全審查

- **權限沒有擴大**：只宣告 `localPorts`（list／openInBrowser／terminate）、`schedule`、`feed`、`panelView`；沒有 `network`、`links`、`storage`。測試確認加上 `network` 或 `links` 會解析失敗。
- **不可信任的輸出**：程序名稱等宿主資料一律以 `textContent` 顯示；測試掃描插件所有檔案，沒有 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`document.write`、`eval`、`new Function`。焦點還原用的選擇器值經過 `CSS.escape`。
- **只送 id**：按鈕只把宿主發的 `id` 交回宿主，網址與 pid 都由宿主決定；按下時才讀最新 id。
- **資源**：同一時間只有一個 `list()`；Worker 與面板合計不超過宿主上限；被限流時退避，不重複打。
- **紀錄**：Worker 只記錄錯誤碼（`ports.list failed: <code>`），不記錄程序名稱或連接埠；記錄失敗不會讓輪詢中斷。
- **依賴與密鑰**：沒有新增依賴（`package.json`、`pnpm-lock.yaml` 未變動），所以不需要依賴稽核；新增檔案沒有憑證或 token。

## 殘餘風險與缺口

- **語系**：插件拿不到 App 的語言設定，只能跟著系統語系（見上文）。
- **自動更新沒有實機證據**：沒有在 Electron 裡量測 10 秒的更新節奏，也沒有驗證「超過 30 秒不手動重新整理、按鈕仍然有效」。目前只有排程器以假時鐘做的單元測試。phase 4 的正式驗收腳本應加入這兩項。
- **沒有截圖比對**：淺色和深色主題、窄寬度（360 px）、高對比模式下的外觀，都還沒有做目視確認。
- **macOS 以外沒有實機驗證**：Windows 與 Linux 只有既有 CI 的服務層測試。
- **驗收腳本是暫存副本**：調整過的驗收腳本放在暫存目錄。建議在 phase 4 正式加入 repo（例如 `port-manager/scripts/e2e.mjs`，或替上游腳本加上 `--plugin-root`／`--plugin-id` 參數）。

## 版本建議

本 phase 新增的是一個獨立插件，App 的公開契約與宿主程式都沒有變動，所以 **App 版本維持 1.14.8 不變**。插件從 `0.1.0` 開始；確認後的遞增方式比照 update-radar，採 patch。
