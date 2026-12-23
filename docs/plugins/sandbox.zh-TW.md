# 沙箱與執行環境

插件背景程式在宿主建立的受限 Web Worker 執行；插件只收到凍結的 `api.*` 物件與自己的 Host API 回覆。Worker 無 Node.js、shell、process、Electron、環境變數、其他插件的 API 或資料。插件模組只能從自己的已安裝套件載入。

以下 Web API 在 Worker 中被移除／不可用：

- `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`：使用 `api.net.fetch`，並在 manifest 宣告 HTTPS host。
- `indexedDB`、`caches`、`BroadcastChannel`：使用 `api.storage` 保存自己插件的 JSON 資料。
- 巢狀 `Worker`、`SharedWorker`：背景任務用 `api.schedule.every`。
- Worker 的原生跨執行緒 `postMessage`：只使用宿主提供的 `api.*`；插件間沒有訊息通道。

網路隔離也在 API 之下的網路層強制。Worker 所在的宿主頁面與每個插件面板頁，都跑在 proxy 指向連不上的位址、連 loopback 也不例外（`<-loopback>`）的 session 裡，WebRTC 也只能經 proxy 傳輸。所以即使是不經過請求過濾的管道，例如 WebRTC STUN/TURN 或 WebTransport，也送不出本機。proxy 管不到 DNS 查詢，而主機名本身就能夾帶資料（`dns-prefetch`、TURN 伺服器、ICE candidate），所以每個插件頁面還帶著只列出自己的連線白名單，由 Chromium 的網路程序直接拒絕查詢。頁面若仍使用 WebRTC，可能會被關閉。插件檔案走 `agent-pets://` 協定，`api.net.fetch` 由宿主在另一個 session 發出，兩者都不受影響。

每個 Worker 都由 `data:` URL 建立，各自擁有 opaque origin：Web Locks、OPFS 等以 origin 為單位的儲存不可用，插件之間無法共用（origin 不是 opaque 時 Worker 拒絕啟動）。插件 session 的所有流量都導向宿主自己持有、會立刻關閉每條連線的 loopback 埠。

外部網路由 Host 透過 Electron `net.request` 代理。Host 只接受 HTTPS、無 URL 帳密、空或標準 443 port；解析每個網域並拒絕任何非公開 IPv4／IPv6 位址。每次 redirect（最多 3 次）都建立新請求並重做 URL、授權清單與 DNS 檢查。插件請求不會送出或儲存 Cookie；需要登入時請使用 `authorization` header 與已宣告密鑰。每個插件 Worker 每 10 秒收到 heartbeat，30 秒沒有 pong 就會終止並復原；連續 3 次崩潰後停用插件並在通知中心告知。其他 API 的資料、大小與速率限制見[限制表](limits.zh-TW.md)。
