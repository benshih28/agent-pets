# 本機連接埠管理（Local Port Manager）

Agent Pets 插件：列出這台電腦上正在監聽的 TCP 連接埠，在瀏覽器開啟自己的服務、結束占用連接埠的程式，並在有新服務出現或釘選的服務停止時通知你。插件 id 是 `local-port-manager`，以 Agent Pets 的 `localPorts` API（1.14.8 起）為基礎。

## 功能

- **面板**：每 10 秒自動更新的連接埠清單，顯示程式名稱、pid、綁定位址（僅本機、所有網路介面、特定位址）與啟動時間。綁在所有網路介面的服務會提示「區網可連線」。
- **在瀏覽器開啟**：只開 `http://127.0.0.1:<port>/`（或 `[::1]`）首頁，網址由 Agent Pets 組出，插件不能指定。
- **結束程式**：每次都由 Agent Pets 跳出確認視窗；沒在 3 秒內結束時會再問一次是否強制結束。系統、容器與其他使用者的程式不能結束。
- **搜尋、篩選、分組**：搜尋連接埠、程式名稱或 pid；篩選「只看我的」「只看區網可連線」「只看可開啟的」「隱藏系統與轉發」；依程式（預設）或狀態分組；依程式分組時，系統服務、容器／WSL 轉送與其他使用者的程式集中在最後的「系統與其他使用者」，預設收合。篩選與分組收在「篩選」按鈕裡，捲動時標題列與搜尋框固定在上方。
- **收合與精簡列表**：每個分組可以收合，收合狀態會記住；每組先顯示前 20 個，其餘按「顯示其餘 N 個」展開。每列只顯示連接埠、程式、綁定與「開啟」「結束」，區網說明與釘選、忽略收在列右側的展開按鈕裡。
- **釘選與忽略**：可以針對連接埠、程式，或程式＋連接埠。釘選的服務一律排在最上面，沒在執行時顯示「未在執行」；被忽略的服務不顯示也不通知，可在「忽略規則」逐條取消。
- **通知**：有新的本機服務、或釘選的服務停止時通知。錯誤訊息都是白話說明，不顯示錯誤碼。
- **Tray 與徽章**：Tray 的插件子選單有「暫停通知 1 小時」與「恢復通知」。寵物旁的徽章顯示停止的釘選服務數（「停 N」），或在開啟設定後顯示你自己程式中區網可連線的數量（「區網 N」）。

## 權限

| 權限 | 用途 |
|---|---|
| `localPorts`（list、openInBrowser、terminate） | 列出連接埠、在瀏覽器開啟、結束程式。後兩項只能由你親手點按鈕觸發。 |
| `schedule` | 定期檢查是否有新服務或釘選的服務停止。 |
| `storage` | 在本機保存釘選、忽略、篩選、分組與收合的分組。 |

插件**不能連網**：Agent Pets 不允許 `localPorts` 與 `network`、`links` 同時宣告，面板頁與 Worker 都沒有對外的管道，所以連接埠清單不會離開這台電腦。資料存在只有宣告 `localPorts` 的版本讀得到的目錄。

## 設定

在「設定 → 插件 → 本機連接埠管理 → 設定」調整。

| key | 說明 | 預設 |
|---|---|---|
| `language` | 語言：`auto` 跟隨系統語系，或指定 `zh-TW`、`en-US` | `auto` |
| `pollSeconds` | 檢查間隔（秒），30–600 | 60 |
| `notifyNewServices` | 有新的本機服務時通知 | 開 |
| `notifyPinnedStopped` | 釘選的服務停止時通知 | 開 |
| `badgePinnedStopped` | 徽章顯示停止的釘選服務數 | 開 |
| `badgeLan` | 徽章顯示自己程式中區網可連線的數量 | 關 |

## 已知限制

- 插件讀不到 Agent Pets 自己的語言設定。`language` 為 `auto` 時跟隨系統語系；想和 App 一致，請在設定中直接指定。
- 實際檢查間隔由 Agent Pets 決定：取插件設定、30 秒與你在全域設定的最小間隔（預設 60 秒）中最大的值。
- 「暫停通知」只存在記憶體，重新啟動 Agent Pets 後會恢復通知。
- 部分系統程式（例如 macOS 的 `rapportd`）屬於你的帳號，面板仍會顯示「結束」按鈕，但 Agent Pets 會擋下並說明原因。
- 改了語言設定後，要重新開啟面板才會套用。
- 徽章的「區網 N」只算你自己、可以處理的程式；面板的「只看區網可連線」則列出所有綁在全部網路介面上的服務，包含系統服務與容器／WSL 轉送，所以兩者數字可能不同。
- 只在 macOS 實機驗證過；Windows 與 Linux（實驗性）只有 Agent Pets 的服務層測試。
- Windows 上按「結束」跳出確認視窗時，Agent Pets 的面板可能會被收起。這是 Agent Pets 本身的問題，修正已送出（[agent-pets#62](https://github.com/Ponpon55837/agent-pets/pull/62)），要等 App 發布新版才會生效。

## 回報問題

在 Agent Pets 的插件頁按「回報問題」，會在 [agent-pets-plugins](https://github.com/Ponpon55837/agent-pets-plugins/issues) 開新 issue，標題自動帶上插件 id 與版本。也可以直接到那裡開 issue，標題請以 `[local-port-manager]` 開頭並附上版本，方便找到。請勿貼上密鑰、token 或個人資料。

## 開發

從原始碼安裝：在 Agent Pets 開啟「設定 → 插件 → 進階 → 開發者模式」，再選擇 `port-manager/plugin` 資料夾。

```bash
# 單元測試
node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/port-manager-plugin.test.mts

# 真實 Electron 驗收（先建置 App；在螢幕外執行，會攔截瀏覽器與確認視窗）
pnpm exec vite build
node port-manager/scripts/e2e.mjs
```

### 打包與發布

1. 修改 `plugin/` 後調高 `plugin/plugin.json` 的 `version`；已發布的版本號不能重複使用。
2. 在 repo 根目錄執行：

   ```bash
   node port-manager/scripts/pack-plugin.mts
   ```

   腳本用 `~/.config/agent-pets/plugin-signing/local-port-manager-ed25519-private.pem` 簽章（可用 `--key` 指定），以 Agent Pets 的簽章驗證與安裝檢查確認成品，輸出到 `port-manager/release/`（git 已忽略），並印出可貼進插件商店 `index.json` 的版本項目。相同內容在任何時區都產生相同的 SHA-256。
3. 在 `agent-pets-plugins` 的 fork 把套件放進 `packages/`，把印出的項目加到 `local-port-manager` 的 `versions`，再發 PR。

私鑰只放在本機，不可加入套件或任何 git 倉庫。金鑰指紋是 `680e 5220 28fe 07b2`；更換金鑰時，已安裝的使用者必須重新確認信任新指紋。

## English

Local Port Manager is an Agent Pets plugin that lists the TCP ports listening on this computer, opens your own services in the browser, ends the program that holds a port, and tells you when a new server appears or a pinned service stops. Its id is `local-port-manager`; it is built on the Agent Pets `localPorts` API (1.14.8 or later).

### Features

- **Panel**: a port list that refreshes every 10 seconds, with program name, pid, bind address (this computer only, all network interfaces, a specific address) and start time. Servers bound to all interfaces are flagged as reachable from your network.
- **Open in browser**: opens only the home page `http://127.0.0.1:<port>/` (or `[::1]`). Agent Pets builds the address; the plugin cannot choose it.
- **End a program**: Agent Pets asks for confirmation every time, and asks again before force-ending a program that did not exit within 3 seconds. System, container and other users' programs cannot be ended.
- **Search, filters, grouping**: search by port, program name or pid; filter to mine only, network-reachable only, openable only, or hide system and forwarded entries; group by program (the default) or by status. When grouped by program, system services, container/WSL forwards and other users' processes share a “System and other users” group at the end, collapsed by default. Filters and grouping live behind the Filters button, and the header and search box stay pinned while you scroll.
- **Collapsible, compact list**: each group can be collapsed and remembers it; a group shows its first 20 entries, with “Show N more” for the rest. A row shows only the port, program, binding, Open and End; the network warning and pin/ignore options sit behind the row’s expand button.
- **Pins and ignore rules**: by port, by program, or by program on a port. Pinned services always come first and show "Not running" when stopped; ignored services are hidden and never notify, and each rule can be removed under "Ignore rules".
- **Notifications**: for new local servers and for pinned services that stop. Errors are explained in plain language instead of error codes.
- **Tray and badge**: the plugin's tray submenu has "Pause alerts for 1 hour" and "Resume alerts". The badge beside the pet shows the number of stopped pinned services ("Off N"), or, when turned on, the number of your own network-reachable servers ("LAN N").

### Permissions

| Permission | Used for |
|---|---|
| `localPorts` (list, openInBrowser, terminate) | Listing ports, opening in the browser and ending programs. The last two only run after your own click. |
| `schedule` | Checking regularly for new servers and stopped pins. |
| `storage` | Saving pins, ignore rules, filters, grouping and collapsed groups on this computer. |

The plugin **cannot reach the network**: Agent Pets does not allow `localPorts` together with `network` or `links`, and neither the panel page nor the worker has a way out, so the port list never leaves this computer. Its data is stored in a directory that only versions declaring `localPorts` can read.

### Settings

Change them in Settings → Plugins → Local Port Manager → Settings.

| key | Meaning | Default |
|---|---|---|
| `language` | Language: `auto` follows the system language, or choose `zh-TW` or `en-US` | `auto` |
| `pollSeconds` | Check interval in seconds, 30–600 | 60 |
| `notifyNewServices` | Notify about new local servers | on |
| `notifyPinnedStopped` | Notify when a pinned service stops | on |
| `badgePinnedStopped` | Badge: number of stopped pinned services | on |
| `badgeLan` | Badge: your own network-reachable servers | off |

### Known limits

- The plugin cannot read the Agent Pets language setting. With `language` set to `auto` it follows the system language; choose a language in the settings to match the app.
- Agent Pets decides the real check interval: the largest of the plugin setting, 30 seconds, and your global minimum interval (60 seconds by default).
- The pause set by "Pause alerts for 1 hour" lives in memory only; alerts resume when Agent Pets restarts.
- Some system programs that run under your account (for example `rapportd` on macOS) still show an End button; Agent Pets blocks the request and explains why.
- A language change applies the next time the panel opens.
- The "LAN N" badge counts only your own programs that you can act on, while the panel's "Network-reachable only" filter lists every server bound to all interfaces, including system services and container or WSL forwards, so the two numbers can differ.
- Only verified on a real macOS machine; Windows and Linux (experimental) are covered by the Agent Pets service tests only.
- On Windows, the Agent Pets panel may close when the End confirmation appears. This is an Agent Pets issue; a fix has been submitted ([agent-pets#62](https://github.com/Ponpon55837/agent-pets/pull/62)) and takes effect once the app ships it.

### Reporting issues

Use "Report issue" on the Agent Pets plugin page: it opens a new issue in [agent-pets-plugins](https://github.com/Ponpon55837/agent-pets-plugins/issues) with the plugin id and version in the title. You can also open one there yourself; start the title with `[local-port-manager]` and include the version. Do not paste secrets, tokens or personal data.

### Development

Install from source: turn on Settings → Plugins → Advanced → Developer mode in Agent Pets and choose the `port-manager/plugin` folder.

```bash
# Unit tests
node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/port-manager-plugin.test.mts

# Real Electron acceptance run (build the app first; runs off screen and intercepts the browser and dialogs)
pnpm exec vite build
node port-manager/scripts/e2e.mjs
```

#### Packing and publishing

1. After changing `plugin/`, raise `version` in `plugin/plugin.json`; a published version number cannot be reused.
2. From the repository root run:

   ```bash
   node port-manager/scripts/pack-plugin.mts
   ```

   The script signs with `~/.config/agent-pets/plugin-signing/local-port-manager-ed25519-private.pem` (override with `--key`), checks the result with the Agent Pets signature verifier and install planner, writes it to `port-manager/release/` (ignored by git), and prints the version entry for the plugin store `index.json`. The same content gives the same SHA-256 in any time zone.
3. In your fork of `agent-pets-plugins`, put the package in `packages/`, add the printed entry to the `versions` of `local-port-manager`, and open a pull request.

Keep the private key on this computer only, never in a package or any git repository. The key fingerprint is `680e 5220 28fe 07b2`; if the key changes, installed users must confirm trust in the new fingerprint.
