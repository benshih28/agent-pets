# Phase 5：處理插件庫審查意見（Ponpon55837/agent-pets-plugins#33）

> 分支：`feature/port-manager`（基準 `f5718a1`，App 1.14.8）
> 插件：`local-port-manager` 0.3.2（使用者確認範圍後由 0.3.1 升級）

## 背景

0.3.1 已經在插件庫上架（agent-pets-plugins#29，合併 commit `679404d`）。正式網址下載的套件大小（23,005 bytes）與 SHA-256 都與 `index.json` 一致。維護者在 #33 提出一個 bug 與幾項重構建議。這個 phase 逐項處理。

## 範圍

| #33 項目 | 處理 |
|---|---|
| 1. 被忽略的釘選服務停止時，面板仍顯示「未在執行」 | `organize()` 改用 `stoppedPins(prefs.pins, runningPinKeys(entries, prefs.pins), ignoreKeys)`，面板、徽章與通知共用一個定義 |
| 2a. 「區網可連線」有兩種定義 | 保留差異（使用者決定），分成兩個具名判斷：`isLanReachable` 給篩選與分組用，`isOwnLanService` 給徽章用；程式註解、`badgeLan` 設定標題與 README 都寫明差異 |
| 2b. 「轉送或已知服務」重複出現 | 抽成 `isForwardedOrService`，用在篩選、`isTerminable` 與徽章；`isOpenable` 刻意只排除已知服務，因為轉送的連接埠仍可在瀏覽器開啟，註解說明 |
| 2c. 規則鍵在兩處各自展開 | 新增 `matchKeys(port, name)`：`entryRuleKeys`、`ruleIgnored`、`ruleKey` 都由它產生，規則鍵只在這裡正規化。依程式分組的 id 仍呼叫 `normalizeName`，那是分組 id 不是規則鍵，維護者同意保留 |
| 審查 #34：`ui/panel.js` 仍手寫區網判斷 | 每列的「區網可連線」警告改用 `isLanReachable`；新增測試禁止 `panel.js`、`main.js` 自己比較 `bind`、`via`、`knownService` |
| 3. 常數可以由公式推導 | `PANEL_MIN_GAP_MS` 改由額度公式算出（6667 毫秒，原本 7000）；`SETTINGS.pollSeconds.minimum` 引用 `WORKER_POLL_SECONDS` |

README 新增「回報問題」一節：App 的「回報問題」按鈕與手動回報都到 agent-pets-plugins，標題帶 `[local-port-manager]` 與版本。README 不在套件內，不影響 SHA-256。

宿主程式沒有修改。

## 設計決定

- **區網保留兩種定義**：篩選回答「區網的人連得到什麼」，要完整呈現暴露範圍，包含系統服務與轉送；徽章一直顯示在寵物旁，只算使用者能處理的程式，否則系統服務會讓它永遠亮著。差異用命名與說明讓人看得出來，而不是統一。
- **`ruleKey` 由 `matchKeys` 推出**：規則鍵就是 `matchKeys` 的最後一個（最窄的）鍵，所以「規則的鍵」與「項目會命中的鍵」不會再分開維護。所有傳進 `ruleKey` 的規則都先經過 `sanitizeRule`，不會遇到不認得的 kind。
- **面板間隔變短但額度不變**：6667 毫秒是可以放進額度的最小間隔，Worker 3 次加面板 9 次剛好是每分鐘 12 次。面板的自動更新仍是 10 秒，只有連續手動重新整理時會稍快。
- **`plugin.json` 的 30 秒**：manifest 是 JSON，不能引用常數；測試確認 `schedule.minIntervalSec`、`SETTINGS.pollSeconds.minimum` 與 `WORKER_POLL_SECONDS` 三者相同。

## 驗證

| 檢查 | 結果 |
|---|---|
| `tests/port-manager-plugin.test.mts` | 62／62 通過（面板的守門測試加在既有項目內，換回舊 `panel.js` 時失敗）。新增 3 項：被任一種忽略規則涵蓋的已停止釘選不出現「未在執行」列，且與 `stoppedPins` 一致；已停止釘選與執行中服務的忽略判斷一致；區網篩選列出 4 項而徽章只算 1 項。另外補兩個斷言：面板間隔是放得進額度的最小值；三處的 30 秒相同 |
| 回歸測試確認 | 把 `core.js` 換回 0.3.1 時，新的 bug 測試失敗；換回新版後通過 |
| `pnpm lint`（完整，含 `typecheck:tests`） | 通過 |
| `pnpm test:coverage` | 2069 項：2066 通過、2 略過、1 失敗（`quota-parsing` 的 Codex token 測試，與本機 CLI 登入狀態有關，同前） |
| `vue-tsc --noEmit`、`vite build`、`check:bundle-size`、`check:bundle`、`check:contrast`、`check:design:strict` | 通過 |
| `git diff --check` | 通過 |
| 實機驗收 `node port-manager/scripts/e2e.mjs`（macOS，螢幕外的隔離實例） | 面板修正後加 `--screenshots` 重跑：**55／55 通過**，包含 360 px 不溢出；自動更新間隔 `[10063, 10058, 10055]` 毫秒。第一次執行時同時跑 `test:coverage`，CDP 在 5 秒內沒回應而中止；單獨重跑通過 |
| 插件庫 `pnpm validate`（驗證器已同步到 App 1.14.8） | 0 錯誤；與 0.3.1 相比沒有新增需要同意的項目；`pnpm test` 27／27 |

## 打包

第一版 0.3.2（`6083420f…`，23,437 bytes，commit `8bcc1d5`）在 PR #34 審查時發現面板漏改，0.3.2 尚未發布，所以在同一個 PR 換成下面的套件。

| 項目 | 值 |
|---|---|
| 檔案 | `port-manager/release/local-port-manager-0.3.2.agentpet-plugin`（不進 git） |
| SHA-256 | `600969064aab3b28f23faf8d831167561dfe1e7f6993bad74d1fe34c2d68443e` |
| 大小 | 23,440 bytes |
| 金鑰指紋 | `680e522028fe07b2`（與 0.3.1 相同） |
| `minAppVersion` | `1.14.8` |

## 安全審查

- 權限、contributes、儲存格式都沒有變；插件庫驗證報告確認沒有新增需要同意的項目。
- 修改只是把既有判斷合併或改名，`isTerminable` 與 `isOpenable` 的結果不變（測試涵蓋）；結束與開啟仍由 App 把關。
- 只有 `badgeLan` 的設定標題文字改變，key、型別與預設值不變，使用者已存的設定不受影響。
- 沒有新增依賴。

## 殘餘風險與缺口

- 只在 macOS 實機驗證（同前）。
- 打包腳本印出的目錄項目仍沒有 `minAppVersion`，發 PR 時要手動加上。

## 版本建議

修 bug 與內部重構，沒有權限、設定 key 或儲存格式變更，所以是修補版 **0.3.2**。App 版本維持 1.14.8。
