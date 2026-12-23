# 權限與使用者同意

只宣告功能需要的權限。安裝確認框會列出已要求的權限；插件預設停用，使用者還要自行啟用插件與全域開關。以下文字是確認框顯示的原文（網域、密鑰名稱依 manifest 代入）：

| Manifest 權限／貢獻 | 確認框文字 |
|---|---|
| `network.hosts: ["api.example.com"]` | `連線至 api.example.com` |
| `links.hosts: ["docs.example.com"]` | `在瀏覽器開啟 docs.example.com` |
| `secrets: ["githubToken"]` | `讀取密鑰設定「githubToken」` |
| `schedule` | `依排程執行` |
| `storage: true` | `在本機儲存插件資料` |
| `agentStatus: true` | `得知 Agent 忙碌、閒置或等待的狀態` |
| `usage: true` | `讀取 token 用量統計`（中風險） |
| `quota: true` | `讀取 Agent 額度百分比`（中風險） |
| `turns: true` | `得知每個回合何時開始與結束`（中風險） |
| `skills: true` | `查看你為 AI 工具安裝的技能名稱與說明`（高風險） |
| `localPorts.list: true` | `列出本機正在監聽的連接埠與程式名稱`（高風險） |
| `localPorts.openInBrowser: true` | `在瀏覽器開啟本機正在執行的服務（只開首頁）`（中風險） |
| `localPorts.terminate: true` | `結束占用連接埠的程式（每次都會再向你確認）`（高風險，安裝畫面需勾選「我已了解這些變更」） |
| `contributes.feed: true` | `在寵物狀態泡泡顯示通知` |
| `contributes.reaction: true` | `要求寵物做出反應` |
| `contributes.commands` | `在插件面板提供指令按鈕` |
| `contributes.tray` | `在 Tray 選單新增項目` |
| `contributes.badge: true` | `在寵物狀態列顯示徽章` |
| `contributes.skins` | `提供 N 個寵物外觀`（依 manifest 數量代入） |
| `contributes.panelThemes` | `提供 N 個面板主題`（低風險；數量是單位的一部分，新增主題會重新詢問） |
| `contributes.panelThemeFonts` | `附帶面板用的自訂字型`（中風險；任一主題附帶 `.woff2` 字型時顯示） |
| `contributes.eventSource` | `在獨立狀態列顯示插件回報的工作狀態` |

`network.hosts` 是預先同意清單。若也設 `userGranted: true`，插件可呼叫 `api.net.requestHost(host, reason)`；host 是不含萬用字元的 DNS 名稱，reason 為 1–120 字。每次申請都會先檢查公開 DNS，再顯示原生確認框。使用者拒絕同一網域後 24 小時內不會再提示；每插件最多每 10 分鐘申請 3 次。通過的動態網域會出現在設定面板，可撤銷。即使已同意，HTTP、IP literal、localhost、私有／保留 IP 或 DNS 解析到非公開位址的請求仍會被拒絕。

`links.hosts` 是供面板頁呼叫 `links.openExternal()` 的獨立精確網域白名單，不會賦予網路存取能力。只有目前這次可信任的點擊或 Enter／Space 鍵盤操作才能開啟；網址必須是 HTTPS、不得含帳密或自訂 port，每插件每分鐘最多嘗試 5 次，且不接受萬用字元。

`localPorts` 讓插件透過 `api.ports.list()` 列出本機 TCP 監聽連接埠（連接埠、綁定範圍、程式名稱、是否為你的程式、啟動時間）；`list` 必須是 `true`。宣告 `localPorts` 的 manifest 不得同時宣告 `network`（含 `userGranted`）或 `links`，否則以 `invalid_permissions` 拒絕，讓資料無法經由宿主代為連線的管道離開本機。`openInBrowser` 讓面板頁在可信任的點擊之後，用瀏覽器開啟使用者自己服務的 `http://127.0.0.1:<port>/`（或 `http://[::1]:<port>/`）；網址由宿主依不透明 id 組出，插件不能指定，Agent Pets 自己的連接埠與系統服務一律拒絕。`terminate` 讓面板頁在可信任的點擊之後，請求結束某個項目背後的程式；Agent Pets 每次都用自己的確認框顯示連接埠、程式名稱與 pid（預設按鈕是「取消」），你按下確認後還會重新檢查一次該程式。系統、容器與 WSL 的程式、其他使用者的程序、Agent Pets 自己，以及不知道啟動時間的項目，一律以 `process_protected` 拒絕。程式沒有理會第一次要求時，要再確認一次才會強制結束。連續取消 3 次後，這個插件 10 分鐘內都會被拒絕（只存在記憶體，重新啟動 App 會歸零）。宣告 `localPorts` 的插件使用獨立的儲存目錄，與沒有宣告的版本互不相通，所以更新時拿掉 `localPorts`、改宣告 `network`，也讀不到先前存下的資料。詳見[本機連接埠威脅模型](../security/plugin-local-ports-threat-model.md)。

`skills` 讓插件透過 `api.skills.list()` 列出使用者的 Claude Code、Codex、Gemini CLI 與 OpenCode 技能資料夾裡的技能。說明可能提到專案或公司名稱，所以和 `network` 或 `links` 一起宣告會以 `invalid_permissions` 拒絕。見[讀取用量、額度、回合、技能與語言](host-data.zh-TW.md)。

`usage`、`quota`、`turns` 不含專案名稱、路徑、session id、提示、帳號與方案名稱，可以和 `network`、`links` 一起宣告。某個版本既讀得到宿主資料（含 `agentStatus` 與插件先前存下的資料）又連得到網站時，安裝畫面會列出這些資料與網站；更新若新增這種組合，需要再次勾選；`requestHost` 的確認框也會列出資料。見[讀取用量、額度、回合與語言](host-data.zh-TW.md)。

`locale.get()`、`locale.onDidChange()`、`theme.get()`、`theme.onDidChange()` 與面板頁上的 `--ap-*` token 不需要權限，安裝確認也不會多出項目；它們只提供使用者已經看得到的顯示數值（見[面板主題](panel-themes.zh-TW.md#在插件中讀取主題--ap-host-api-theme)）。

## 安裝畫面會顯示什麼

安裝、更新、降版或重新安裝前，畫面會顯示來源（目錄、本機檔案或開發資料夾）、版本變化、作者簽章狀態，以及每項權限的白話說明，並**依風險分組**：網路、連結、密鑰與列出本機連接埠屬高風險，儲存、排程、Agent 狀態、用量、額度與回合屬中風險，顯示類貢獻屬低風險。更新時，新增的權限會與既有權限分開列出。無法辨識的權限單位一律以高風險顯示。

更新若新增任何權限或貢獻項目會要求重新同意。拒絕時保留已安裝版本。高風險變更還需要勾選「我已了解這些變更」，且焦點一開始在取消：簽章金鑰變更、簽章被移除，新增網路、連結、密鑰權限，或資料新增了可能送達的網站。第一次儲存密鑰時，App 會顯示一次性提示，說明密鑰以系統安全儲存區加密（macOS 可能詢問鑰匙圈存取）。`contributes.settings` 讓插件讀取使用者在面板填入的非密鑰設定；`format: "secret"` 欄位只能用 `api.secrets.get` 讀取，從不回傳給一般 settings API。
