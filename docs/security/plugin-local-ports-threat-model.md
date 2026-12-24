# 插件本機連接埠 API 威脅模型

> 適用範圍：`permissions.localPorts`、`api.ports.list()`、`api.ports.openInBrowser(id)`、`api.ports.terminate(id)`
> 追蹤議題：#55（Phase 2–4）

## 安全目標

- 插件只能拿到整理過的 TCP 監聽資訊，拿不到命令列、完整路徑、環境變數、實際 IP、遠端位址或其他使用者的程序名稱與 pid。
- 插件讀到的清單在結構上送不出本機；不靠使用者自己把兩個權限連起來想。
- 插件不能讓瀏覽器開啟它指定的網址，只能請宿主開啟自己服務的首頁。
- 所有檢查都在 main process，插件 id 取自 sender（Worker 的 RPC 通道或面板頁的 WebContents），不取自 payload。

## 1. 資訊外洩

- **資料最小化**：`LocalPortEntry` 只有 `id, port, bind, processName, pid, ownedByCurrentUser, via, startedAt, knownService`。`bind` 只有 `loopback`／`all`／`other`；`processName` 是淨化後的執行檔名稱（去除控制字元、bidi 覆寫與零寬字元，最長 64）。其他使用者的程序一律 `processName`、`pid`、`startedAt` 為 `null`。宿主內部欄位（例如 IPv4 旗標）在對應成 `LocalPortEntry` 時排除，測試逐一比對輸出的鍵。
- **權限互斥**：manifest 解析器在 `localPorts` 與 `network`（任何形式，含 `userGranted`）或 `links` 同時出現時回 `invalid_permissions`；`plugin.schema.json` 以 `dependentSchemas` + `not` 表達同一條規則。`links.openExternal` 可以把資料塞進網址帶出，所以 `links` 也排除。
- **網路層沒有出口**：面板頁與 Plugin Host 的 session 都把 proxy 設為宿主自己持有的 loopback 監聽埠（`pluginNoEgressProxy()`：`127.0.0.1:0` 由系統配置、記憶體內唯一、`unref`，收到的每條連線立刻關閉，不讀也不回任何位元組）、以 `<-loopback>` 取消 loopback 例外。這取代了先前「`127.0.0.1:1` 一定沒人聽」的假設：port 由宿主持有，其他程式綁不上（`EADDRINUSE`），不可能有人在那裡接住連線，單元測試與 e2e 都驗證。並設 `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')`（`electron/plugin-session-egress.ts`）。WebRTC STUN/TURN 與 WebTransport 不經過 `webRequest`，所以只靠 API 清單或 `webRequest` 擋不完；真實 Electron 驗收（`scripts/e2e-port-manager.mjs`）確認 UDP 與 TCP sink 都收不到資料，也收集不到 ICE candidate。插件的 `net.fetch` 由主程序經獨立的 `plugin-network` session 發出，不受影響。
- **其他管道**：Worker 沒有 `fetch`／`WebSocket`；面板頁只能載入插件套件內的檔案；`storage` 以插件為單位隔離，`ui.postMessage` 只限同一個插件；`eventSource`、`badge`、`reaction`、`feed` 只流向宿主。`feed` 是純文字且不能帶外部連結。測試確認 `localPorts` 插件的 `net.fetch`、`net.requestHost` 回 `not_permitted`，`links.openExternal` 因沒有任何 host 回 `not_permitted`，`feed` 的 `link` 只接受 `grantedHosts` 內的網域，而動態核准的網域現在只在 manifest 仍宣告 `network.userGranted` 時才計入（`effectivePluginGrantedHosts`），所以先前版本核准過的網域不會變成 `localPorts` 版本的外送管道。`evil-local-ports-exfil` fixture 實際嘗試 `net.fetch`、`requestHost`、feed link 與 Worker 呼叫 `openInBrowser`，全部被拒絕；在它的 manifest 加上 `network` 或 `links` 後則無法解析。
- **Worker 之間的資料通道（Phase 6 紅隊 H1）**：所有 Worker 先前都由同一個 Plugin Host 頁建立，共用 origin `agent-pets://plugin`，所以 `navigator.locks`、OPFS 可跨插件讀寫（已在真實 Electron 重現：A 寫入的 OPFS 檔案與鎖名稱 B 讀得到）。結構性修正是資料不變量而不是更長的 API 黑名單：Worker 以 `data:` URL 建立，每個 Worker 取得自己的 opaque origin（`self.origin === 'null'`），鎖與 OPFS 一律 `SecurityError`；插件模組仍透過帶 token 的 `agent-pets://plugin/<token>/…` 載入（該類回應加 `Access-Control-Allow-Origin: *`，host 資產沒有）。Worker 啟動時若 `origin !== 'null'` 就拒絕啟用（fail closed），原本的 API 黑名單保留為深度防禦。
- **宿主仲介的殘餘通道（誠實說明）**：搜尋了所有由宿主轉送資料的路徑，沒有找到插件 A 的資料能被插件 B 讀到的通道：`eventSource` 狀態只送到面板視窗的 renderer 且只有列舉狀態與時間，`pet.status` 的 `visibleState` 只來自 agentStore，`pet.react` 只是動畫。但全域共用配額（`eventSource` 全域 120 次／分與 100 個 session、`feed` 全域 60 則／10 分與通知中心容量）構成低頻寬的可用性隱蔽通道：一個插件耗盡配額，另一個插件觀察到被拒絕，每個時間窗約 1 bit。這不洩漏資料內容的結構，但在『兩個插件串通』的威脅下不能宣稱完全不可能；`localPorts` 插件仍受互斥保護，沒有任何網路出口，所以資料只能停在本機。
- **跨版本外洩（儲存目錄不變量）**：互斥只檢查單一版本，但 `storage` 會跨版本保留。v1 宣告 `localPorts` 並存下清單、v2 改宣告 `network`，若兩者讀同一個目錄就能送出舊資料，而重新同意畫面只會顯示「新增網路」。解法是資料不變量，而不是檢查轉換路徑：儲存目錄是 manifest 的純函數 `pluginStorageDirectoryName(manifest)`，宣告 `localPorts` 時為 `<pluginId>/data-local-ports/`，否則為 `<pluginId>/data/`。能列出連接埠的版本只讀寫前者，能連網的版本永遠讀不到，與更新路徑、降版、`keepData` 移除或重裝無關。`PluginBroker` 的記憶體快取以目錄名稱為鍵，manifest 在執行中改變時先把舊狀態寫回自己的目錄再重新載入。面板頁（`plugin-ui-<pluginId>/<儲存目錄>` 分割區）採同一個不變量：分割區以儲存目錄名稱分開，`localPorts` 與 `network` 版本永遠不共用瀏覽器儲存；同 id 更新或重裝（`version:installedAt` 變動）時開著的面板會被關閉，舊頁面不會留在新版本的 token 與 API 通道上（先前會，已在 e2e 重現並修正）。`PluginRegistry` 更新時清掉舊版本資料夾的規則與移除並保留資料時，都保留兩個目錄；`keepData=false` 刪除整個插件目錄。
- **已檢查的其他持久化位置**：插件設定值與密鑰由使用者在面板輸入，插件不能寫入；`grantedHosts` 只存使用者同意過的 host 且只有 `network.userGranted` 的插件能提出，與 `localPorts` 互斥；feed、徽章與診斷只在記憶體；`log.*` 會寫入本機 app log，但插件沒有任何讀取它的 API；面板主題圖片由使用者匯入。因此沒有第二個「插件可寫、之後可讀」的持久化路徑。

## 2. 結束程序遭濫用

`terminate` 是獨立的高風險權限（單位 `localPorts:terminate`），安裝時要勾選「我已了解這些變更」，首次安裝與更新新增時都一樣（`added-terminate`）。只有面板頁有這個方法；Worker 呼叫會回 `invalid_request`。

- **只能由使用者觸發**：沿用 trusted activation（1 秒、一次性、橋接層附加布林值，main 只接受 `=== true`），否則 `denied`。
- **檢查順序**：activation → 閘門（啟用、全域開關、權限）→ 冷卻 → 同一插件已有對話框 → 速率限制 → token → 目前快照 → 保護規則 → 確認框。冷卻放在對話框之前，所以被鎖住的插件不會再跳任何視窗。
- **只接受 `id`，不接受 pid**：沿用 token 設計。插件的輸入不會進入任何指令；真正送出訊號的 pid 是宿主自己查到、已驗證的整數。
- **受保護程序（`process_protected`）**：不屬於目前使用者；pid 為 `null` 或 ≤ 1；`startedAt` 為 `null`（無法證明 pid 沒有被重用，例如 Windows 上 PowerShell 被封鎖）；`via` 不為 `null`；`knownService` 不為 `null`；pid 在 Agent Pets 自己的集合（`process.pid`、`process.ppid`、`app.getAppMetrics()` 的所有 pid），或連接埠是 Agent Pets 實際解析出的連接埠；名稱不明（`null`）；名稱在受保護名單（`wslrelay.exe`、`wslhost.exe`、`wslservice.exe`、`vmmem`、`vmmemwsl`、`controlcenter`、`rapportd`、`sharingd`、`com.docker.backend`、`com.docker.vpnkit`、`docker desktop`、`orbstack`、`orbstack helper`、`limactl`、`rootlesskit`、`rootlessport`、`docker-proxy`、`slirp4netns`、`pasta`、`pasta.avx2`、`gvproxy`、`vpnkit`、`conmon`、`containerd`、`systemd`，以及前綴 `qemu-system-`）。Lima（Colima 的底層）用常駐的 `ssh` 轉發容器連線，結束它會中斷所有容器；`ssh` 也有其他用途，所以只在標題（`argv[0]`）以 `/ssh.sock [mux]` 結尾時標為 `via: 'container'` 而受保護。標題可以改寫，但冒用只會讓程序變成不能結束。名單是 `deepFreeze` 的 registry，查詢是不分大小寫、去掉 `.exe` 後的 Map 精確比對 O(1)，加上一份很短的前綴清單；Windows 的程序名稱帶 `.exe`，所以兩邊都先正規化，否則 `Docker Desktop.exe` 會漏掉。
- **只比對名稱，不比對路徑或簽章**：名稱比對是 fail-closed。冒用 `ControlCenter` 之類名稱的程式，唯一的結果是它自己變成不能結束；沒有任何方式讓一個受保護的程式因為名稱而變成可以結束，因為可結束必須通過所有規則，名稱規則只會增加拒絕。反過來，沒有列在名單上的系統程式仍靠「不屬於目前使用者」「`knownService`」等規則擋下；名單不完整的方向是漏擋，所以名單用來補上這些規則看不出的目標，而最後一道防線是使用者在對話框看到的程式名稱與 pid。
- **每次都由宿主確認**：原生 `dialog.showMessageBox`，文字由宿主決定（連接埠、程式名稱、pid），按鈕 `[取消, 結束]`，`defaultId` 與 `cancelId` 都是取消。同一個插件同時只有一個確認流程（含兩段式的整段），期間再呼叫回 `rate_limited`（比照 `requestHost` 的 pending 規則，並且不消耗速率額度）。
- **確認之後才重新檢查**：確認框可能開好幾分鐘，所以使用者按下確認「之後」才呼叫 `inventory.list({ fresh: true })`；這次擷取一定在呼叫之後才開始，不使用 5 秒快取，也不加入較早開始的查詢。必須找到完全相同的 `(pid, port, startedAt)` 才會送訊號：沒有就 `entry_stale`；該 pid 與該連接埠都已不在清單（且清單沒有被截斷）是 `gone`；擷取失敗是 `port_inventory_unavailable`，絕不在沒有成功比對的情況下送訊號。比對成功後，對新擷取的項目再跑一次保護規則，然後立刻送訊號。
- **兩段式結束**：Linux 以 pidfd 送 `SIGTERM`（不支援時與 macOS 相同，用 `process.kill(pid, 'SIGTERM')`），Windows 用固定文字的 PowerShell 對已比對身分的 handle 呼叫 `CloseMainWindow()`（`execFile`、`shell: false`、`windowsHide`、逾時 10 秒，pid 只經由環境變數傳入）。`%SystemRoot%` 用與清單擷取相同的驗證（不合格式就退回 `C:\Windows`）。Windows 的非零結束碼代表「程序還活著」，不是失敗。之後最多每 100 ms 以 `process.kill(pid, 0)` 探測存活，上限 3 秒（至多 30 次睡眠、31 次探測）。還活著就跳第二個對話框（文字明說會強制結束、未儲存資料可能遺失），確認後再做一次新鮮擷取與比對，才送 `SIGKILL`（Windows 是同一個 handle 的 `Kill()`），再等 3 秒。送出訊號前一刻會再讀一次該 pid 的啟動時間並比對：Windows 用固定文字的 PowerShell 一次呼叫，開啟程序 handle、比對 `StartTime` 毫秒後在同一個 handle 上 `Kill()`／`CloseMainWindow()`（pid、startedAt、force 以環境變數傳入，不進指令文字；退出碼 3 代表身分已變或程序已消失）；macOS 讀 `ps -o lstart=`，不符就不送訊號。Linux（x64、arm64）經 koffi 依固定順序呼叫：`pidfd_open` → 讀 `/proc/<pid>/status` 的 real uid（必須是目前使用者）與 `/proc/<pid>/stat` 的啟動時間 → 對同一個 fd `pidfd_send_signal`；兩段式結束共用這個 fd，結束流程的每條路徑都會關閉它。`ENOSYS` 或 seccomp 的 `EPERM`、koffi 載入失敗、其他架構時，退回讀身分後 `process.kill`。第二個對話框按取消同樣是 `cancelled`，且計入連續取消。
- **結束後再查一次**：一次新鮮擷取；該連接埠還有任何程序在監聽（例如 cluster 子程序），或目標程序在強制結束後仍然存活，回 `still_listening`，否則 `terminated`。宿主不會去追其他 pid。Windows 上由程序建立的 listening socket 會隨該程序關閉，即使子程序持有複製的 handle，所以 cluster 範例在 Windows 會得到 `terminated`；POSIX 的 fd 由子程序持有，連接埠仍在監聽。
- **速率限制**：每插件每 60 秒 10 次（`SlidingWindowLimiter`），超過回 `rate_limited`。
- **防止確認框疲勞**：連續取消 3 次後，10 分鐘內任何呼叫都直接回 `denied`、不跳對話框；冷卻以最後一次取消的時間起算，剛好滿 600 000 ms 時解除，解除後計數歸零（要再連續取消 3 次才會再次鎖住）。確認一次計數歸零。對話框本身出錯（例如沒有視窗）回 `host_unavailable`，不算取消。狀態只存在記憶體，與 `requestHost` 的 24 小時拒絕一樣，重新啟動 App 會歸零；插件停用、全域開關關閉或移除時由 `clearPlugin` 清除。確認框開著時插件被停用，確認後會再檢查一次閘門，回 `disabled`，不送訊號。
- **稽核**：每次通過 activation 的呼叫都在本機 app log 寫一行 `terminate plugin=<id> port=<port> process=<name> result=<結果或錯誤碼>`，不含參數或路徑；還沒查到項目的拒絕，port 與 process 為 `-`。沒有 activation 的呼叫不寫入，避免插件用不可信任的呼叫灌 log。這些 log 只留在本機；使用者回報問題時產生的診斷資料是否附上程式名稱，沿用診斷匯出的去識別化規則。
- **殘餘風險**：Linux 走 pidfd 時沒有空檔：比對身分與送訊號針對同一個程序，程序已結束時核心回 `ESRCH`，pid 被重用也不會送到新程序。Linux 退回路徑與 macOS 在比對與 `kill` 之間仍有很短的空檔（一次同步讀取或一次 `ps` 加一次 `kill`），只能縮小、不能消除；Windows 以單一 handle 把空檔縮到同一個程序內的幾個指令。新鮮擷取（確認該連接埠仍在監聽）到訊號送出之間，程序可能自行關閉該連接埠，訊號仍送給同一個程序。`startedAt` 精度：Windows 毫秒（已用 473 個程序比對 `StartTime` 與 CIM `CreationDate`，毫秒差 0）、Linux 10 ms（`/proc/<pid>/stat` 第 22 欄 jiffies × 10 ms 加 `/proc/stat` 的 `btime`；`btime` 本身是整秒，同一次開機內穩定）、macOS 1 秒（`ps lstart` 沒有更細的來源，不用原生程式碼就無法改善）；三者都是同一個正規化數值，供 token 與比對使用。確認框現在顯示宿主從清單取得的執行檔完整路徑（插件不能提供；取不到顯示『無法取得』），降低同名程式誤導。程式名稱可由任何人命名，使用者可能被同名程式誤導；使用者可能在對話框上誤判。Windows 的非 `/F` `taskkill` 對主控台程式通常無效，所以多數 Windows 結束流程會看到兩個對話框。

## 2.5 在瀏覽器開啟遭濫用

`links` 禁止 localhost 是因為任意本機網址可對本機服務發動 CSRF。`openInBrowser` 因此限制得很緊：

- **網址由宿主組出**：插件只傳 `list()` 回傳的 `id`。任何其他字串（包含網址、path）因格式不符回 `invalid_request`，或因簽章不符回 `entry_stale`。宿主組成 `http://127.0.0.1:<port>/`；項目只有 IPv6 socket 時組成 `http://[::1]:<port>/`。只用 `http`、只開首頁。
- **可開啟條件**：`ownedByCurrentUser`、`pid` 非 `null`、`bind` 為 `loopback` 或 `all`、`knownService` 為 `null`、pid 不在 Agent Pets 自己的 pid 集合（`process.pid` ∪ `app.getAppMetrics()`；Plugin Host 是隱藏視窗而非獨立程序），且 port 不是 `electron/main/ports.ts` 實際解析出的 hook／permission／presentation port（開發版可由環境變數覆寫，所以不寫死）。否則回 `not_openable`。
- **只能由使用者觸發**：沿用 `links.openExternal` 的 trusted activation：preload 的 capture listener 觀察 `isTrusted` 的 click 或 Enter／Space，效期 1 秒、一次性，橋接層把布林值附加為第二個參數，main 只接受 `=== true`，否則 `denied`。Worker 沒有這個方法。
- **速率限制**：每插件每 60 秒 5 次（`SlidingWindowLimiter`）。
- **殘餘風險**：首頁本身也可能是會產生副作用的頁面。只開首頁、需要點擊、清單看得到程序名稱可以縮小風險，不能消除。`*` 位址的 IP 家族來自 lsof 的 `t` 欄位（`IPv4`／`IPv6`），只綁 IPv6 萬用位址的程序開啟 `http://[::1]:<port>/`；`*` 沒有家族資訊時解析器直接丟錯、清單回 `port_inventory_unavailable`（不猜）。lsof 輸出格式的 fixture 依文件撰寫，沒有在真實 macOS 上驗證。

## 4. 不受信任的輸出

程序名稱可由任何人命名。宿主端淨化與上限由 Phase 1 的解析器負責（stdout 上限、逾時、最多 512 筆、解析失敗只回 `port_inventory_unavailable`）。插件面板頁沿用既有 CSP；文件要求顯示名稱時使用 `textContent`，不要用 `innerHTML`。

## 5. 資源耗用

- 宿主共用一份快取（5 秒），同時只跑一個查詢，重疊的請求共用同一個 Promise。
- `list()` 每插件每 60 秒最多 `⌊60 s ÷ 快取 5 s⌋ = 12` 次；常數由匯出的快取 TTL 推導，不另外寫死。
- 超過上限回 `rate_limited`；插件停用、全域開關關閉時回 `disabled` 並清除該插件的限流狀態；移除插件時由 `PluginInstall` IPC 清除。
- `terminate` 使用的 `list({ fresh: true })` 一定在呼叫之後才開始新的查詢，不回傳也不加入較早開始的查詢；在途查詢結束後，所有在它開始前到達的 fresh 呼叫共用同一次新查詢。

## 6. 不變條件

- `net.fetch` 與 `links` 仍禁止 loopback 與私有 IP；唯一的例外是 `openInBrowser`，網址完全由宿主組出，宿主不讀取頁面內容也不回傳給插件。
- `knownService` 是宿主內建、`deepFreeze` 的 registry，插件不能新增或修改。
- MCP 維持只用於呈現，不新增連接埠或程序相關工具。
- 插件仍拿不到 `x-agent-pets-token`，也不能接觸 hook server。
- 插件 id 一律取自 sender 或 runtime context。

## token（`id`）設計

`id = base64url(JSON [issuedAt, pid, port, startedAt]) + "." + base64url(HMAC-SHA256(key, JSON [pluginId, pid, port, startedAt, issuedAt]))`。

- `key` 是每次啟動由 `node:crypto` 產生的 32 位元組隨機值，只在記憶體；token 不能跨重啟，宿主也不保存逐插件的 token 表。
- `issuedAt` 是 `list()` 被呼叫時的時間（Phase 6 起；先前用可能已快取 5 秒的快照 `capturedAt`，使『30 秒』實際最多 25 秒），所以有效期剛好 30 秒。驗證流程：格式與長度（≤256）不符或不是標準編碼 → `invalid_request`；以呼叫者的插件 id 重新計算 HMAC，用 `crypto.timingSafeEqual` 比對，不符 → `entry_stale`（他人的 token、竄改、舊金鑰都落在這裡）；`now − issuedAt` 超過 30 秒或 `issuedAt` 在未來 → `entry_stale`。
- 通過後，被宣告的 `(pid, port, startedAt)` 必須仍在目前快照中（`openInBrowser` 可使用 5 秒內的快取）；pid 被重用而啟動時間不同、項目消失都回 `entry_stale`。
- 因為無狀態，Worker 輪詢不會讓面板手上的 id 失效；插件 B 的 token 對插件 A 無效。
- 殘餘風險：檢查快照到呼叫 `shell.openExternal` 之間有短暫空檔；`startedAt` 精度：Windows 毫秒、Linux 10 ms、macOS 1 秒；Windows 無 PowerShell 時 `ownedByCurrentUser` 為 `false`，項目不可開啟。

## 驗證

`tests/plugin-local-ports-token.test.mts`、`tests/plugin-local-ports.test.mts`、`tests/plugin-storage-directory.test.mts`、`tests/plugin-local-ports-api.test.mts`、`tests/port-inventory.test.mts`（fresh 與 IPv4 旗標）、`tests/plugin-manifest.test.mts`、`tests/plugin-permission-units.test.mts`、`tests/plugin-panel-view.test.mts` 與公開文件測試。
