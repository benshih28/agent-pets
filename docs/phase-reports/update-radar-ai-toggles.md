# Update Radar：OpenAI 變更紀錄新格式與面板選擇顯示的 AI

日期：2026-12-22  
基準 commit：`80a1df4`（`feature/agent-updates-radar`）  
基準版本：`update-radar` `0.4.4`  
完成版本：`update-radar` `0.4.5`

## 問題與範圍

1. OpenAI API 來源從 2026-12-21 14:34 起連續失敗 9 次，錯誤為 `source_format_changed`。`changelog.md` 仍回 200（約 112 KB），但結構改為 `## What's new` 加 `## Full changelog / ### December, 2026 / #### Dec 21`，日期標題從 `###` 降成 `####`；`extractDatedSections` 只認 `##`、`###`，解析出 0 則。
2. 使用者想依設定精靈整合的 AI 決定預設顯示哪些雷達，之後會加 Gemini。插件 API 讀不到 adapter 安裝狀態，使用者決定只做面板手動勾選、預設全開，並和第 1 項一起發布。

## 修正

- `dist/core.js`
  - `extractDatedSections` 接受 `####` 日期標題；日期段落遇到比它高一層以上的非日期標題時結束（日期在 `##`、`###` 時維持原本「只有 `##` 才結束」）。`## What's new` 區塊沒有日期，不會被收進來。
  - 新增 `AI_GROUPS`（`openai`：OpenAI · Codex；`anthropic`：Claude），每個來源加 `ai` 欄位。
- `dist/main.js`
  - 狀態新增 `aiGroups`、`disabledAi`，來源多帶 `ai`；`normalizeDisabledAi` 丟掉未知值，全部關掉的舊值視為全開。
  - 關掉的組不進 `dueDefinitions`（排程、重新整理、單一來源重試都不抓）。
  - `radar:set-ai { ai, enabled }`：關掉最後一組不生效；重新打開時把該組來源移出 `baselineSourceIds` 並立即抓取，期間出現的內容只當新基準、不通知。Codex 重設通知改為來源已在基準內才發。
- `ui/panel.js`
  - `visibleRadarState`：收到狀態時濾掉關掉的來源、更新、Codex 重設與基準。
  - `renderAiVisibility`：隱藏 Codex 重設頁籤、總覽 Codex 列、@thsottiaux 今日列與沒有可見來源的篩選選項；目前在 Codex 頁時回到總覽；頁籤左右鍵跳過隱藏的頁籤。
  - `renderAiToggles`、`setAiEnabled`：來源狀態收合區內的「顯示的 AI」開關（`role="switch"`），最後一組停用並提示「至少要顯示一個 AI。」，等待 worker 回應時全部停用、重繪後保留焦點。
- `ui/panel.css`：`.ai-toggle*` 樣式，沿用 `switch-track`。
- `plugin.json`：0.4.5。
- `UI_DESIGN_SPEC.md`：新增 2.3.5。

## 驗證

| Gate | 結果 |
|---|---|
| `tests/update-radar-plugin.test.mts` | 104／104 通過，新增 6 項：`####` 日期標題與 What's new 排除且 id 與舊格式相同；每個來源都有 AI 組；關掉後不抓取、單一來源重試也不抓、不能全部關掉、未知組被忽略、存入 storage；重新打開立即抓取且不通知（含 Codex 重設）；重啟後保留選擇、全部關掉或未知值視為全開；面板過濾與 Codex 頁籤處理 |
| `update-radar` 測試 | 36／36 通過 |
| 根目錄單元測試 | 2123 個，失敗 1 個為既有的 `quota-parsing.test.mts` Codex `auth.json` 刷新，與本次無關 |
| `vue-tsc --noEmit` | 通過 |
| `tsc -p tsconfig.tests.json` | 24 個錯誤，與改動前相同 |
| eslint | 309 個（改動前 306），多出 3 個是 `panel.js` 新程式用到 `window`、`document` 的 `no-undef`，與既有錯誤同一原因（`update-radar/` 未宣告 browser globals） |
| `git diff --check` | 通過 |
| 實際頁面 | 以實際下載的 `changelog.md` 解析出 48 則，與使用者 storage 中 48 則的 id 比對，只有 12/21 GPT-6.2 Cyber 一則是新的，舊項目不會重發通知 |
| 畫面 | headless Chromium 載入面板與使用者實際的 `radar-state`：423 寬全開、關 Claude、關 OpenAI · Codex（淺色與深色）、278 寬，開關與隱藏行為正確、無溢出 |

## 已知限制

- 不會依設定精靈自動決定；要自動需要主程式新增插件可讀的 adapter 狀態 API。
- 開關在「來源狀態」收合區內，預設收合。
