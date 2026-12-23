# 範例

這些原始碼只供參考，放在文件資料夾，不會打包或隨 App 發佈。每個範例的 `plugin.json` 都由測試呼叫正式 `parsePluginManifest` 驗證，測試也檢查範例面板頁的顏色、圓角與字族只來自 `--ap-*`。

- [hello-feed](examples/hello-feed/)：快速開始的完成版；載入後顯示一則泡泡。
- [github-pr-watch](examples/github-pr-watch/)：示範 manifest host allowlist、`network.userGranted`、`secrets`、`settings`、`schedule` 與 `dedupeKey`。設定面板需存入 `githubToken` secret；若無 token，GitHub API 可能有較低的匿名速率上限。範例不記錄 token。
- [event-source-status](examples/event-source-status/)：送出短暫的 observe-only 狀態，並以插件來源標籤獨立顯示，不進入內建 Agent 狀態。
- [panel-demo](examples/panel-demo/)：在設定面板讀取插件儲存資料，並與背景 Worker 互傳訊息。只用 `--ap-*` 主題 token 設計樣式，所以會跟著使用者的面板主題與淺色／深色模式。
- [pomodoro](examples/pomodoro/)：25 分鐘專注提醒，只使用 Agent 狀態、排程、通知與徽章 API。
- [break-reminder](examples/break-reminder/)：完成版的[逐步教學](tutorial.zh-TW.md)插件：排程、通知、指令、Tray 項目、設定表單與面板頁（顏色、圓角與字族取自 `--ap-*`，間距取自共用的 `tokens.css`）。
- [port-manager](examples/port-manager/)：`localPorts` 的參考實作。面板列出正在監聽的連接埠（程序名稱、pid、啟動時間），對綁定在所有網路介面的服務顯示區網警告，說明已知的系統服務，可在點擊後開啟自己的本機服務，也可在點擊並通過宿主確認框後結束它（`terminate`）；Worker 以最短的 30 秒間隔輪詢，只要有新的開發伺服器就送一則純文字通知（第一輪只建立基準，不通知）。宣告 `localPorts` 的插件不能同時宣告 `network` 或 `links`，資料不會離開本機。
- [usage-card](examples/usage-card/)：`usage`、`quota`、`turns`、`locale` 的參考實作。面板以 App 語言顯示今天的 token、額度與最近的回合，並自動更新；任一額度視窗用到 80% 以上時，Worker 會顯示徽章。沒有宣告 `network`，所以資料不會離開本機。
- [skin-pack](examples/skin-pack/)：只有寵物外觀的插件套件，不含 `entry` 或 Worker。

先照[快速開始](getting-started.zh-TW.md)建立 `hello-feed`，再看[逐步教學](tutorial.zh-TW.md)，然後閱讀[API 參考](api-reference.zh-TW.md)與[安全須知](security.zh-TW.md)。
