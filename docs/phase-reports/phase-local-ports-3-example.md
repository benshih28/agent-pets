# Phase 3：範例插件 `port-manager` 與真實 Electron 驗收（issue #55）

狀態：通過（WebRTC 外送管道已在 session 層修正並複測；本 phase 不升版，Phase 2–4 完成後一次升 patch）
開始：2026-12-11 16:11（UTC+8，回填：Phase 2 完成時間，之後立即接續）
完成：2026-12-11 17:05（UTC+8；實作與驗證）；WebRTC 修正與複測於同日完成
基準：`feat/local-ports-api` @ `fcae4dd`（含 Phase 1、2），`package.json` 版本 1.14.7，未修改版本號

## 範圍

| 項目 | 內容 |
|---|---|
| 範例插件 | `docs/plugins/examples/port-manager/`：manifest（`localPorts: { list, openInBrowser }`、`schedule.minIntervalSec: 30`、`feed`、`panelView`，沒有 `network`、`links`、`storage`）、Worker、面板頁（html、js、css） |
| 真實 Electron 驗收 | `scripts/e2e-port-manager.mjs`：沿用 `scripts/e2e-isolated-electron.mjs` 啟動（一律螢幕外），驅動方式與 `ci-smoke-electron.mjs` 相同（CDP 加主程序 inspector） |
| 啟動器 | `e2e-isolated-electron.mjs` 新增 `dialog.showMessageBox` 假實作（記錄呼叫、回傳取消，不會彈出）；`shell.openExternal` 原本就已攔截 |
| 文件 | 範例索引（中英）、面板頁錯誤碼說明（中英）、`docs/dev/e2e-without-keychain.md` |
| 單元測試 | `tests/plugin-example-port-manager.test.mts`（Worker 以假 API 執行） |

`terminate` 與範例的結束按鈕留給 Phase 4。

## 演算法與成本

- **新出現的連接埠**：以 `pid:port` 為鍵，把上一輪的鍵放進雜湊集合，目前清單逐筆查表，差集 O(n)，n ≤ 512。第一輪只建立基準，不通知。鍵含 pid，所以同一個 port 被新程序接手也算新。
- **通知**：每輪最多一則純文字；最多列 4 個，每個名稱截 32 字元，其餘以 `+N` 表示，整段再以 240 字元硬上限截斷（回報前的測試抓到未截名稱時 4×64 字元會超過 body 上限，已修正）。沒有連結。
- **輪詢頻率**：30 秒一次，即每分鐘 2 次 `ports.list`，遠低於 12 次的限流；面板的重新整理共用同一個限流，被限流時顯示錯誤碼。
- **相對時間**：由小到大的單位表（秒、分、時、日），第一個門檻未被超過的單位決定顯示，O(單位數)。
- **面板繪製**：O(n)，只用 `createElement`／`textContent`。

## 與指示的差異

- 驗收腳本是**新的場景驅動腳本**，不是改寫啟動器：啟動器本身不含任何場景（原本就由 `ci-smoke-electron.mjs`、`e2e-real-hook.mts` 這類外部腳本驅動），所以沿用同一個啟動器與同一套 CDP 做法。
- 可信任點擊用主程序的 `webContents.sendInputEvent`。CDP 的 `Input.dispatchMouseEvent` 在螢幕外視窗的外掛面板頁上會逾時（5 秒內沒回應），未深究原因。
- `schedule.minIntervalSec: 30` 之外，使用者端的全域最小間隔預設是 60 秒，驗收腳本以全域偏好設成 30，否則等通知要超過一分鐘。

## 既有測試的刻意變更

| 檔案 | 變更 | 原因 |
|---|---|---|
| `tests/plugin-public-docs.test.mts` | 面板頁 CSS 檔數量斷言由 2 改為 3 | 新增範例本身有一份面板 CSS，該測試也會檢查它只用 `--ap-*` 與共用 tokens |

## 發現

1. **WebRTC 不受面板頁的封鎖限制，宣告 `localPorts` 的面板頁可以經 ICE 把資料送出本機。**
   - 在真實面板頁嘗試 `RTCPeerConnection`，`iceServers` 指向本機 UDP／TCP sink，並把資料放在 TURN `username`／`credential`。
   - 證據：UDP sink 收到 11 個封包（STUN binding 20 位元組，TURN Allocate 88 位元組），sink 照 TURN 做法回 401 後，瀏覽器重送的請求帶了 `username = "secretdata"`，共 5 次；TCP sink 收到 1 個連線、140 位元組。這代表攻擊者的 TURN 伺服器能收到任意文字（`username` 與 `credential` 可各帶數百位元組），威脅模型第 1 節「沒有任何管道能把資料送出本機」的前提不成立。
   - 同一個面板頁的 `fetch`、`WebSocket`、`<img>`、`<link rel=prefetch>`、`<form>` 提交與 `sendBeacon` 全被封鎖：HTTP sink 零請求，CDP 看到的每個請求都在回應前被取消（`failed`），沒有任何 `responseReceived`，頁面也沒有被導覽離開。
   - 實驗：對該 `webContents` 呼叫 `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')`（驗收腳本的 `--webrtc-policy` 旗標）後 UDP 封包降為 0，但 TCP TURN 仍連到 sink（1 個連線、112 位元組），所以只靠這個政策不夠。用無效的 session proxy 的嘗試沒有結論（迴圈位址預設不走 proxy，無法驗證）。
   - 尚未驗證的緩解方向：在面板頁 session 層封鎖所有非 `agent-pets://` 的 socket；或在 preload 以 `webFrame.executeJavaScript` 於主 world 移除 `RTCPeerConnection` 等建構式，並搭配上述政策做縱深防禦。需要另外決定與驗證，本 phase 沒有修改宿主程式。
   - **根因與修正（複檢時處理）**：WebRTC 的 STUN/TURN 與 WebTransport 都不經過 `webRequest`，逐一封鎖 API 擋不完。改在網路層讓執行插件程式碼的 session 沒有出口：新增 `electron/plugin-session-egress.ts`，面板 session 與 Plugin Host session 都設定 `setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '<-loopback>' })`，並對 webContents 設 `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')`。UDP 只能經 proxy，所有 TCP 都必須經過一個連不上的 proxy，`<-loopback>` 讓 loopback 也不例外。插件檔案走 `agent-pets://` 自訂協定，不經 proxy；插件的 `net.fetch` 走獨立的 `plugin-network` session，不受影響。面板在 proxy 套用完成前不建立 view；套用期間面板被關閉或被新的 `open()` 取代時不會留下 view（新增測試）。
   - **複測**：驗收腳本另外加入 `WebTransport` 探測。結果 22／22 通過：UDP sink 0 封包、TCP sink 0 連線、沒有任何 ICE candidate（`blocked:no-candidates`）、`WebTransport` 為 `blocked:error`；Plugin Host 套用 proxy 後 Worker 仍正常送出通知。腳本把 WebRTC 的判定由「建構式存在」改為「有沒有收集到 candidate」，因為建立物件本身不送出任何資料，送出與否以 sink 與 candidate 為準。
2. **面板頁的錯誤沒有 `code` 屬性。** 錯誤經過 contextBridge，只剩 `message`（內容等於錯誤碼）和 `stack`，與面板頁文件和 `.d.ts` 的「`Error` 帶 `code`」不符。`break-reminder`、`panel-demo` 讀 `error.code`，實際只會顯示 `error`。範例改讀 `error.code ?? error.message`，`panel-view.md`（中英）補上說明；沒有修改既有範例。
3. 宿主在同一輪回傳 `pid` 與 `ownedByCurrentUser` 的組合如預期：驗收腳本自己的 server 顯示 `node.exe`、腳本的 pid，並可開啟。

## 驗證

| 項目 | 結果 |
|---|---|
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm lint` | 通過（eslint、主程序 lint、行尾、測試型別檢查） |
| `pnpm test:unit` | 1952 測試／1913 通過／0 失敗／39 略過（Phase 2 基準 1946／1907／0／39，新增 6 個） |
| `git diff --check` | 通過 |
| `node scripts/e2e-port-manager.mjs`（Windows 11，真實 Electron，螢幕外） | 修正前 22 項通過 19、失敗 3（皆為 WebRTC，見發現 1）；修正後 22／22 通過 |

驗收腳本通過的項目：隔離啟動（假 `safeStorage`）；安裝計畫列出 `localPorts`；啟用；安裝前沒有開啟任何網址；面板列出腳本自己的 server（pid、程序名稱、啟動多久以前、開啟按鈕）；沒有 pid 的列沒有開啟按鈕；程式化 `click()` 被 `denied` 且沒開任何網址；可信任點擊後 `shell.openExternal` 恰好收到 `http://127.0.0.1:<port>/`；HTTP sink 零請求；沒有任何回應；表單提交沒有導覽離開；沒有任何對話框；第二個 server 出現後 Worker 送出純文字通知（`node.exe :<port>`），基準輪沒有對既有 server 通知。結束時沒有殘留的 Electron 程序或暫存 root。

## 檔案變更

| 路徑 | 狀態 |
|---|---|
| `docs/plugins/examples/port-manager/`（`plugin.json`、`dist/main.js`、`ui/index.html`、`ui/panel.js`、`ui/panel.css`） | 新增 |
| `scripts/e2e-port-manager.mjs`、`tests/plugin-example-port-manager.test.mts` | 新增 |
| `scripts/e2e-isolated-electron.mjs` | 修改（`dialog.showMessageBox` 假實作、`messageBoxCalls`） |
| `electron/plugin-session-egress.ts` | 新增（複檢修正） |
| `electron/plugin-panel-view.ts`、`electron/plugin-host-window.ts` | 修改（複檢修正：session 無出口、WebRTC 政策、套用完成前不建立 view） |
| `tests/plugin-panel-view.test.mts`、`tests/ipc-inventory.test.mts` | 修改（替身補上新方法並斷言設定；替身的 `viewIndex` 改為真正從 0 起算；新增關閉／取代時不建 view 的測試） |
| `tests/plugin-public-docs.test.mts` | 修改（面板 CSS 檔數 2 → 3） |
| `docs/plugins/examples.md`、`examples.zh-TW.md`、`panel-view.md`、`panel-view.zh-TW.md`、`docs/dev/e2e-without-keychain.md` | 修改 |
| 本報告 | 新增 |

## 殘餘風險

- 封鎖依賴 proxy 位址 `127.0.0.1:1` 連不上；本機若有程式在該埠提供 HTTP proxy，連線會到達該程式（仍是本機程序）。
- 面板頁錯誤沒有 `code`（發現 2）是既有問題，另列一個 phase 處理。
- 只在 Windows 上跑過真實 Electron 驗收；macOS、Linux 沒有驗證。
- 基準輪與第二個 server 的先後靠等待（啟用後等 8 秒，大於快取 TTL 5 秒）而不是同步訊號；若基準誤含第二個 server，後面等通知會逾時而失敗，不會誤判通過。
- 驗收的「可信任點擊」是 `sendInputEvent`，不是實體滑鼠。

