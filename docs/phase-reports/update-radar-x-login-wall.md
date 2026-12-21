# Update Radar：X 要求登入的錯誤訊息與 Codex 重設公告

日期：2026-12-21  
基準 commit：`45755c8`（`feature/agent-updates-radar`，已合併 main 1.14.10）  
基準版本：`update-radar` `0.4.3`  
完成版本：`update-radar` `0.4.4`

## 問題與範圍

@thsottiaux 來源自 2026-12-18 21:46 UTC 後連續失敗，錯誤為 `x_profile_invalid`。`https://x.com/thsottiaux` 對 `AgentPetsPlugin/1`、一般 Chrome UA 與 curl 都只回 15 KB 的「JavaScript is not available」空殼頁面，Googlebot 回 403；單篇貼文頁也沒有 `threaded_conversation_with_injections_v2`。X 不再對未登入訪客提供內容，不是雷達特有的封鎖。`syndication.twitter.com` 時間軸回 429、`cdn.syndication.twimg.com` 回 403，也不能替代。

使用者決策：保留 X 來源，改成清楚的錯誤訊息，Codex 重設資訊先用 codex-resets.com；並在 Codex 重設卡片顯示最近一則公告的文字與連結。

## 修正

- `dist/core.js`：`parseXProfile` 收到不含 `@<username>` 且符合空殼頁面的 HTML 時丟 `x_login_required`；其他不含帳號的頁面仍為 `x_profile_invalid`。
- `dist/main.js`：`x_login_required` 時自動重試間隔為 6 小時（`X_LOGIN_REQUIRED_RETRY_SECONDS`），不再每 5 分鐘到 1 小時打 X；手動重試不受影響。
- `ui/panel.js`：
  - `isXLoginRequired`：來源列顯示「X 目前要登入才能讀取，Codex 重設改看 codex-resets.com」與下次重試時間，狀態標籤為「需要登入」；總覽「@thsottiaux 今日」在沒有當天貼文時顯示同樣說明。
  - `appendCodexResetAnnouncement`：Codex 重設卡片在事實列下方，以更新動態的 `renderXPost` 顯示 `latestReset`（頭像、帳號、「重設公告」標籤、時間、小型「查看 X 原文」）。`renderXPost` 新增可選的 `typeLabel`，預設值不變。
  - `announcementText`：拿掉內文中的 `https://t.co/…` 短網址；拿掉後為空時不顯示公告。
- `ui/panel.css`：`.codex-reset-announcement` 上方細線分隔與間距。
- `UI_DESIGN_SPEC.md`：新增 2.3.4，取代 2026-11-05「Codex 頁不顯示公告」的限制。

## 驗證

| Gate | 結果 |
|---|---|
| `tests/update-radar-plugin.test.mts` | 98／98 通過，新增 4 項：空殼頁面判定 `x_login_required`、其他頁面仍為 `x_profile_invalid`；login wall 時來源為 error 且 6 小時後重試、Codex 來源不受影響；面板來源列與今日列的說明；公告交給 `renderXPost`、t.co 拆除、空內容不顯示 |
| `update-radar` 測試 | 36／36 通過 |
| 根目錄單元測試 | 2116 個，失敗 1 個為既有的 `quota-parsing.test.mts` Codex `auth.json` 刷新，與本次無關 |
| `vue-tsc --noEmit` | 通過 |
| `tsc -p tsconfig.tests.json` | 24 個錯誤，與改動前相同 |
| eslint | 306 個，與改動前相同（`update-radar/` 未宣告 browser globals 的既有 `no-undef`） |
| 換行字元檢查、`git diff --check` | 通過 |
| 實際頁面 | 以實際抓到的 x.com 空殼頁面餵 `parseXProfile`，得到 `x_login_required` |
| 畫面 | 以 headless Chromium 載入面板與使用者實際的 `radar-state`，截 423 寬淺深色與 360 寬的 Codex 重設頁、423 寬總覽，無溢出 |

## 安全檢查

- 未新增網路或連結主機，permissions 未變更。
- 公告連結仍經 `safeSourceUrl`，只接受目前帳號的 `https://x.com/<username>/status/<id>`；`latestReset` 在 `main.js` 已限制內文 280 字、連結經 `safeAnnouncementUrl` 驗證。
- 公告內文以 `textContent` 寫入，不解析 HTML。

## 殘留風險

- X 恢復公開頁面前，「@thsottiaux 發了新貼文／新續文」通知不會出現；Codex 重設通知改由 codex-resets.com 判斷，行為不變。
- 空殼頁面判定依賴「JavaScript is not available」字樣；X 改字時會回到 `x_profile_invalid`，只影響錯誤說明。
- 未在隔離 Electron 中檢查畫面；Windows／Linux 未測。

## 版本

外掛 patch 升級：`update-radar` `0.4.3` → `0.4.4`（使用者要求發 PR 到外掛庫）。
