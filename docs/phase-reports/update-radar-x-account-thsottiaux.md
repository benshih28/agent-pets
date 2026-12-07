# Update Radar：X 追蹤帳號改回 @thsottiaux

日期：2026-12-07  
基準 commit：`c802215`（`feature/agent-updates-radar`）  
基準版本：`update-radar` `0.4.1`  
完成版本：`update-radar` `0.4.2`

## 範圍

使用者決策：「X 的帳號改回追蹤 tibo」。X 貼文來源從 `@ajambrosino` 改回 `@thsottiaux`（Tibo），行為不變，只換帳號與顯示名稱。

- 來源定義：`update-radar/plugin/dist/core.js`、`update-radar/src/config.mjs` 的 id 改為 `x-thsottiaux`，username、url、publicUrl、label 一併更新。連結允許清單由設定的 username 推導，現在只接受 `x.com/thsottiaux` 與其貼文路徑。
- 面板與獨立頁：顯示名稱、篩選選項、總覽「@thsottiaux 今日」、對話串 aria-label、通知文字改為 `@thsottiaux`，頭像字母由 `A` 改為 `T`。
- 舊資料：`x-ajambrosino` 與更早的 `tibo-x` 都是未知來源 id，載入時連同其更新、knownIds 與 baseline 一起丟棄；新來源第一次收集只建立基準、不發通知。schema 維持 v5。
- 不變：Codex 重設頁仍只顯示 codex-resets.com 資料，不恢復 Tibo 貼文綁定；manifest 權限不變（x.com 已在 network 與 links）。

## 驗證

| Gate | 結果 |
|---|---|
| `update-radar` 測試（`node --test tests/*.test.mjs`） | 36／36 通過 |
| 根目錄單元測試 | 1950 個，1947 通過、2 略過；失敗 1 個為 `quota-parsing.test.mts` 的 Codex `auth.json` 刷新，與本次改動無關 |
| 舊狀態遷移測試 | `tibo-x` 與 `x-ajambrosino` 狀態皆被丟棄，`x-thsottiaux` 建立安靜基準，0 則通知 |
| 負面測試 | `x.com/ajambrosino/status/…` 被 `isAllowedSourceUrl` 拒絕；Codex 重設 sourceUrl 只接受 @thsottiaux |
| 換行字元檢查 | 通過 |
| `tsc -p tsconfig.tests.json` | 24 個錯誤，皆在 `tests/update-radar-plugin.test.mts`，改動前即存在 |
| eslint | `update-radar/` 未在 eslint 設定中宣告 globals，既有 `no-undef` 錯誤；逐檔與改動前比對數量相同 |
| 打包 | `pack-plugin.mts` 產出 `update-radar-0.4.2.agentpet-plugin`，簽章與安裝檢查通過，包內無 `ajambrosino` |

## 安全檢查

- 未新增網路主機或連結主機；允許清單仍由單一 username 推導，舊帳號連結會被拒絕。
- 舊帳號快取資料在載入時移除，不會以新來源名義顯示或通知。

## 殘留風險

- X 公開頁面格式若再改版，解析器會回報 `x_profile_format_changed`，與帳號無關。
- 已安裝 0.4.1 的使用者要安裝 0.4.2 才會切換帳號。

## 版本

外掛 patch 升級：`update-radar` `0.4.1` → `0.4.2`（使用者已確認）。
