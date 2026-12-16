# Phase 4：`ports.terminate`（issue #55）

狀態：通過（Phase 2–5 完成後一次升 patch，本 phase 不升版）
開始：2026-12-11 16:35（UTC+8，回填：Phase 3 完成後的第一個檔案修改證據往前推 30 分鐘）
完成：2026-12-11 18:20（UTC+8）
基準：`feat/local-ports-api` @ `39f12bf`（含 Phase 2、3），`package.json` 版本 1.14.7，未修改版本號

## 範圍

`permissions.localPorts.terminate` 與 `api.ports.terminate(id)`：只有面板頁、必須有可信任的使用者操作、每次由宿主確認、確認後重新檢查再送訊號、先溫和再強制、結束後再查一次。範例插件 `port-manager` 加上「結束」按鈕。沒有新增相依套件。

## 演算法與成本

- **檢查順序**：activation → 閘門（啟用、全域開關、權限）→ 冷卻 → 同插件是否已有流程 → 速率限制（`SlidingWindowLimiter`，10 次／60 秒，攤銷 O(1)）→ token 驗證（一次 HMAC，O(1)）→ 目前快照中找 `(pid, port, startedAt)`（O(E)，E ≤ 512）→ 保護規則 → 對話框。
- **保護規則**：一張固定規則陣列，`some` 掃描，每條 O(1)；名稱查詢是 `Map` 精確比對 O(1)（不分大小寫、去 `.exe`）加上只有一項的前綴清單 O(P)。
- **確認後的新鮮擷取**：`inventory.list({ fresh: true })`，Phase 2 的序列化佇列演算法保證查詢在呼叫之後才開始。
- **等待結束**：有界輪詢，每 100 ms 以 `process.kill(pid, 0)` 探測，上限 3 秒：最多 30 次睡眠與 31 次探測，成本 O(30) 次系統呼叫；程序一退出就提早回傳。
- **冷卻計數**：每插件一個 `{ count, lastAt }`，O(1)；在冷卻期間 `now − lastAt < 600 000 ms` 為拒絕，剛好 600 000 ms 解除並歸零。

## 設計決定

- **新模組**：`electron/plugin-local-ports-terminate.ts`（`PluginLocalPortTerminator`，不 import electron，全部依賴注入）、`electron/port-inventory-process-control.ts`（`ProcessControl` 介面與真實實作）。`PluginLocalPortsController` 持有 terminator，共用同一個 token 簽章器、閘門 context 與 `clearPlugin`／`clear`，所以停用與移除時的清除路徑沒有新增接線。檔名都落在既有 CI 路徑過濾與 `test:coverage` 的萬用字元內（`electron/plugin-local-ports*.ts`、`electron/port-inventory*.ts`、`tests/port-inventory*.test.mts`）。
- **同插件同時只有一個流程**：第二個呼叫回 `rate_limited`（比照 `requestHost` 的 pending），而且排在速率限制之前，所以被擋下的呼叫不消耗額度。選 `rate_limited` 而不是 `denied`，因為 `denied` 已用來表示「使用者拒絕或冷卻」，插件需要分辨「稍後重試」與「使用者不要」。
- **取消的語意**：任一對話框（含強制結束那一個）按取消都算一次連續取消；確認任何一個都歸零；冷卻期滿後計數歸零，所以解除後要再連續取消 3 次才會再次鎖住。對話框本身出錯回 `host_unavailable` 且不算取消。確認框開著時插件被停用，確認後再檢查一次閘門，不送訊號。
- **`gone` 的條件**：新鮮清單沒有被截斷，且該 pid 與該連接埠都不在清單內。pid 還在但連接埠或啟動時間不同，或連接埠換了新主人，是 `entry_stale`。強制階段新鮮檢查發現程序已不在，直接進入最後查詢。
- **`still_listening` 的條件**：結束後的新鮮清單中該連接埠仍有任何項目，或目標程序（強制後）仍然存活。
- **稽核**：只記錄通過 activation 的呼叫（沒有 activation 的呼叫是頁面程式化觸發，不寫 log 以免被灌）；一行 `terminate plugin=… port=… process=… result=…`，經 `logMain('info', 'plugin-ports', …)` 寫入本機 app log。
- **對話框文字**：新增 zh-TW 與 en-US 文案（連接埠、程式名稱、pid；強制結束那個明說會強制結束、未儲存的資料可能遺失，POSIX 與 Windows 共用同一份，因為 `SIGKILL` 同樣如此）。按鈕 `[取消, 結束程式]` 與 `[取消, 強制結束]`，`defaultId` 與 `cancelId` 都是 0。父視窗選擇邏輯與 `requestHost` 共用新抽出的 `showHostDialog`。
- **安裝確認**：單元 `localPorts:terminate` 風險為高；新增確認理由 `added-terminate`，首次安裝與更新新增都會出現「我已了解這些變更」勾選（理由放在 `requiresReconsent` 區塊外，因為首次安裝的 `addedPermissions` 就是全部權限，而 `requiresReconsent` 只對更新為真）。
- **ownPids 加入 `process.ppid`**：`openInBrowser` 的可開啟判斷共用這個集合，所以它也會排除父程序的連接埠；方向是更保守。

## 與指示的差異

- 名稱為 `null` 的項目也列為受保護（fail-closed）：無法比對名稱就無法套用名稱規則，也無法在對話框顯示名稱。
- 登錄表查詢與 `localPortProcessInfo` 一起改為去掉 `.exe` 再比對：原本 `docker desktop`、`com.docker.backend` 等鍵沒有 `.exe`，而 Windows 的 `tasklist` 名稱帶 `.exe`（`Docker Desktop.exe`），名單在 Windows 上會漏掉。這同時讓這些項目的 `via: 'container'` 在 Windows 上正確標出。
- 稽核不記錄沒有 activation 的呼叫（見上）。
- `ports.terminate` 在 Worker：不新增方法，broker 對未知方法回 `invalid_request`（與 `openInBrowser` 相同，既有測試涵蓋）。
- Windows 上 cluster 風格的 handle 共享：實測 Windows 的 listening socket 隨建立它的程序關閉，所以真實測試在 Windows 預期 `terminated`、在 POSIX 預期 `still_listening`；Windows 的 `still_listening` 只由單元測試的假資料覆蓋。

## 既有測試的刻意變更

| 檔案 | 變更 | 原因 |
|---|---|---|
| `tests/plugin-manifest.test.mts` | `{list, terminate: boolean}` 從拒絕清單移到接受清單，拒絕清單改測非布林的 `terminate`；測試名稱拿掉「terminate 尚未提供」 | `terminate` 現在是合法的鍵 |
| `tests/plugin-panel-controller-characterization.test.mts` | `localPorts:terminate` 的文案列由「未知權限」改為新文案 | 新增權限單位文案 |
| `tests/plugin-panel-view.test.mts` | `ports.terminate` 由 `not_permitted` 改為接受（2 個參數）；面板 `ports` 鍵清單加入 `terminate` | 方法刻意新增；另新增 `ports.kill` 仍為 `not_permitted` |
| `tests/plugin-public-docs.test.mts` | schema 鍵清單加入 `terminate`；新增 `.d.ts`、API 文件與錯誤碼斷言 | 文件與 schema 刻意更新 |
| `tests/plugin-example-port-manager.test.mts` | 範例 manifest 的 `localPorts` 期望值加入 `terminate: true` | 範例刻意加上結束按鈕 |
| `scripts/e2e-port-manager.mjs` | 安裝計畫的 `localPorts` 期望值加入 `terminate: true` | 同上 |
| `tests/plugin-local-ports-copy.test.mts` | `localPorts:terminate` 由「未知單位」改為已知、高風險，並新增文案斷言 | 新增權限單位 |
| `tests/ipc-inventory.test.mts` | preload 原始碼斷言由 `exposeInMainWorld('agentPetsPlugin', api)` 改為 `executeInMainWorld({ func: installPluginPanelApi, … })`，並新增「不再使用 exposeInMainWorld」 | Phase 5 刻意改變暴露方式 |

其餘既有斷言沒有修改。

## 驗證

| 項目 | 結果 |
|---|---|
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm lint`（eslint、主程序 lint、行尾、測試型別檢查） | 通過 |
| `pnpm exec vite build` | 通過 |
| `pnpm test:unit` | 1988 測試／1949 通過／0 失敗／39 略過（基準 1953／1914／0／39；新增 35 項：終止控制器 25、真實服務 3、主 world 包裝 7） |
| 真實服務測試 `tests/port-inventory-terminate-live.test.mts`（Windows 實測） | 3 項通過：結束測試啟動的 server（Windows 走兩段式確認）→ `terminated` 且子程序已不存在、handle 共享（Windows 為 `terminated`，POSIX 預期 `still_listening`）、程序已結束的 token → `gone`；確認框只接受測試自己啟動的 pid |
| `node scripts/e2e-port-manager.mjs`（真實 Electron，螢幕外、對話框與 `shell.openExternal` 由啟動器攔截） | 32/32 通過（既有 22 項不變，只有 `localPorts` 計畫期望值加入 `terminate`）；新增：取消路徑只跳一個對話框、內含連接埠／名稱／pid、按鈕 `[取消, 結束程式]`、取消後 server 仍在；確認路徑結束且只結束指定的子程序（Windows 出現兩個對話框）；驅動程序與 App 沒被結束；連續取消 3 次後第 4 次 `denied` 且沒有對話框；面板 rejection 的 `error.code`（Phase 5） |
| `pnpm test:coverage` | 未執行 |
| `git diff --check` | 通過 |
| 手動驗證 | 只在 Windows 的隔離 Electron 驗證；macOS／Linux 只靠 CI 與單元測試 |

## 檔案變更

| 路徑 | 狀態 |
|---|---|
| `electron/plugin-local-ports-terminate.ts`、`electron/port-inventory-process-control.ts` | 新增 |
| `electron/plugin-local-ports.ts`、`electron/port-inventory.ts`（匯出 `windowsRoot`）、`electron/plugin-manifest.ts`、`electron/plugin-panel-view.ts`、`electron/plugin-panel-view-bridge.ts`、`electron/main/plugin-runtime.ts` | 修改 |
| `src/types/local-ports.ts`（登錄表 `protected` 旗標、`isProtectedProcessName`）、`src/types/plugin.ts`（`terminate`、`process_protected`） | 修改 |
| `src/utils/plugin-permission-units.ts`、`plugin-permissions.ts`、`plugin-permission-copy.ts`、`src/components/plugin-panel/PluginInstallSheet.vue`、`src/locales/{zh-TW,en-US}.json`、`src/locales/plugins/{zh-TW,en-US}.json` | 修改 |
| `docs/plugins/*`（`.d.ts`、schema、permissions、api-reference、panel-view、manifest、examples，中英）、`docs/security/ipc-error-codes*.md`、`docs/security/plugin-local-ports-threat-model.md` | 修改 |
| `docs/plugins/examples/port-manager/plugin.json`、`ui/panel.js` | 修改 |
| `scripts/e2e-isolated-electron.mjs`（`messageBoxResponses` 佇列）、`scripts/e2e-port-manager.mjs` | 修改 |
| `tests/plugin-local-ports-terminate.test.mts`、`tests/port-inventory-terminate-live.test.mts` | 新增 |
| `docs/security/ipc-inventory.md` | 重新產生（面板 API 對應測試多一列） |
| 上表的既有測試 | 修改 |

## 殘餘風險

- 新鮮擷取比對成功到送出訊號之間的空檔（macOS 與 Windows 沒有 pidfd）。
- 程式名稱可由任何人取，使用者可能被同名程式誤導或在對話框上誤判。
- Linux 與 macOS 的真實服務層測試只在 CI 跑；本機只在 Windows 驗證。macOS／Linux 的 `still_listening`（子程序持有 fd）預期成立但未在本機實測。
- 真實 Electron 的 e2e 只在 Windows 驗證；macOS 的對話框外觀與 AirPlay 受保護路徑未實測。
