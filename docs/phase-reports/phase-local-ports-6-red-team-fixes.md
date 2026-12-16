# Phase 6：紅隊審查修正與 #57 後續（issue #55、#57）

狀態：通過（Phase 2–6 完成後一次升 patch，本 phase 不升版）
開始：2026-12-11 18:32（UTC+8）
完成：2026-12-11 19:22（UTC+8）
基準：`feat/local-ports-api` @ `a047c0b` 加上本工作樹的未提交修改，`package.json` 版本 1.14.7，未修改版本號

## 發現與修正

每一項都先在真實 Electron 以探針重現（`node scripts/e2e-port-manager.mjs --only-probes`），修正後同一探針轉綠。

### H1 跨插件 Worker 通道
- 重現（修正前）：所有 Worker 由同一個 Plugin Host 頁建立，origin 都是 `agent-pets://plugin`。A 建立的 Web Lock 與寫入 OPFS 的檔案，B 讀得到（`locksSeen:["xplugin-lock"]`、`opfsRead:"secret-from-A"`）。
- 根因：隔離只靠「刪掉已知 API」的黑名單，而共用 origin 本身讓 origin 範圍的儲存可跨插件。
- 修正（資料不變量，不是更長的黑名單）：Worker 以 `data:` URL 建立，每個 Worker 有自己的 opaque origin。鎖與 OPFS 一律 `SecurityError`。插件模組仍由 `agent-pets://plugin/<token>/…` 載入，worker 套件回應加 `Access-Control-Allow-Origin: *`。Worker 啟動時 `origin !== 'null'` 就拒絕啟用（fail closed）。黑名單保留為深度防禦。CSP `worker-src` 由 `agent-pets://plugin` 改為 `data:`。
- 修正後：A、B 皆 `origin:"null"`，鎖與 OPFS 皆 `SecurityError`；同 id 的 v2（network）Worker 也讀不到 v1。
- 演算法與成本：無新演算法；建立 Worker 多一次 `encodeURIComponent` 的 bootstrap 字串（約數 KB，O(n)）。

### H2 跨版本面板儲存與更新後殘留的面板
- 重現（修正前）：v1（`localPorts`）面板寫入 localStorage；更新為同 id 的 network v2 後，舊面板頁仍存活，還能把 `ui.postMessage` 送到 v2 的 Worker（`deliveredToV2Worker=true`，額外發現），v2 面板讀到 `secret-from-v1-panel`。
- 根因：面板分割區只以插件 id 命名，而且面板只在插件被停用時才關閉，版本更新不會關。
- 修正：分割區改為 `plugin-ui-<id>/<儲存目錄>`（與 Worker 的 `pluginStorageDirectoryName` 同一個不變量）；面板記錄 `revision = version:installedAt`，`closeIfNotAllowed` 在 revision 改變時關閉。
- 修正後：`survived=false`、`deliveredToV2Worker=false`、v2 面板讀到 `null`。

### M3 兩個同時的第一次開啟
- 重現：兩次同時開啟都回 `disabled`（兩者都失敗，Electron 對同一 session 重複註冊 protocol 會丟錯）。
- 根因：以 `pendingOpenToken` 與已設定集合判斷，並發時第二個進入時第一個尚未完成註冊。
- 修正：每個分割區一個記憶化的 session 設定 Promise；以遞增的 generation 取代 `pendingOpenToken`（`open()` 經 `close('replaced')`、`close()` 都會遞增）。設定失敗只在「尚未註冊 protocol」時才丟掉記憶，所以可重試。
- 修正後：並發兩次，較舊的回 `disabled`，較新的成功。單次開啟的對照組成功。

### L4 結束前重新驗證
- 修正：強制對話框之前先做一次新鮮擷取；元組 `(pid, port, startedAt)` 已不存在就視為已結束、不跳強制對話框；觀察到結束後最後一次擷取失敗不再覆蓋成 `port_inventory_unavailable`（回 `terminated`）。`signal()` 回傳 `'sent' | 'gone'`。
### L5 重複程式碼
- 新增 `electron/plugin-local-ports-shared.ts`（`localPortsGateError`、`findExactEntry`、`consumeWindow`），`plugin-local-ports.ts` 與 `-terminate.ts` 共用；`plugin-runtime.ts` 移除重複的參數個數檢查，改由面板控制器的 `PANEL_ARG_COUNTS` 查表一處處理。
### L6 lsof 的 IPv6 `*`
- 修正：lsof 改用 `-F pcnt`，`t` 欄位給 IPv4/IPv6；`*:port` 的家族由該欄位決定，`openInBrowser` 對只綁 IPv6 的萬用位址開 `http://[::1]:port/`。`*` 沒有家族資訊時解析器丟錯（清單回 `port_inventory_unavailable`），不猜。解析與欄位順序無關。注意：lsof fixture 依文件格式撰寫，沒有在真實 macOS 驗證。
### L7 token 效期
- 修正：以 `list()` 呼叫時間簽發（先前用可能已快取 5 秒的快照時間，實際 25–30 秒），效期精確 30 秒；文件同步更新。

## 同類搜尋
- 宿主仲介的資料路徑（`eventSource` 狀態、`pet.status`、`pet.react`、`feed`）：沒有找到 A 的資料能被 B 讀到的通道。殘餘：全域共用配額形成低頻寬可用性隱蔽通道（每時間窗約 1 bit），已在威脅模型誠實說明，並更正「兩個插件無法串通」的說法。
- 其他以 id 命名而非以儲存類別命名的持久位置：只有面板分割區（已修）。
- 其他 `Worker`／`new Worker` 建立點：只有 `host.js` 一處。

## #57 檢查表

| 項目 | 結果 |
|---|---|
| 1 結束時的時間空檔 | 完成（縮小，不消除）：Node 沒有 pidfd。每個平台在送訊號前一刻重讀程序身分；Windows 以固定文字的 PowerShell 一次呼叫開 handle、比對 `StartTime` 後在同一 handle 上 `Kill()`/`CloseMainWindow()`（473 個程序比對毫秒差 0）；POSIX 同步重讀再 `kill`。殘餘空檔已寫入威脅模型 |
| 2 取代 `127.0.0.1:1` 假設 | 完成：宿主持有的 loopback 監聽埠（port 0）會立即關閉每條連線；單元測試與 e2e 驗證埠被本程序持有、他人綁不上（`EADDRINUSE`）、連線 0 位元組；既有 UDP/TCP/WebTransport sink 檢查仍通過 |
| 3 macOS 其他使用者的埠（`netstat -anv`） | 不在此處完成：沒有 macOS，不能用 CI 以外方式驗證欄位；不猜欄位，維持開放 |
| 4 `startedAt` 精度 | 部分完成：Linux 改讀 `/proc/<pid>/stat` 第 22 欄加 `btime`（10 ms）；Windows 已確認毫秒；macOS 沒有 `ps` 以外的來源，不用原生程式碼無法改善，已記錄。三者維持單一正規化數值 |
| 5 確認框顯示執行檔路徑 | 完成：由宿主清單取得（Windows `ExecutablePath`、Linux `/proc/<pid>/exe`、macOS `ps comm`），淨化後顯示；取不到顯示「無法取得」；受保護名稱比對仍 fail-closed；e2e 驗證 |
| 6 `bench:lag --check` 在 Windows 超過 12 ms | 完成（量測，不是放寬）：Windows `monitorEventLoopDelay` 的均值下限等於計時器刻度（約 15.6 ms），空閒迴圈就是 15.7–16.1 ms，有 store 時 15.84–15.95 ms，超出空閒下限約 0。門檻改為「均值超出本機空閒下限 ≤ 7 ms」（原 12 − 5），5 次 Windows 量測落在 −0.25..+0.11 |
| 7 此處做不到的項目 | 維持開放：真實 macOS／Linux 桌面執行、iTerm／Terminal.app／VS Code 終端機偵測、macOS／Linux 上的 sudo 程序、Docker `via:'container'`、WSL2 NAT／Mirrored／localhostForwarding（本機沒有 WSL、Docker、macOS、Linux 桌面）；實體滑鼠點擊驗證與 PermissionBubble／標題列／插件卡片／主題選單／通知中心／對話框的視覺檢查 |

## 驗證

| 項目 | 結果 |
|---|---|
| `pnpm exec vue-tsc --noEmit`、`pnpm lint`（含 `typecheck:tests`） | 通過 |
| `pnpm test:coverage` | 2007 測試／1968 通過／0 失敗／39 略過；覆蓋率門檻通過 |
| `git diff --check`、`pnpm exec vite build` | 通過 |
| `node scripts/e2e-port-manager.mjs`（連跑兩次） | 44/44（原 32 加探針與 proxy、路徑檢查） |

## 既有測試的刻意變更

| 檔案 | 變更 | 原因 |
|---|---|---|
| `tests/port-inventory.test.mts` | lsof fixture 加 `t` 行、參數 `-F pcnt`；Linux 啟動時間改用 `/proc/stat` 與 `/proc/<pid>/stat` 取代 ps；Windows fixture 加 `\t<路徑>` | 資料來源刻意改變 |
| `tests/plugin-panel-view.test.mts` | descriptor 加 `storageDirectory`／`revision`；分割區名稱 `…/data`；proxy 斷言改為宿主持有的埠；fake `protocol.handle` 重複註冊會丟錯 | 修正 H2、M3、#57-2 |
| `tests/plugin-protocol.test.mts` | `worker-src` 預期改 `data:`；新增 worker 回應的 ACAO 標頭 | 修正 H1 |
| `tests/ipc-inventory.test.mts` | 原始碼斷言由 `setProxy(PLUGIN_NO_EGRESS_PROXY)` 改為 `pluginNoEgressProxy()` | 常數已移除，改為宿主持有的埠 |
| `tests/plugin-local-ports-terminate.test.mts` | `signal` 回傳 `'sent'`；事件順序多一次 `capture-fresh`（強制對話框前的重新驗證）；強制階段重新檢查改在第 3 次擷取；對話框請求含 `executablePath` | L4 與 #57-1、#57-5 |

## 檔案變更

新增：`electron/plugin-local-ports-shared.ts`、`tests/plugin-host-assets.test.mts`、`tests/plugin-session-egress.test.mts`。修改：`electron/plugin-host-assets.ts`、`plugin-protocol.ts`、`plugin-panel-view.ts`、`plugin-session-egress.ts`、`plugin-host-window.ts`、`plugin-local-ports.ts`、`plugin-local-ports-terminate.ts`、`port-inventory*.ts`、`electron/main/runtime.ts`、`plugin-runtime.ts`、`src/types/local-ports.ts`、`src/locales/*.json`、`scripts/bench/*`、`scripts/e2e-port-manager.mjs`、`package.json`（僅覆蓋率範圍）、`.github/workflows/ci-platforms.yml`（路徑過濾）、相關測試與威脅模型、`docs/plugins/{sandbox,limits,api-reference}*.md`、`agent-pets-plugin.d.ts`、`docs/perf/event-loop-lag-baseline.md`。

## 殘餘風險

- 結束程序的空檔縮小但未消除；macOS `startedAt` 只有 1 秒。
- 共用配額隱蔽通道（見同類搜尋）。
- lsof／macOS 路徑未在真實 macOS 驗證；Linux 路徑未在真實 Linux 驗證（僅單元測試與閘控的即時測試）。

完成：2026-12-11 19:22（UTC+8）
