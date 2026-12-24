# Host API 參考（apiVersion 1）

每個成功呼叫直接回傳下表的值；失敗會 reject 一個 `Error`，其 `code` 為下列錯誤字串。不要依賴錯誤訊息以外的內部資料。完整 TypeScript 宣告見 [`agent-pets-plugin.d.ts`](agent-pets-plugin.d.ts)，完整錯誤碼表見[這裡](../security/ipc-error-codes.zh-TW.md)。

| 方法 | 權限／回傳 | 失敗與可複製範例 |
|---|---|---|
| `feed.notify(item)` | `contributes.feed`；`{itemId, delivery}` | `invalid_request`, `host_not_allowed`, `rate_limited`, `queue_full`, `duplicate`, `disabled`, `not_permitted`。`await api.feed.notify({title:'Done',body:'Build passed.'})` |
| `pet.react(reaction, options?)` | `contributes.reaction`；`{accepted:true}` | `invalid_request`, `rate_limited`, `queue_full`, `not_found`, `disabled`, `not_permitted`。`await api.pet.react('happy')` |
| `pet.status()` | `permissions.agentStatus`；`PetStatusChange[]` | `not_permitted`, `agent_status_unavailable`, `disabled`。`const pets = await api.pet.status()` |
| `pet.onStatusChange(fn)` | `permissions.agentStatus`；解除訂閱函式 | 同步拋 `not_permitted` 或 `invalid_request`。`const off = api.pet.onStatusChange(s => api.log.info(s.visibleState))` |
| `net.fetch(url, options?)` | `permissions.network`；`{status,headers,body,isBase64Encoded?}` | `invalid_request`, `host_not_allowed`, `too_many_redirects`, `timeout`, `too_large`, `rate_limited`, `disabled`, `not_permitted`。`const r = await api.net.fetch('https://api.example.com/status')` |
| `net.requestHost(host, reason)` | `network.userGranted`；`{granted:true,host}` | `invalid_request`, `rate_limited`, `denied`, `host_not_allowed`, `disabled`, `not_permitted`。`await api.net.requestHost('api.example.com','Read release notes')` |
| `links.openExternal(url)`（僅面板頁） | `permissions.links`；`{opened:true}` | `invalid_request`, `host_not_allowed`, `denied`, `rate_limited`, `host_unavailable`, `disabled`, `not_permitted`。需直接在點擊或 Enter／Space handler 呼叫：`await api.links.openExternal('https://docs.example.com/release')` |
| `ports.list()` | `permissions.localPorts`；`{entries,truncated,capturedAt,platformSupport}`（Worker 與面板頁） | `not_permitted`, `rate_limited`, `port_inventory_unavailable`, `disabled`, `invalid_request`。每個插件每分鐘最多 12 次（宿主快取 5 秒，所以 60 秒 ÷ 5 秒）。`const { entries } = await api.ports.list()` |
| `ports.terminate(id)`（僅面板頁） | `permissions.localPorts.terminate`；`{result:'terminated'\|'still_listening'\|'cancelled'\|'gone'}` | `denied`, `not_permitted`, `invalid_request`, `entry_stale`, `process_protected`, `rate_limited`, `port_inventory_unavailable`, `host_unavailable`, `disabled`。直接在點擊或 Enter／Space handler 呼叫：`await api.ports.terminate(entry.id)` |
| `ports.openInBrowser(id)`（僅面板頁） | `permissions.localPorts.openInBrowser`；`{opened:true}` | `denied`, `not_permitted`, `invalid_request`, `entry_stale`, `not_openable`, `rate_limited`, `port_inventory_unavailable`, `host_unavailable`, `disabled`。傳入 `ports.list()` 取得的 `id`，並直接在點擊或 Enter／Space handler 呼叫：`await api.ports.openInBrowser(entry.id)` |
| `secrets.get(key)` | manifest `permissions.secrets`；`string` | `not_permitted`, `secret_unavailable`, `secret_not_found`, `disabled`。`const token = await api.secrets.get('githubToken')` |
| `settings.get()` | `contributes.settings`；非密鑰設定物件 | `not_permitted`, `settings_invalid`, `disabled`。`const options = await api.settings.get()` |
| `settings.onChange(fn)` | 回傳解除訂閱函式 | 立即同步拋 `invalid_request`。一般設定變更，以及密鑰新增、更新或清除都會觸發 callback；傳入值只含非密鑰設定。請在 callback 中呼叫 `api.secrets.get(key)` 讀取已授權密鑰。`api.settings.onChange(v => api.log.info(v.repository))` |
| `schedule.every(seconds, fn)` | manifest `permissions.schedule`；取消函式 | 同步拋 `not_permitted`、`schedule_invalid`（已有 16 個有效排程時也是）；同一回呼重疊的執行會被跳過。`const cancel = api.schedule.every(300, refresh)` |
| `storage.get(key)` | `permissions.storage`；`{found,value}` | `invalid_request`, `too_large`, `disabled`, `not_permitted`。`const saved = await api.storage.get('etag')` |
| `storage.set(key,value)` | `permissions.storage`；`{stored:true}` | 同上。`await api.storage.set('etag','abc')` |
| `storage.remove(key)` | `permissions.storage`；`{removed:boolean}` | `invalid_request`, `disabled`, `not_permitted`。`await api.storage.remove('etag')` |
| `log.info/warn/error(...values)` | 插件面板診斷記錄；`{logged:true}` | `invalid_request`, `too_large`, `disabled`。`await api.log.warn('Retrying', code)` |
| `commands.onInvoke(fn)` | `contributes.commands`；解除訂閱函式 | callback 不是函式時立即同步拋 `invalid_request`。插件不能自行觸發指令。`const off = api.commands.onInvoke(id => api.log.info('Command', id))` |
| `badge.set(badge|null)` | `contributes.badge`；`{set:boolean}` | `invalid_request`, `rate_limited`, `disabled`, `not_permitted`。`await api.badge.set({text:'OK',tone:'info'})`；`await api.badge.set(null)` 清除。 |
| `agent.emit(event)` | `contributes.eventSource`；`{accepted:true}` | `invalid_request`, `rate_limited`, `not_permitted`, `disabled`。`await api.agent.emit({sessionId:'build-1',state:'thinking'})` |
| `ui.postMessage(data)` | `contributes.panelView`；`{delivered:boolean}` | `invalid_request`, `too_large`, `rate_limited`, `disabled`。`const result = await api.ui.postMessage({type:'refresh'})` |
| `ui.onMessage(fn)` | `contributes.panelView`；解除訂閱函式 | 立即同步拋 `invalid_request`。`const off = api.ui.onMessage(message => api.log.info(message.type))` |
| `theme.get()` | 不需要權限（Worker 與面板頁）；`{apiVersion:1, mode, tokens}` | `invalid_request`, `disabled`。`const { mode, tokens } = await api.theme.get()` |
| `theme.onDidChange(fn)` | 不需要權限（Worker 與面板頁）；解除訂閱函式 | 立即同步拋 `invalid_request`。`const off = api.theme.onDidChange(t => api.log.info(t.mode))` |
| `usage.list(query)` | `permissions.usage`；`{today,timeZone,hourSince,rows}`（Worker 與面板頁） | `invalid_request`, `rate_limited`, `host_unavailable`, `disabled`, `not_permitted`。`await api.usage.list({grain:'day',from:'2026-12-01',to:'2026-12-23'})` |
| `quota.get()` | `permissions.quota`；`{updatedAt,providers}`（Worker 與面板頁） | `invalid_request`, `rate_limited`, `disabled`, `not_permitted`。`const { providers } = await api.quota.get()` |
| `turns.list(cursor?)` | `permissions.turns`；`{epoch,oldestSeq,latestSeq,rows}`（Worker 與面板頁） | `invalid_request`, `rate_limited`, `disabled`, `not_permitted`。`const { rows } = await api.turns.list()` |
| `skills.list()` | `permissions.skills`；`{skills,unread,truncated}`（Worker 與面板頁） | `invalid_request`, `rate_limited`, `host_unavailable`, `disabled`, `not_permitted`。`const { skills } = await api.skills.list()` |
| `usage.onChange(fn)`、`quota.onChange(fn)`、`turns.onChange(fn)` | 同一個權限；解除訂閱函式 | 立即同步拋 `invalid_request`，Worker 另有 `not_permitted`。回呼不附資料。`api.usage.onChange(refresh)` |
| `locale.get()` | 不需要權限（Worker 與面板頁）；`'zh-TW'\|'en-US'` | `invalid_request`, `disabled`。`const locale = await api.locale.get()` |
| `locale.onDidChange(fn)` | 不需要權限（Worker 與面板頁）；解除訂閱函式 | 立即同步拋 `invalid_request`。`const off = api.locale.onDidChange(locale => api.log.info(locale))` |

`usage`、`quota`、`turns`、`skills`、`locale` 需要 Agent Pets 1.15.2；各欄位見[讀取用量、額度、回合、技能與語言](host-data.zh-TW.md)。

`net.fetch` 的 method 為 `GET`、`POST`、`PUT`、`DELETE`、`PATCH`；可送出的 header 僅 `accept`、`authorization`、`content-type`、`if-modified-since`、`if-none-match`、`x-api-key`。Request body 最多 256 KB。回應只保留 `content-type`、`etag`、`last-modified`、`retry-after`；二進位 body 以 base64 字串回傳並設 `isBase64Encoded: true`。`requestHost` 的 reason 為 1–120 字。

`PetStatusChange` 僅含 `petId`、`name`、`agentFamily`、`previousState`、`visibleState`、`dnd`、`at`。`net.fetch` 僅允許 HTTPS 公開 DNS 網域；最多 3 次 redirect，每一跳都重新驗證網域與 DNS。插件網路請求不會送出或儲存 Cookie；需要登入時，請使用 `authorization` header 與已宣告的密鑰。Host API 成功直接回傳，不包 `{ok,value}`。`previousState` 與 `visibleState` 是 `idle`、`thinking`、`tool-running`、`waiting-permission`、`waiting-input`、`success`、`error`、`offline` 之一（小寫、以連字號分隔）。

`ports.list()` 只回傳 TCP 監聽 socket：`{id, port, bind, processName, pid, ownedByCurrentUser, via, startedAt, knownService}`。`bind` 為 `loopback`、`all` 或 `other`（不給實際 IP）。`processName` 是淨化後的執行檔名稱（最長 64 字元），不含路徑、命令列，也不是程序自己改寫的標題；其他使用者的程序，`pid`、`processName`、`startedAt` 都是 `null`；轉發的連接埠若認得出轉發程式，`via` 為 `wsl` 或 `container`，包括 Lima 與 Colima 常駐的 `ssh`（Linux 上由 root 執行的 Docker 認不出來，`via` 為 `null`，也不能結束）；`knownService` 是宿主維護的 id，例如 `airplay-receiver`。`id` 是不透明 token，只在 `ports.list` 呼叫後 30 秒內、且只對取得它的插件有效。`terminate` 的確認框會顯示宿主取得的執行檔完整路徑。顯示名稱時請用 `textContent`，不要用 `innerHTML`：任何程式都能自取名稱。`openInBrowser` 不接受網址；宿主只會對你自己的 loopback 或全介面服務開啟 `http://127.0.0.1:<port>/`（只有 IPv6 的 socket 則是 `http://[::1]:<port>/`），每分鐘最多 5 次；其他使用者的程序、綁在區網 IP 的 socket、有 `knownService` 的系統服務與 Agent Pets 自己的連接埠都回 `not_openable`。`entry_stale` 表示 id 已過期、屬於其他插件，或程序已換人。平台不支援、系統工具不存在或逾時時，呼叫以 `port_inventory_unavailable` 拒絕。Linux 的 `platformSupport` 為 `experimental`。

`ports.terminate(id)` 只接受 `ports.list()` 取得的 `id`，不接受 pid。可信任的點擊之後，宿主用自己的原生對話框顯示連接埠、程式名稱與 pid（預設按鈕是「取消」），插件不能改文字。使用者確認後，宿主重新擷取連接埠清單，確認同一個 pid 仍以相同的啟動時間監聽同一個連接埠，才送出結束要求（`SIGTERM`；Windows 是要求主視窗關閉，沒有視窗的程式不會理會）。3 秒後程式還活著，會用第二個對話框詢問是否強制結束（`SIGKILL`，Windows 是直接結束程序，未儲存的資料可能遺失），只有第二次確認才會送出。結果：`terminated`；結束後連接埠仍有程式在監聽（例如 cluster 子程序）則是 `still_listening`，宿主不會追著結束其他程序；使用者按取消是 `cancelled`；程式早已不在是 `gone`。其他使用者的程序、pid ≤ 1、Agent Pets 自己的程序與連接埠、有 `via` 或 `knownService` 的項目、沒有啟動時間的項目，以及依執行檔名稱比對的系統、WSL 與容器執行環境程式，一律回 `process_protected`。連續取消 3 次後，10 分鐘內每次呼叫都以 `denied` 拒絕且不顯示對話框（確認一次就歸零，狀態只存在記憶體）。同一個插件同時只會有一個對話框，期間再呼叫回 `rate_limited`，60 秒內第 11 次呼叫也是。Worker 沒有這個方法。

`log.*` 會依插件保留（200 筆、每筆最多 1000 字元）供**診斷**分頁顯示，也會經過遮蔽後寫入 App 紀錄，頻道為 `plugin:<plugin-id>`；見[測試與除錯](debugging.zh-TW.md)。

`agent.emit` 僅接受 `{sessionId, state}`。狀態為 `thinking`、`tool-running`、`idle`、`done`、`error`；`done` 與 `error` 是終態，要開始新工作階段必須用新 id。接收時間由宿主指定，並在獨立清單固定標示「來自插件：<插件名稱>」。這些狀態是未驗證的插件聲明，不會成為內建 Agent 事件，也不會觸發 Permission、XP、成就、History、quota 或通知。

`storage.*` 以 `disabled` 拒絕時，除了插件被停用，也可能是儲存檔當時讀不到（例如被防毒軟體鎖住）；這次呼叫不會更動已存的資料，稍後再試即可。1.15.4 之前，讀取失敗一次後要重新啟動 App 才會恢復。

`theme.get` 回傳使用者目前看到的主題（面板的淺色或深色模式）的 `--ap-*` token，沒有主題時回傳內建色盤。變更事件會合併為 100 ms 內一次，且不會重複送出與上一份相同的快照。每個插件拿到的快照都相同，不含插件 id、圖片或路徑。面板頁另外會在 `<html>` 上收到同一組 CSS 自訂屬性；token 表與保證見[面板主題](panel-themes.zh-TW.md#在插件中讀取主題--ap-host-api-theme)。

`ui.postMessage` 與 `ui.onMessage` 在插件 Worker 和已開啟的面板頁之間交換 JSON 資料。每則訊息最多 256 KB；每個插件、每個方向每秒最多 20 則。面板關閉時 Worker 訊息會以 `{delivered:false}` 成功回傳且不排隊。面板頁 API 子集與瀏覽器限制見[自訂面板頁](panel-view.zh-TW.md)。

指令需先在 manifest 宣告，只能由使用者在該插件的面板頁或 Tray 觸發。`commands.onInvoke` 會收到已宣告的指令 id。使用者觸發後可能得到 `invalid_request`（指令格式錯誤）、`disabled`（插件或總開關關閉）、`not_permitted`（指令未宣告）、`rate_limited`（同一指令一秒內重複觸發）或 `host_unavailable`（插件 Worker 尚未就緒）；面板會對不可用、未授權或速率限制顯示本地化狀態，其他錯誤顯示一般操作失敗。Tray 項目與寵物外觀是 manifest 貢獻，沒有額外 Host API。

插件停用、移除或崩潰時會清除徽章。格式錯誤的徽章（包括文字超過 6 個 Unicode 字元）會以 `invalid_request` 失敗且不消耗速率；有效更新每秒超過一次則以 `rate_limited` 失敗。寵物可見時，狀態列最多顯示 2 個插件徽章，其餘合併為 `+N`。狀態列寬度不夠時（寵物較小、狀態詞較長、有額度），先拿掉 `+N`，再由後往前拿掉徽章；被拿掉的徽章仍在該行的提示與螢幕閱讀器標籤中。徽章最寬 42 px，較長的文字以省略號收尾。
