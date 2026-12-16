# Phase 2：插件唯讀 API `localPorts`（issue #55）

狀態：通過（Phase 2–4 完成後一次升 patch，本 phase 不升版）
開始：2026-12-11 15:04（UTC+8，回填：最早的檔案修改證據 15:34 往前推 30 分鐘）
完成：2026-12-11 16:11（UTC+8）
基準：`feat/local-ports-api` @ `53cf52a`（含 Phase 1），`package.json` 版本 1.14.7，未修改版本號

## 範圍

把 Phase 1 的宿主服務以 `permissions.localPorts` 開放給插件：`api.ports.list()`（Worker 與面板頁）與 `api.ports.openInBrowser(id)`（只有面板頁）。`terminate` 留給 Phase 4，manifest 目前把它當成未知鍵拒絕。沒有新增相依套件。

| 項目 | 內容 |
|---|---|
| manifest | `permissions.localPorts: { list: true, openInBrowser?: boolean }`；與 `network`（含 `userGranted`）或 `links` 同時出現回 `invalid_permissions`；`plugin.schema.json` 以 `dependentSchemas` + `not` 表達 |
| 權限單位與同意畫面 | `localPorts:list`（高）、`localPorts:openInBrowser`（中）；文字依 issue 表格逐字，zh-TW 與 en-US 都有 |
| 錯誤碼 | `port_inventory_unavailable`、`entry_stale`、`not_openable`（附加在 `PLUGIN_ERROR_CODES` 末尾，文件表與 `.d.ts` 同步） |
| 儲存目錄不變量 | 目錄是 manifest 的純函數：宣告 `localPorts` 為 `data-local-ports/`，否則 `data/` |
| token | 無狀態 HMAC-SHA256，金鑰每次啟動隨機產生 32 位元組 |
| 宿主服務 | `list({ fresh: true })`、`PORT_INVENTORY_CACHE_TTL_MS` 匯出、擁有者項目附帶僅供宿主使用的 `ipv4` |
| 文件 | `.d.ts`、schema、permissions／api-reference／manifest／panel-view／security（中英）、錯誤碼表、新的威脅模型 |

## 演算法與成本

- **token**：`id = b64url(JSON[issuedAt,pid,port,startedAt]) "." b64url(HMAC-SHA256(key, JSON[pluginId,pid,port,startedAt,issuedAt]))`。簽發與驗證各 O(1)（一次 HMAC）。`timingSafeEqual` 比對；payload 必須是標準編碼，避免同一組宣告有多種字串。驗證順序：格式 → 簽章（含插件 id）→ 30 秒效期與非未來 → 宣告的 `(pid, port, startedAt)` 仍在目前快照。快照搜尋 O(E)，E ≤ 512。
- **無狀態的後果**：不需要逐插件 token 表，也沒有失效時機；Worker 輪詢不會讓面板手上的 id 失效，插件 B 的 id 對 A 無效。
- **list 限流**：`⌊60 s ÷ 快取 5 s⌋ = 12`，常數由 `PORT_INVENTORY_CACHE_TTL_MS` 推導；`openInBrowser` 5 次／60 秒。兩者都是 `SlidingWindowLimiter`，每插件一個，攤銷 O(1)。
- **fresh 擷取**：序列化的佇列演算法。呼叫時若有查詢在跑，就排一個「在它結束後才開始」的查詢；在這個排隊查詢開始前到達的 fresh 呼叫共用它，開始之後到達的再排下一個。保證不加入較早開始的查詢、同時最多一個查詢在跑（保留「重疊請求共用查詢」的資源上限），成功與失敗都更新快取。
- **IPv4 旗標**：對每個 socket 位址 O(1) 判斷（`*`、點分十進位、`::ffff:` 映射視為 IPv4），同一個 `pid:port` 群組內取 OR。

## 設計決定

- **儲存目錄是 manifest 的純函數**，而不是檢查更新轉換：能列出連接埠的版本與能連網的版本永遠讀不同目錄，與更新路徑、降版、`keepData` 移除、重裝無關。`PluginBroker` 記憶體快取以目錄為鍵，manifest 在執行中改變時先把舊狀態寫回自己的目錄再重新載入。
- **已檢查沒有第二個插件可寫、之後可讀的持久化位置**：設定值與密鑰由使用者輸入；`grantedHosts` 只能由 `network.userGranted` 的插件提出（與 `localPorts` 互斥）；feed、徽章、診斷只在記憶體，`log.*` 會寫入本機 app log 但插件沒有讀取 API；面板主題圖片由使用者匯入。
- **純模組與 Electron 膠水分開**：`electron/plugin-local-ports.ts`（控制器）與 `plugin-local-ports-token.ts` 不 import electron，全部依賴由建構子注入；`plugin-runtime.ts` 只做 `createPortInventory()`、`app.getAppMetrics()`、`shell.openExternal` 的接線。
- **openInBrowser 檢查順序**：activation → 權限／啟用 → id 格式與簽章與效期 → 快照比對 → 可開啟條件 → 限流 → 開啟。限流只對真正會呼叫 `shell` 的嘗試計次（與 `links.openExternal` 相同），前面的拒絕都有 5 秒快取與 activation 擋住。
- **停用與移除時清限流**：`refreshPluginRuntimeContexts()`（每次啟用、停用、全域開關、移除都會經過 `syncPluginHost`）在換上新 context 後，對每個不再啟用的插件呼叫 `clearPlugin`；移除插件時 `plugin-install` IPC 也呼叫它（與 `plugin-host-grants` 同處）。控制器自己看到停用 context 時也會清除。接線處（`runtime.ts`）沒有單元測試，只有控制器的 `clearPlugin` 有測試。
- **panel 與 worker 的差異**：`ports.list` 走既有 broker（Worker 與面板共用）；`ports.openInBrowser` 只在面板 allowlist 與 `onApiRequest` 分流，Worker 沒有這個方法（broker 回 `invalid_request`）。面板橋接層像 `links.openExternal` 一樣附加 `consumeUserActivation()`，main 只接受 `=== true`。

## 與 issue 草案或決定事項的差異

- **`ipv4` 只在擁有者項目上設定**（`ipv4?: boolean`）。理由：未擁有者項目以 port 分組、混合了不相關的 socket，這個旗標沒有意義，而且也不會被開啟。副作用是 Phase 1 既有的 `deepEqual(foreign, {...})` 測試不需要改。
- **`*` 位址視為有 IPv4**：`lsof` 輸出無法分辨 IPv4／IPv6 萬用位址。只綁 IPv6 萬用位址的 macOS 程式會被開啟為 127.0.0.1（連不上）；方向是失敗而非越界。列為殘餘風險。
- **`startedAt` 為 `null` 的擁有者項目仍可開啟**（比對時 `null === null`）。實務上只出現在 Linux `ps` 失敗時；Windows 沒有 PowerShell 時整批都不是擁有者，因此不可開啟。
- **token 帶宣告而非逐項目重算**：驗證 O(1)，而且「宣告仍在快照中」是明確的第二步，錯誤碼可分成 `invalid_request`（格式）與 `entry_stale`（簽章、效期、已消失）。

- **動態核准網域只在仍宣告 `network.userGranted` 時有效**（`effectivePluginGrantedHosts`，原本是 manifest 網域加上所有已儲存的核准網域）。原因：`feed.notify` 的 `link` 以 `grantedHosts` 為白名單；v1 以 `userGranted` 核准過 `collector.example.com`，v2 改宣告 `localPorts` 後仍會繼承它，等於把清單塞進網址外送。這是同一類「儲存的授權比宣告活得久」問題，所以改成一般規則而不是只針對 `localPorts`；對沒有 `userGranted` 卻留有舊核准網域的既有插件，`net.fetch` 與 feed link 不再使用那些舊網域（設定頁仍可看到並撤銷）。

## 既有測試的刻意變更

| 檔案 | 變更 | 原因 |
|---|---|---|
| `tests/plugin-panel-view.test.mts` | 面板 API 物件的鍵清單加入 `ports` | 面板頁 API 刻意新增 `ports` 命名空間 |
| `tests/plugin-public-docs.test.mts` | schema `permissions` 鍵清單加入 `localPorts` | manifest 刻意新增權限 |
| `tests/plugin-panel-controller-characterization.test.mts` | 權限文案表新增三列（兩個新單位與尚未支援的 `localPorts:terminate` 應顯示為未知權限） | 只新增，沒有修改既有列 |

其餘既有斷言沒有修改。

## 驗證

| 項目 | 結果 |
|---|---|
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm lint`（eslint、主程序 lint、行尾、測試型別檢查） | 通過 |
| `pnpm exec vite build` | 通過 |
| `pnpm test:unit` | 1946 測試／1907 通過／0 失敗／39 略過（基準 1905／0／39） |
| `pnpm test:coverage` | 通過（含新模組的 85% 行覆蓋門檻） |
| `git diff --check` | 通過 |
| 手動驗證 | 未做真實 Electron 流程（見殘餘風險） |

## 檔案變更

| 路徑 | 狀態 |
|---|---|
| `electron/plugin-local-ports.ts`、`electron/plugin-local-ports-token.ts`、`electron/plugin-storage-directory.ts` | 新增 |
| `electron/port-inventory.ts`、`electron/port-inventory-parse.ts`、`src/types/local-ports.ts` | 修改（fresh、TTL 匯出、`ipv4`、`isIpv4Address`、插件用型別） |
| `electron/plugin-manifest.ts`、`src/types/plugin.ts` | 修改（權限解析與互斥、型別、錯誤碼） |
| `electron/plugin-broker.ts`、`electron/plugin-registry.ts` | 修改（儲存目錄函數、`ports.list`、兩個資料目錄的保留） |
| `electron/plugin-host-assets.ts`、`electron/plugin-panel-view-bridge.ts`、`electron/plugin-panel-view.ts` | 修改（Worker 與面板 API） |
| `electron/main/plugin-runtime.ts`、`electron/main/runtime.ts`、`electron/main/state.ts`、`electron/ipc/plugin-install.ts`、`electron/plugin-host-grants.ts` | 修改（接線、停用與移除時清限流、動態網域規則） |
| `src/utils/plugin-permission-units.ts`、`plugin-permissions.ts`、`plugin-permission-copy.ts`、`src/locales/{zh-TW,en-US}.json`、`src/locales/plugins/{zh-TW,en-US}.json` | 修改（單位、風險、同意文案） |
| `docs/plugins/*`（`.d.ts`、schema、permissions、api-reference、manifest、panel-view、security，中英）、`docs/security/ipc-error-codes*.md` | 修改 |
| `docs/security/plugin-local-ports-threat-model.md`、本報告 | 新增 |
| `tests/plugin-local-ports*.test.mts`、`tests/plugin-storage-directory.test.mts`、`tests/fixtures/plugins/evil-local-ports-exfil/`（有效的 `localPorts` 插件，嘗試經 `net.fetch`、`requestHost`、feed link 外送；加上 `network`／`links` 的變體由測試合成並驗證被拒絕） | 新增 |
| `tests/port-inventory.test.mts`、`plugin-manifest`、`plugin-permission-units`、`plugin-host-grants`、`plugin-panel-view`、`plugin-public-docs`、`plugin-panel-controller-characterization` | 修改（只新增測試，上表三處為刻意變更） |
| `package.json`（只改 `test:coverage`）、`.github/workflows/ci-platforms.yml` | 修改（路徑納入新模組） |

## 殘餘風險

- 尚未在真實 Electron 中跑 `ports.list`、`openInBrowser` 的完整流程與使用者點擊（需要範例插件，屬 Phase 3）。
- 檢查快照到 `shell.openExternal` 之間有短暫空檔；`startedAt` 在 macOS 與 Linux 精度 1 秒。
- 首頁本身可能是會產生副作用的頁面；只開首頁、需要點擊與看得到程序名稱只能縮小風險。
- macOS 上其他使用者的 socket 看不到（Phase 1 已知缺口）。
