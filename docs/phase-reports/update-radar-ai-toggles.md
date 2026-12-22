# Update Radar：OpenAI 變更紀錄新格式、在插件設定選擇顯示的 AI 與 Gemini 來源

日期：2026-12-22  
基準 commit：`80a1df4`（`feature/agent-updates-radar`）  
基準版本：`update-radar` `0.4.4`  
完成版本：`update-radar` `0.5.0`

## 問題與範圍

1. OpenAI API 來源從 2026-12-21 14:34 起連續失敗 9 次，錯誤為 `source_format_changed`。`changelog.md` 仍回 200（約 112 KB），但結構改為 `## What's new` 加 `## Full changelog / ### December, 2026 / #### Dec 21`，日期標題從 `###` 降成 `####`；`extractDatedSections` 只認 `##`、`###`，解析出 0 則。
2. 使用者想依設定精靈整合的 AI 決定預設顯示哪些雷達，之後會加 Gemini。插件 API 讀不到 adapter 安裝狀態，使用者決定只做面板手動勾選、預設全開，並和第 1 項一起發布。
3. 使用者要求「幫我加上 gemini」：新增 Gemini 組與 Gemini API、Gemini CLI 兩個來源。
4. 使用者問依 UI skill 是否有更好的位置，決定「改成插件設定頁的開關」：開關從面板「來源狀態」收合區移到宿主的插件設定表單。
5. 使用者問「總覽／更新動態在兩個與三個時都一樣」：分頁列固定切三欄，關掉 OpenAI · Codex 後 Codex 重設分頁隱藏，剩下兩個分頁仍各佔 1/3、右邊空一格。
6. 使用者要求「Claude Code 上限改成按版本數算」：近期每版 110～160 條，上限 150 條只放得下最新一版。完整收 3 版就超過面板訊息預算，使用者選「精簡資料格式後多收幾版」。
7. 插件商店 PR #39 的審查意見，逐項核對都成立：
   - 關掉 AI 再打開時，來源回 304 的分支沒有把來源加回基準，下一個新版被當成首次讀取而不通知（Claude Code 與 Codex 重設都會）。
   - `MAX_UPDATES` 1000 與 `claude-code` 的 `maxItems` 相同，總數先依日期砍到 1000 筆，整版捨棄還沒輪到，其他來源較舊的項目就沒了。
   - `ui/panel.js` 另存一份 `unpackUpdates` 的理由不成立：面板協定自 App 1.3.0 起提供插件目錄內的 `.js`，早於本插件要求的 1.4.0。
   - `aiGroups` 寫進存檔與面板訊息但沒人讀。
   - 同步進行中連續重開兩個 AI，第二次拿到第一次的同步，自己的來源沒有抓取。核對時另外發現：同步進行中套用設定，同步結束會用開始時的基準覆寫，剛移出的來源又回到基準。
   - `ui/panel.js` 有一段註解放錯位置。
8. 使用者要求以 0.4.4（`80a1df4`）到目前工作區的整個 0.5.0 改動再審查一次，另找到 12 點，全部修正：
   - 同步進行中的手動重新整理、單一來源重試只拿到正在跑的那次同步，自己的來源沒有抓（0.4.4 就有，第 7 項的立即抓取讓它更常發生）。
   - 存檔只記 800 個額外的已知識別碼，預算捨棄的 Claude Code 舊版本先占滿，其他來源被捨棄的舊項目重新讀到時會再通知（第 6 項的存檔格式造成）。
   - 同步失敗時，等待它的設定變更會中斷而沒套用；啟動時先讀設定再訂閱，中間的變更會漏接；讀不到設定時把存檔裡關掉的 AI 全部打開；啟動套用設定後沒存檔。
   - Gemini API 的粗體標題跨行時讀不到，標題變成整段第一句（實際資料中有 2 則）；標題寫「no longer available」被判成新增；Gemini CLI 沒有 What's Changed 的發布說明整版被略過。
   - 關掉 OpenAI · Codex 時，總覽隱藏的 Codex 列與 X 今日列仍占格線列，多出間距。
   - 階段報告驗證表的數字是第 7 項之前的；同步測試以固定輪數等待，日後可能偶發失敗。
9. 第 8 項修正後再審查一次，找到 6 點，全部修正：
   - 第 8 項本身的問題：Gemini CLI 的保底收錄把章節標題與「**Full Changelog**」黏進條目；「unavailable」「turned off」範圍太寬，「can now be turned off」「Fixed unavailable errors」被判成移除；設定變更要等整個同步佇列跑完才套用，期間排隊的同步仍會抓剛關掉的 AI。
   - 沒有警示時（最常見的情況），總覽一樣多一道間距（0.4.4 就有）。
   - 外掛關閉期間重新打開的 AI，啟動時只做到期同步、沒有立即抓取（0.4.4 就有）。
   - 佇列在最後一次檢查與清空之間有一小段空檔，這時的要求會被漏掉。
10. 插件商店 PR #39 的第二次審查（`b608470`），逐項核對都成立：
   - 從 0.4.4 升級後 Claude Code 仍只有 1 版：存檔的 ETag 沿用到新版，上游沒變時回 304，一直用舊規則解析出的結果（以實際 releases 模擬重現）。
   - `normalizeUpdate` 為了保留舊識別碼另用 `identityTitle`／`singleLineBoldLead`，但 Gemini API 是 0.5.0 才加的來源，沒有已發布的舊識別碼要保留。
   - 面板的 `groupKey` 與 GitHub 連結白名單寫死來源 id 與 repo，可改由 `SOURCE_DEFINITIONS` 推出。
   - `packUpdates` 的摘要模式 2 與 `performRefresh` 的 `.slice(0, MAX_UPDATES)` 實際不會用到。
   - 審查者另提同步佇列可改成單一 promise 串接（未驗證）；保留現有佇列，理由見修正。
11. 插件商店 PR #39 的第三次審查（`ff5f6ee`）：「上一版」顯示錯的版本。GitHub releases 的 `publishedAt` 只到日期，`sortUpdates` 同一天改依識別碼排序，`withVersionComparisons` 再取清單中下一個不同版本當上一版。實際資料 v2.1.349～v2.1.351 都在 12/16 發布，排序變成 v2.1.352、v2.1.349、v2.1.351、v2.1.350，899 條中 178 條的上一版錯誤（v2.1.352 的 112 條、v2.1.349 的 65 條、v2.1.351 的 1 條）（0.4.4 就有，當時通常只收 1 版而看不出來）。
12. 第 11 項後，使用者要求再找沒檢查到的地方。這次以真實資料從面板實際顯示的值往回核對，另找到 3 點：
   - GitHub releases 的日期以 UTC 取，台灣晚上（UTC 上午前）發布的版本顯示成前一天：Claude Code 7 版中 6 版、Gemini CLI 5 版中 3 版；台灣當天凌晨發布的 v2.1.354 顯示「昨天」（0.4.4 就有）。
   - 類型判斷：開頭是「Remote Control: Fixed …」這種範圍前綴時認不出開頭動詞，內文提到 remove 就判成移除；「Released OpenAI … SDK」因開頭動詞清單沒有 Released，內文有 retired 就判成棄用（0.4.4 就有）。
   - 總覽「重要更新」三格全是 Claude Code v2.1.354／353／352（每版都有幾條小的 Removed），「Lyria RealTime shutdown」「fine-tuning API shut down」被擠出總覽（0.5.0 改收多版後才出現，與第 11 項同類：改了前提卻沒檢查依賴舊前提的程式）。
13. 對 `c656708` 的檢查另找到 3 點，逐項重現都成立：
   - 同步途中在設定關掉 Gemini，當輪仍抓取 Gemini 並送出「Gemini CLI … 已發布」：設定排在兩次同步之間套用，進行中的同步看不到（第 8、9 項的設計）。
   - 訊息預算捨棄最舊版後，只重試其他來源，Claude Code 最舊保留版的「上一版」消失：第 11 項改為不沿用舊的 `previousVersion`，重新比較時收錄的版本裡已沒有更舊的版本（第 11 項造成）。
   - 同一天較舊的版本較晚補發時（v2.1.350 在 v2.1.351 之後發布），仍排在 v2.1.351 前面：第 12 項加上 `publishedAtTime` 後排序先比時間（第 12 項造成）。
14. 對 `96aaecb` 的複審另找到 4 點，逐項重現都成立。前三點的共同原因是第 13 項只看「最後一次的設定值」，同步途中的變化會被蓋掉：
   - 同一輪同步中關掉又打開 Gemini：太早打開時，那次同步照常抓取並把新版發成通知（應該當成重新打開、只當基準）；較晚打開時，那次同步已跳過 Gemini，結束時設定看起來沒變，不會立即補抓。
   - 通知逐則送出，前一則還在送時關掉另一個 AI，後面那則仍會送出（第 13 項只在送出前判斷一次）。
   - 讀取 X 主頁期間關掉 OpenAI，主頁回應後仍會發出貼文詳情請求。
   - 排序以 UTC 日期判斷「同一天」，面板顯示本地日期：洛杉磯顯示為 12/16 的版本可能排在 12/17 之前；台北同一天但跨 UTC 午夜的版本不會依版號排序（第 13 項造成）。
15. 對 `4ab0c84` 的複審另找到 3 點，逐項重現都成立：
   - 前一筆設定還在寫入存檔或更新面板時關掉又打開 Gemini，兩次切換被合併成「沒變」，沒有立即補抓，之後的同步會把新版發成通知：第 14 項只在同步進行中記錄關掉的 AI。
   - 同步中關掉又打開 Gemini，同步結束前停用外掛：記錄只在記憶體裡，重啟後遺失。
   - 第 14 項以本地日期判斷同一天，比較函式每次比較都建立 `Intl.DateTimeFormat`：以實際資料 977 則量測，排序加版本比較由約 3 ms 變成約 350 ms。
16. 對 `b7ffbe5` 的複審另找到 3 點，逐項重現都成立：
   - 套用設定後記錄馬上清掉，但 `radar-state` 可能寫不進去（例如宿主的儲存上限設為 64 KiB，狀態約 225 KB）：重啟後既沒有套用結果也沒有記錄，重新打開的 Gemini 第一次讀到的新版會被當成一般更新通知。
   - 第 15 項在啟動讀不到設定時以存檔的開關套用記錄：存檔裡 Gemini 是開著的，記錄裡的 Gemini 就被當成重新打開而抓取，之後也會通知，但宿主那邊它其實已關掉。
   - 重新打開的 AI 在補抓途中停用外掛：來源的下次讀取時間沒有清掉，重啟後要等原本的排程才抓。
17. 插件商店 PR #39 第四次審查（`c656708`）的 4 點。第 13～16 項只處理另外貼來的複審，這則審查當時沒有逐點核對：
   - 保留中最舊那版的「上一版」在 304 或重啟後消失：第 13 項已修（沿用之前算出、且確實比它舊的 `previousVersion`）。以真實資料核對，升級後、304、重啟、重啟後 304 都是 v2.1.349 → v2.1.348；`dd01f46` 四種情況都是空白。審查建議改為解析時以完整清單算好存下並移除 `withVersionComparisons`；沒有照做，因為第 13 項的做法已涵蓋這些情況，改寫會再動一次存檔內容與已驗證的排序。缺的是 304 與重啟的測試。
   - 總覽「一個來源最多一格」在只開一個 AI 時漏掉需留意的卡片並空格：真實資料只開 Gemini 為 1 則需留意、1 則一般，只開 OpenAI 為 2 則。
   - `UNPREFIXED_GROUP_SOURCES` 可移除：分組鍵只存在面板記憶體。
   - worker 的 `isSafeSourceUrl` 仍以前綴比對 GitHub 連結，會接受 `/releases-other`。
18. 對 `0b6f457` 的複審另找到 1 點，重現成立：啟動時讀不到設定、下一次同步前重讀才得知 Gemini 已關掉（或啟動時就讀到），這條路沒經過 `onSettingsChange`，不會寫進 `radar-turned-off`；這時 `radar-state` 又超過儲存上限的話，重啟後既沒有「關掉」的存檔也沒有記錄，之後重新打開 Gemini，關閉期間的新版會被當成一般更新通知。

## 修正

- `dist/core.js`
  - `extractDatedSections` 接受 `####` 日期標題；日期段落遇到比它高一層以上的非日期標題時結束（日期在 `##`、`###` 時維持原本「只有 `##` 才結束」）。`## What's new` 區塊沒有日期，不會被收進來。
  - 新增 `AI_GROUPS`（`openai`：OpenAI · Codex；`anthropic`：Claude；各帶對應的 `settingKey`），每個來源加 `ai` 欄位。
- `plugin.json`：`contributes.settings` 宣告 `showOpenAi`、`showClaude`、`showGemini` 三個布林設定，預設 true，由宿主在插件設定頁畫成開關。
- `dist/main.js`
  - 狀態新增 `disabledAi`、`aiSettingsAllOff`（審查後移除沒有用到的 `aiGroups`），來源多帶 `ai`；`normalizeDisabledAi` 丟掉未知值，全部關掉的舊值視為全開。
  - 關掉的組不進 `dueDefinitions`（排程、重新整理、單一來源重試都不抓）。
  - `aiSettingsFrom`：設定為 false 的組視為關掉；全部關掉時照常全部顯示並設 `aiSettingsAllOff`；讀不到設定時全部顯示（第 8 項起，啟動時讀不到設定改為沿用存檔，沒有存檔才全部顯示）。
  - 啟動時以 `api.settings.get()` 套用（設定優先於 storage 的舊值），`settings.onChange` 時重新套用；重新打開的組把來源移出 `baselineSourceIds` 並立即抓取，期間出現的內容只當新基準、不通知。Codex 重設通知改為來源已在基準內才發。
- `ui/panel.js`
  - `visibleRadarState`：收到狀態時濾掉關掉的來源、更新、Codex 重設與基準。
  - `renderAiVisibility`：隱藏 Codex 重設頁籤、總覽 Codex 列、@thsottiaux 今日列與沒有可見來源的篩選選項；目前在 Codex 頁時回到總覽；頁籤左右鍵跳過隱藏的頁籤。
  - 「來源狀態」說明文字補「要隱藏某個 AI，到插件設定調整。」；`aiSettingsAllOff` 時總覽警示列加「插件設定把 AI 全部關掉了，先全部顯示」。面板不畫開關（初版曾在來源狀態收合區內自畫開關，依 UI 規範改到宿主設定頁）。
- `ui/panel.css`：`.overview-alert-notice`（沒有箭頭的警示列）。
- Gemini（`dist/core.js`、`dist/main.js`、`ui/panel.js`、`ui/index.html`）
  - `AI_GROUPS` 加 `google`（Gemini）；來源 `gemini-api`（`https://aistudio.google.com/docs/changelog.md`，條列、`boldLeadTitles`、最多 24 筆、摘要 320 字）與 `gemini-cli`（`google-gemini/gemini-cli` GitHub releases，`per_page=30`、`stableOnly`、`pullRequestTitles`、最多 60 筆）。
  - 日期標題去掉 `{#12-18-2026}` 錨點；`boldLeadTitles` 以 `**標題**:` 當標題並由 `inferBoldTitleChangeType` 依標題判斷類型（例如「Lyria 4 … GA」內文提到其他模型下線，仍判為新增）。只對 Gemini API 生效，其他來源標題與識別碼不變。
  - `parseGithubReleases` 依 `definition.repo` 檢查 release 網址；`pullRequestEntries` 只取 What's Changed、拿掉 `by @user in …/pull/N`、去掉 `feat(x):` 前綴並依前綴給類型，cherry-pick 修補改寫成「Patch release: cherry-picked <sha>.」；維護項目全部被濾掉時保留原清單。
  - `notificationEntries`：版本通知與同日通知改為依來源分組（任何 `github-releases` 來源、任何 `splitBullets` 來源），標題用來源名稱；Claude Code 的 dedupe key 不變。`isSafeSourceUrl` 對 GitHub 來源用 `repo` 判斷。
  - 面板：`groupKey` 支援 Gemini CLI 版本卡與 Gemini API 日期卡（加來源前綴，Claude 的鍵不變）；`safeSourceUrl` 允許 `aistudio.google.com/docs/` 與 `google-gemini/gemini-cli/releases`；來源標籤、供應商「Google」與篩選選項。
  - 權限：`network.hosts`、`links.hosts` 新增 `aistudio.google.com`（Gemini CLI 用既有的 `api.github.com`、`github.com`）。原本用 `ai.google.dev/gemini-api/docs/changelog.md.txt`，但它會 301 轉址到 `aistudio.google.com/docs/changelog.md.txt` 再到 `.md`，宿主擋下未宣告的主機而回 `host_not_allowed`；改成直接讀最終網址。
- 分頁列（`ui/panel.css`）：`.radar-tabs` 改用 `grid-auto-flow: column` 與 `grid-auto-columns: minmax(0, 1fr)`，隱藏的分頁不佔欄。
- Claude Code 以版本數收錄與精簡格式（`dist/core.js`、`dist/main.js`、`ui/panel.js`）
  - `claude-code` 讀最近 10 版、整版收錄，`maxItems` 1000、`trimByRelease`。
  - `fitStateToMessageBudget` 先整版捨棄 `trimByRelease` 來源最舊的版本（至少留一版），再照舊捨棄最舊項目；預算以存檔形式計算。`MAX_UPDATES` 為各來源 `maxItems` 的和（1256；審查前是 1000，會先砍掉其他來源）。
  - `packUpdates`／`unpackUpdates`：值表＋固定欄位的列，摘要以標題開頭時只存後半段；`storedStateFor` 寫入 storage（`schemaVersion` 6，`packedUpdates`、只存額外的 `knownIds`），`panelStateFor` 送面板（不帶 `knownIds`）。`normalizeStoredState` 讀新舊兩種格式，`knownIds` 與 updates 的識別碼合併。
  - 面板 `expandRadarState` 在 `receiveState` 開頭還原；舊格式原樣使用。
- 審查修正（第 7 項）
  - `dist/main.js`：304 分支 `baseline.add(definition.id)`；`MAX_UPDATES` 改為各來源 `maxItems` 的和；移除 `aiGroups`；`onSettingsChange` 先等到沒有同步在跑才套用設定，重新打開的來源排進 `pendingSourceIds`，逐批抓到清空。
  - `ui/panel.js`：改為 `import { unpackUpdates } from '../dist/core.js'`，刪掉自己的一份與 `PACKED_*` 常數；AI 隱藏的註解移到 `visibleRadarState` 上方。
- 0.4.4 起的全範圍審查修正（第 8 項）
  - `dist/main.js`：`refresh()` 把要求（全部強制、指定來源強制、到期）合併進 `queuedRequest`，`drainRefreshes` 逐次執行到清空，同步失敗只記錄、不中斷；第 7 項的 `pendingSourceIds` 併入這個佇列。設定變更排進 `pendingSettings`，由 `drainRefreshes` 在兩次同步之間套用（第 9 項；第 8 項原本等佇列清空）；`drainPromise` 在最後一次檢查佇列的同一步清空。`start()` 先訂閱再讀設定，讀取期間有變更就不套用舊值，讀不到設定時沿用存檔，有變動就存檔，重新打開的 AI 跟著第一次同步立即抓取。新增 `knownIdsAfterFit`：已被版本判斷涵蓋的 Claude Code 舊版本不記，其他來源被捨棄的項目排在前面。
  - `dist/core.js`：粗體標題允許跨行並收成一個空白，識別碼仍用跨行修正前的標題（實際 24 筆 Gemini API 的識別碼不變；第 10 項改為直接用標題）；`inferBoldTitleChangeType` 把 discontinued 歸為停用；`pullRequestEntries` 先依標題切成章節、各自拆條列，拿掉「**Full Changelog**」行；沒有 What's Changed 時收各章節的條列（不含 New Contributors）。否定說法只認 no longer available／supported／accessible 與「is／are／was／were／has been／have been (now) unavailable／turned off」，並排在修正判斷之後（第 9 項）。
  - `ui/panel.css`：總覽的列間距改由各項的下邊距提供（`gap: 0 12px`，電腦版 `row-gap: 0`），隱藏的警示列、Codex 列與 X 今日列都不留空間距（第 9 項；第 8 項原本用 `:has()` 切換格線區域，沒涵蓋警示列）。
- PR #39 第二次審查修正（第 10 項）
  - `dist/core.js` 新增 `PARSER_VERSION`（目前 2）；`dist/main.js` 存檔與狀態帶 `parserVersion`，讀到不同或沒有這個欄位的存檔時，每個來源的 `validators` 與 `nextAttemptAt` 清空，啟動後立即完整讀取一次（第一次讀到的內容照常比對已知識別碼與已知最新版，不補發通知）。之後改了任何來源的解析方式就要加一。
  - `dist/core.js`：識別碼直接用標題，移除 `identityTitle`／`singleLineBoldLead`；實際資料中跨行粗體標題的那 1 則 Gemini API 識別碼會變（0.5.0 尚未發布，沒有使用者存過舊的）。`packUpdates` 移除摘要模式 2，標題或摘要不是字串的項目不打包；`unpackUpdates` 只接受模式 0、1。
  - `dist/main.js`：`performRefresh` 拿掉 `.slice(0, MAX_UPDATES)`（各來源已依 `maxItems` 截斷，總數不會超過）；`normalizeStoredState` 讀存檔時仍截斷。
  - `ui/panel.js`：從 `../dist/core.js` 匯入 `SOURCE_DEFINITIONS`。`groupKey` 依來源的 `kind`（`github-releases` 依版本、`splitBullets` 依日期）分組，只有 `claude-code`、`anthropic-platform` 不加來源前綴（鍵與 0.4.4 相同）；GitHub 連結白名單由有 `repo` 的來源推出，只接受 `/<repo>/releases` 本身或其下路徑。
  - 同步佇列保留：它要合併同步中重複的要求（全部強制、指定來源、到期）並在兩次同步之間套用設定，單一 promise 串接會讓每個要求各跑一次同步，或要另外記錄合併後的要求，結果跟現在的佇列差不多；現有行為都有測試。
- PR #39 第三次審查修正（第 11 項）
  - `dist/core.js`：`compareVersions` 從 `dist/main.js` 移來共用（`main.js` 匯入後照舊匯出）。`sortUpdates` 同一天、同來源時依版號排序，新版在前。`withVersionComparisons` 改由版號決定上一版：同來源收錄到的版本依版號排序，比它小的最近一版就是上一版；不再沿用項目上舊的 `previousVersion`。
  - 其他依版本新舊判斷的地方（通知的已知最新版、預算整版捨棄最舊版、`knownIdsAfterFit`）原本就用 `compareVersions`，不受影響。面板的卡片順序跟隨 worker 排好的順序，一起修正。
- 再次檢查的修正（第 12 項）
  - `dist/core.js`：GitHub releases 多存 `publishedAtTime`（完整發布時間）；`publishedAt` 仍是 UTC 日期、算進識別碼，所以識別碼不變。面板原本就優先用 `publishedAtTime`（X 貼文已在用），日期、相對時間與熱度圖都改以本地時間顯示，排序也依實際發布時間。
  - `dist/main.js`：版本與單則通知的日期改用 `publishedAtTime` 的本地日期。順帶修正 `parserVersion` 一行的縮排。
  - `dist/core.js`：開頭動詞先照原本判斷，判斷不出來才去掉「範圍:」再判斷一次（「Changed forceLoginOrgUUID: …」「Fixed for mods: …」這類開頭本來就是動詞的照舊）；開頭動詞 Released／Launched 判為新增。類型不算進識別碼，不會重發通知。以真實資料比對，16 則類型改變（OpenAI SDK 發布 3 則改為新增、Remote Control 修正 1 則改為修正、「範圍: Changed …」12 則由新增改為改善），各來源識別碼都不變。
  - `ui/panel.js`：`overviewHighlights` 一個來源最多佔一格，同來源的其他卡片仍在「更新動態」。
- 第 13 項的修正
  - `dist/main.js`：`performRefresh` 以「已收到、還沒套用」的設定判斷來源是否在同步途中被關掉：被關掉的來源不再抓取，資料與來源狀態維持同步前的樣子；通知送出前再判斷一次，抓完才關掉的也不通知（含 Codex 重設）。基準不動，設定仍在這次同步結束後才套用，所以第 7 項「同步中套用會被覆寫基準」不會再發生。
  - `dist/core.js`：`withVersionComparisons` 在收錄的版本裡找不到更舊的版本時，沿用之前算出、且確實比它舊的 `previousVersion`；比它新的（舊程式依清單順序算錯的）不沿用。
  - `dist/core.js`：`sortUpdates` 先算排序鍵：同來源、同一天（`publishedAt`）的版本把當天的發布時間由晚到早依序分給由新到舊的版本，再依鍵排序。不在比較函式裡另比版號，夾著其他來源的項目時排序才有遞移性。
- 第 14 項的修正
  - `dist/main.js`：同步期間收到的設定把哪些 AI 關掉，就記進 `offDuringSync`，之後又打開也不移除。這些 AI 在這次同步裡一律不抓、不通知：抓取前、抓取後（含失敗）、每一則通知送出前都檢查，讀到一半的結果捨棄，資料與來源狀態維持同步前的樣子。`fetchSource` 收到取消判斷，X 主頁讀完後不再發出貼文詳情請求。同步結束套用設定時，`offDuringSync` 裡已重新打開的 AI 與原本關掉、現在打開的一樣，移出基準並立即補抓，第一次讀到的內容只當基準；設定看起來沒變也照樣處理。
  - `dist/core.js`：`sortUpdates` 判斷「同一天」改用 `publishedAtTime` 的本地日期（沒有時才用 `publishedAt`），與面板顯示的日期一致；可傳入時區，預設為執行環境的時區。
- 第 15 項的修正
  - `dist/main.js`：任何一次設定變更關掉的 AI（原本開著的）都記進 `turnedOffSinceApply`，不再只限同步中；只在套用設定時清空。記錄同時寫進 storage 的 `radar-turned-off`（依序寫入），啟動時讀回；讀不到設定時以存檔的開關套用一次，已打開的當成重新打開，否則它們會一直被跳過。
  - `dist/core.js`：`sortUpdates` 先替每則算好排序鍵再排序；`localDateKey` 依時區重用 `Intl.DateTimeFormat`。量測約 4 ms；以實際資料打亂順序在三個時區各排 20 次，結果與修改前相同。
- 第 16 項的修正
  - `dist/main.js`：套用設定時，記錄裡的 AI 移到 `appliedNotPersisted`，`radar-state` 寫入成功後才從 `radar-turned-off` 移除；寫入失敗時記錄保留，重啟後仍當成重新打開、只當基準。
  - `dist/main.js`：拿掉第 15 項「讀不到設定時以存檔的開關套用」。讀不到設定時記錄裡的 AI 維持跳過，每次同步前再讀一次設定，讀到了（且讀取期間沒有收到變更）先套用再同步。
  - `dist/main.js`：重新打開的來源在套用時清掉 `nextAttemptAt` 並存檔，補抓被中斷時重啟後立即抓取。
- 第 17 項的修正
  - `ui/panel.js`：`overviewHighlights` 不再濾掉同來源的第二張，改為排序：需留意的卡片在前，同一類裡每個來源的第一張優先，再以其他卡片補滿。
  - `ui/panel.js`：移除 `UNPREFIXED_GROUP_SOURCES`，分組鍵一律帶來源。
  - `dist/core.js` 新增 `isGithubReleasePath`，`dist/main.js` 的 `isSafeSourceUrl` 與面板的 `safeSourceUrl` 共用。
- 第 18 項的修正
  - `dist/main.js`：`applyAiSettings` 把這次才關掉的 AI（`next.disabledAi` 有、原本沒有）也加進 `appliedNotPersisted` 並寫入 `radar-turned-off`，與設定變更事件共用同一份記錄與寫入；`applyAiSettings` 是唯一改變 `disabledAi` 的地方，啟動、重讀、設定變更都經過它。`radar-state` 寫入成功後照舊清掉。
- `plugin.json`：0.5.0（原訂 0.4.5；第 6 項改了存檔格式並需要遷移，依 `UI_DESIGN_SPEC.md` §7 的規則屬於 minor，使用者決定用 0.5.0）。
- `UI_DESIGN_SPEC.md`：新增 2.3.5、2.3.6。

## 驗證

| Gate | 結果 |
|---|---|
| `tests/update-radar-plugin.test.mts` | 146／146 通過，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 18 項新增 1 個：重讀設定與啟動時才得知關掉，`radar-state` 寫不進去仍記下，之後重新打開並重啟不通知、存檔成功後清掉記錄；換回 `0b6f457` 的 `dist/main.js` 時失敗；沒有改既有預期）。以下為第 17 項時的 145／145 通過，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 17 項新增 1 個：worker 擋下 `/releases-other`、放行 releases 頁與其下路徑。擴充 2 個：上一版測試加上 304、重啟、重啟後 304；總覽測試改為只開 Claude 時補滿三格，並加只開 Gemini、只開 OpenAI 與「需留意的第二張排在別來源一般卡片前」。改了 3 個既有預期：分組鍵測試與展開鍵測試改為帶來源的鍵；面板匯入檢查加上 `isGithubReleasePath`。換回 `05f0c34` 的程式（只在 `core.js` 補上新函式讓測試檔載入）時，總覽、分組鍵、worker 連結與面板匯入的測試失敗；上一版測試在 `05f0c34` 通過、在 `dd01f46` 失敗）。以下為第 16 項時的 144／144 通過，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 16 項新增 2 個、改寫 1 個：主存檔寫入失敗時記錄保留，重啟後仍不通知；補抓中斷後重啟立即抓取；第 15 項「讀不到設定時以存檔的開關套用」改為「讀不到設定時記錄裡的 AI 維持跳過、每次同步前再讀設定」，宿主開著與關著兩種情況都測。換回 `b7ffbe5` 的 `dist/` 時這 3 個都失敗；沒有改其他既有預期）。以下為第 15 項時的 142／142 通過，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 15 項新增 4 個：前一筆設定寫入期間關掉又打開 AI 仍當成重新打開；同步未完成就停用外掛，重啟後仍當成重新打開並清掉記錄；重啟時讀不到設定，以存檔的開關套用記錄；排序上千則不會每次比較都建立日期格式化物件。換回 `4ab0c84` 的 `dist/` 時前兩個與排序那個失敗；只拿掉啟動時讀回記錄時，重啟那個失敗；只拿掉讀不到設定時的處理時，該測試失敗；沒有改既有預期）。以下為第 14 項時的 138／138，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 14 項新增 4 個：同一輪同步中關掉又打開 AI，早打開與晚打開都不通知、立即補抓並建立基準；逐則送通知時關掉另一個 AI，後面那則不送；讀取 X 主頁期間關掉 OpenAI，不發貼文詳情請求；同一天依本地日期判斷（台北跨 UTC 午夜、洛杉磯同 UTC 日跨兩天）。換回 `96aaecb` 的 `dist/` 時這 4 個都失敗；沒有改既有預期）。以下為第 13 項時的 134／134，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 13 項新增 2 個：同步途中關掉 AI，在讀取該來源之前與之後關掉都不通知；訊息預算捨棄最舊版後重試其他來源，最舊保留版的上一版不變。擴充同日多版測試：較舊的版本較晚補發、夾著其他來源的項目、輸入正反順序。改了 2 個既有預期：同步途中關掉 AI 的測試原本斷言當輪仍抓 Gemini 一次，改為 0 次（正是這次要修的行為）；同日多版測試原本斷言最舊的一版不沿用舊的上一版，改為沿用確實比它舊的、不沿用比它新的。換回 `dd01f46` 的 `dist/` 時這 4 個測試失敗；只拿掉通知前的判斷時，「讀取之後才關掉」那一條失敗）。以下為第 12 項時的 132／132，`TZ` 設為 Asia/Taipei、America/Los_Angeles、UTC 都通過（第 12 項新增 3 個：範圍前綴與 Released 的類型判斷；GitHub releases 的 `publishedAtTime`、識別碼不受發布時間影響、通知用本地日期、精簡格式保留發布時間；總覽一個來源最多一格。換回 `3a2ee73` 的程式時，第 11、12 項新增的 4 個測試都失敗。改了 3 個既有預期：版本通知測試的內文日期改為以同一發布時刻換算的本地日期，否則在 UTC−4 以西的時區會是前一天；兩個總覽排序測試的假資料原本都用同一來源，改為各用不同來源，排序的斷言不變）。以下為第 11 項時的 129／129（第 11 項新增 1 個：同一天發布三版加前後各一版，輸入正反兩種順序，版本依版號排序、每版的上一版正確，舊的 `previousVersion` 不沿用；換回第 10 項的 `dist/core.js`、`dist/main.js` 時失敗；沒有改既有預期）。以下為第 10 項時的 128／128（第 10 項新增 1 個：存檔沒有 `parserVersion` 時不送 `if-none-match`、立即完整讀取，Claude Code 由 2 版變 3 版、不發通知並寫入 `parserVersion`；換回第 9 項的 `dist/main.js` 時失敗。改了 2 個既有預期：跨行粗體標題的測試原本斷言識別碼與舊算法相同，改為斷言不同（審查第 2 點）；訊息上限測試的假資料原本沒有標題，補上 `title`（精簡格式不再收沒有標題的項目）。另把 `groupKey`、`safeSourceUrl` 的測試改為連同 `SOURCE_DEFINITIONS` 與推出的常數一起載入，面板匯入檢查改為 `{ SOURCE_DEFINITIONS, unpackUpdates }`，並加一則 `/anthropics/claude-code/releases-other` 不放行）。以下為第 9 項時的 127／127（第 9 項新增 2 個：同步中關掉 AI 後排隊的同步不再抓它；外掛關閉期間重新打開、尚未到期的 AI 啟動時立即抓取。另擴充：手寫說明含多章節、New Contributors 與 Full Changelog；What's Changed 後直接接 Full Changelog；can now be turned off、Fixed unavailable errors 不判為移除；總覽間距改檢查下邊距。換回第 8 項的 `dist/main.js` 2 個失敗、`core.js` 2 個失敗、`panel.css` 1 個失敗。佇列交接的空檔沒有測試，依程式結構確認）。以下為第 8 項時的 125／125（新增 9 個：同步中的手動重新整理會接著抓全部來源；同步失敗不擋設定變更；啟動讀不到設定時沿用存檔、沒有存檔全部顯示；啟動讀取期間的變更優先；沒有來源到期時設定仍存檔；`knownIdsAfterFit`；跨行粗體標題完整且識別碼不變；no longer available 判為移除；沒有 What's Changed 的版本保留條列；總覽格線規則另加在既有測試。換回第 7 項的 `dist/main.js` 6 個失敗、換回 `core.js` 3 個失敗、換回 `panel.css` 1 個失敗。同步測試改為等待條件成立）。以下為第 7 項時的 116／116（審查修正新增：重新打開後回 304 仍會通知下一個新版（Claude Code 與 Codex 重設都回到基準）；同步進行中連續重開兩個 AI 都會抓取；Claude Code 10 版各 100 條時其他來源筆數不變；面板改匯入 `dist/core.js` 的 `unpackUpdates` 且不再自訂；狀態不含 `aiGroups`。換回舊的 `dist/main.js` 時，304、同步中重開、Claude Code 擠掉其他來源與 `aiGroups` 四項失敗；換回舊的 `ui/panel.js` 時，面板匯入一項失敗）。以下為第 5、6 項時的 113／113（新增：分頁列不寫死欄數；精簡格式來回轉換一致、壞列略過、`__proto__` 不污染；面板還原與 worker 一致、舊格式原樣使用；存檔為精簡格式且重新載入後 updates 與 knownIds 相同；預算先整版捨棄 Claude Code 舊版本、保留其他來源的舊項目）。以下為第 1～4 項時的 109／109：AI 設定 4 項：`plugin.json` 每組一個預設開啟的布林設定且鍵與 `AI_GROUPS` 一致、`aiSettingsFrom` 的全關與讀不到；設定關掉的 AI 不抓取（含重新整理與單一來源重試）、全部關掉時全部顯示並存入 storage；在設定重新打開時立即抓取且不通知（含 Codex 重設）；啟動時設定優先於 storage 舊值。Gemini 新增 4 項：Gemini API 粗體標題、類型判斷、筆數與摘要上限、排除頁首；Gemini CLI 只收正式版、清理 PR 清單、cherry-pick 與只剩維護項目時的處理；Gemini 版本與同日通知與 Claude 分開；面板卡片鍵與連結白名單。其餘：`####` 日期標題與 What's new 排除且 id 與舊格式相同；每個來源都有 AI 組；面板過濾、Codex 頁籤處理、設定提示與全關說明，且面板沒有自畫開關 |
| `update-radar` 測試 | 36／36 通過 |
| 根目錄單元測試 | 第 18 項後 2165 個、通過 2162、略過 2；第 17 項後 2164 個、通過 2161、略過 2；第 16 項後 2163 個、通過 2160、略過 2；第 15 項後 2161 個、通過 2158、略過 2；第 14 項後 2157 個、通過 2154、略過 2；第 13 項後 2153 個、通過 2150、略過 2；第 12 項後 2151 個、通過 2148、略過 2；第 11 項後 2148 個、通過 2145、略過 2；第 10 項後 2147 個、通過 2144、略過 2；第 9 項後 2146 個、通過 2143、略過 2（第 8 項後 2144 個，第 6 項後 2132 個，第 1～4 項時 2128 個），失敗 1 個為既有的 `quota-parsing.test.mts` Codex `auth.json` 刷新，與本次無關 |
| `vue-tsc --noEmit` | 通過（第 18 項後重跑） |
| `tsc -p tsconfig.tests.json` | 24 個錯誤，與改動前相同（第 18 項後重跑） |
| eslint | 307 個（改動前 306），多出 1 個是 `panel.js` 新程式用到 `document` 的 `no-undef`，與既有錯誤同一原因（`update-radar/` 未宣告 browser globals）；第 5～8 項沒有增加（第 9～18 項後重跑為 307） |
| `git diff --check` | 通過 |
| 實際頁面 | 以實際下載的 `changelog.md` 解析出 48 則，與使用者 storage 中 48 則的 id 比對，只有 12/21 GPT-6.2 Cyber 一則是新的，舊項目不會重發通知 |
| 畫面 | headless Chromium 載入面板與使用者實際的 `radar-state`：423 寬全開、關 Claude、關 OpenAI · Codex（淺色與深色）、278 寬，隱藏行為正確、無溢出；加入實際抓到的 Gemini 資料後，Gemini API 日期卡與 Gemini CLI 版本卡（含上一版）顯示正常；改為插件設定後，來源狀態的設定提示與全關說明列顯示正常 |
| 宿主網路實測 | 以 `electron/plugin-net.ts` 的 `PluginNetworkClient` 搭配 manifest 的主機清單實際請求：舊網址在只允許 `ai.google.dev` 時重現 `host_not_allowed`；新網址 `aistudio.google.com/docs/changelog.md` 回 200（93 KB）解析出 24 筆，Gemini CLI 回 200 解析出 19 筆 |
| Gemini 實際資料 | `changelog.md`（93 KB）解析出 48 天份條目中的前 24 筆，標題為粗體開頭；Gemini CLI 前 10 筆 releases 只有 v0.74.0、v0.74.1 兩個正式版 |
| Claude Code 版本數 | 以實際下載的最近 10 版 releases（899 條）加上使用者 storage 的其他來源模擬：保留 6 版（v2.1.349～v2.1.354，498 條），其他來源筆數不變；存檔 223 KB、面板訊息 211 KB（原格式需 459 KB）。headless Chromium 以這份精簡格式狀態載入面板，更新動態依序顯示 v2.1.354（160 項）、v2.1.353（137 項）、v2.1.352 版本卡與上一版標示 |
| 面板匯入 | 依插件目錄結構（`ui/`、`dist/`）以 http 提供給 headless Chrome，面板從 `../dist/core.js` 匯入後以精簡格式狀態載入，更新動態顯示 v2.1.354、v2.1.353、v2.1.352 版本卡 |
| 總覽間距 | headless Chrome 以 `?off=openai` 載入：舊樣式手機版摘要與重要更新之間、電腦版摘要與來源狀態之間多一道間距（電腦版 36px），改為下邊距後都是 12px；全開時版面與改動前相同。沒有警示的情況未截圖，與 Codex 列同一機制 |
| 0.4.4 升級 | 以實際 Claude Code 最近 10 版 releases（899 條）模擬：用 `80a1df4` 的程式同步並存下 ETag，再以新版啟動，上游收到 `if-none-match` 就回 304。第 9 項的程式啟動後送出 304 請求，仍只有 1 版（v2.1.354，150 條）；第 10 項的程式第一次完整讀取，得到 10 版 899 條，之後的強制同步才送 `if-none-match`；兩者都沒有發通知 |
| 真實資料全面核對（第 12 項） | 以 2026-12-22 實際抓到的各來源資料執行 worker，再以 headless Chrome 載入面板逐張核對：版本順序、上一版、各類條數加總（例如 v2.1.354 為 160 條）、原文連結都與原始 releases 相同；所有更新的原文網址都通過面板白名單與 manifest 主機清單；精簡格式來回 681 則逐欄相同；面板訊息 225 KB。修正後總覽為 Claude Code v2.1.354、Gemini API「Gemini 4 Argon deprecation」、OpenAI「The self-serve fine-tuning API shut down.」，v2.1.354 由「昨天」改為「20 小時前」。所有來源的 0.4.4 → 0.5.0 升級模擬（304）：Claude Code 1 版變 7 版、Gemini 出現、0 則通知；之後新增一版只通知該版、上一版正確。第 16 項後重跑：首次同步 0 則通知、面板訊息 225 KB、升級 0 則通知、新增一版只通知 v2.1.999（上一版 v2.1.355）、精簡格式來回 683 則逐欄相同。第 17 項後重跑結果相同，worker 存下的更新與第 16 項逐筆相同；headless Chrome 以真實狀態載入面板，「重要更新」全開時與修改前相同，只開 Gemini 由 1 則需留意加 1 則一般變為 3 則需留意，只開 OpenAI 由 2 則變為 3 則需留意。第 18 項後 worker 重跑結果相同 |
| 上一版 | 以實際 Claude Code 最近 10 版 releases（899 條）解析：修正前 v2.1.352 的上一版是 v2.1.349、v2.1.349 依條目出現 v2.1.351／v2.1.350／v2.1.348；修正後每版的上一版都是版號前一版，排序為 v2.1.354～v2.1.345 |
| Gemini 識別碼 | 以實際 `changelog.md` 比對修改前後的 `parseSource`：24 筆識別碼完全相同；實際 Gemini CLI releases 解析結果前後完全相同；只有「Upcoming Gemini 4 prompt caching…」的標題由整段第一句變成完整粗體標題（第 10 項後這則的識別碼跟著標題改變，其餘 23 筆不變） |
| 分頁列 | headless Chromium：關掉 OpenAI · Codex 時兩個分頁平分整列，全開時三等分 |
| 訊息大小 | 使用者目前狀態 226 KB（上限預算 230 KB）。加入 Gemini 後模擬 `fitStateToMessageBudget`：捨棄 17 筆最舊的停用公告（OpenAI 13、Claude 4），生效日都已過去；仍在未來生效的項目沒有被捨棄 |

## 已知限制

- 不會依設定精靈自動決定；要自動需要主程式新增插件可讀的 adapter 狀態 API。
- 插件設定頁由宿主繪製，本次只以 manifest 驗證與單元測試確認，未在實際 App 內操作設定表單。
- 設定表單擋不住全部關掉，只能事後以全部顯示加說明處理。
- 狀態訊息仍以 230 KB 為預算：Claude Code 保留幾版取決於其他來源的大小與每版條數，至少留最新一版；還放不下時最舊的項目（例如已生效的停用公告）會先被捨棄。
- 存檔格式改為 `schemaVersion` 6，降版回 0.4.4 以前會讀不懂新存檔而重新抓取（第一次只當基準、不通知）。
- 不讀 Gemini 停用頁（HTML 表格），停用資訊以變更紀錄裡的公告為準。
- 轉址修正前，從本資料夾執行的開發版 Gemini API 一直回 `host_not_allowed`（Gemini CLI 正常）；修正後需在實際 App 內確認讀取成功。
