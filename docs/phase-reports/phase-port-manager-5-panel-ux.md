# Phase 5：面板依設計規範重做、分組收合、長清單精簡

> 分支：`feature/local-port-manager`（基準 `8665ac2`，App 1.14.9）
> 插件：`local-port-manager` 0.3.2 → 0.4.0（使用者確認後升級）

## 問題

| 回報 | 原因 |
|---|---|
| 面板沒有依照 UI 設計規範 | 篩選用原生 checkbox、分組用原生 `<select>`（設計規範要求自訂外觀）；「釘選或忽略」用 `<details>` 在列內展開六個按鈕；沒有圖示，按鈕全靠文字。 |
| 沒有收合功能 | 分組只有標題，不能收合。 |
| port 多時要一直往下捲 | 每列是一張卡片，含整句區網警告與動作按鈕，一列約 150 px；搜尋與篩選跟著捲走。 |
| Windows 跳確認視窗會關掉寵物面板 | 宿主問題，不在插件：插件的確認框（結束程式、網路主機授權）沒有設 `dialogOpen`，Windows 訊息框搶走焦點後 blur 把面板收起，插件面板頁也跟著關閉。修正在另一個從 `main` 開出的分支 `fix/plugin-dialog-keeps-panel`（見下方）。 |

## 插件改動

- **精簡列**：一列一行半（約 52 px）：連接埠、程式、pid、綁定標籤（區網可連線為琥珀色標籤＋警告圖示，不只靠顏色）、啟動時間，右側「開啟」「結束」與展開按鈕。完整區網說明、系統服務說明與釘選／忽略收在展開區，釘選／忽略各一排三個短標籤按鈕，`aria-label` 保留完整說法。
- **固定頂部**：標題、更新時間、「篩選」「重新整理」與搜尋框 sticky；視窗高度 ≤ 360 px 時取消 sticky，避免蓋住清單。
- **篩選收合**：篩選與分組收在「篩選」按鈕（`aria-expanded`），有啟用的篩選時按鈕顯示「篩選（N）」與強調外框。篩選改成 `aria-pressed` 的膠囊按鈕（按下時出現勾號），分組改成 `role="radiogroup"` 的分段控制（方向鍵切換、roving tabindex）。
- **預設依程式分組**：新使用者（沒有存過偏好）預設「依程式」；已存過偏好的使用者維持原本的選擇。依程式分組時，系統服務、容器／WSL 轉送與其他使用者的程式集中到最後的「系統與其他使用者」（`system`），預設收合。依狀態分組不變：區網群組仍完整呈現暴露範圍，含系統服務。
- **分組收合**：每個有標題的分組標題是 `aria-expanded` 按鈕，顯示數量；收合狀態存進 prefs 的 `view.collapsed`。
- **每組前 20 列**：其餘以「顯示其餘 N 個」展開，再按「收起」。展開狀態只在這次開啟期間保留。
- **圖示**：16×16、stroke 1.4 的內嵌 SVG（以 `createElementNS` 建立，不用 `innerHTML`），不用文字符號。
- **token**：顏色只用 `--ap-*`，間距、字級、圓角、`--hit-min`、`--transition-fast`、`--z-sticky` 用共用 token；沒有 `backdrop-filter`；`prefers-reduced-motion` 停止轉動與轉場；`forced-colors` 有邊框與選取色。

### prefs 格式

`view.collapsed`：分組 id 陣列，最多 16 個、每個最多 72 字元，不含控制字元；超過時丟掉最早收合的，太長的 id 只在這次開啟期間收合。預設收合的分組（`DEFAULT_COLLAPSED`，目前只有 `system`）在清單裡代表「使用者展開了」。`schemaVersion` 仍是 1：0.3.2 讀取時忽略不認得的 `view` 欄位，寫回時會丟掉 `collapsed`（只影響收合狀態）。最大 prefs 加上最大 `collapsed` 仍在 64 KB 內（測試鎖住）。

## 宿主改動（`fix/plugin-dialog-keeps-panel`，已 merge 進本分支）

- `electron/main/host-message-box.ts`：`createHostMessageBox` 在訊息框開啟期間設 `dialogOpen = true`，最後一個訊息框關閉（含 reject）才清除。`plugin-runtime.ts` 的結束程式確認與網路主機授權都改用它。
- `tests/host-message-box.test.mts`：開啟期間 `shouldHidePanelOnBlur` 為 false、兩個重疊的訊息框、失敗也會清除。
- 驗證：`pnpm lint`、`vue-tsc` 通過；`pnpm test:unit` 只有已知的 `quota-parsing` Codex 測試失敗。Windows 實機尚未驗證。

## 驗證（插件）

| 檢查 | 結果 |
|---|---|
| `tests/port-manager-plugin.test.mts` | 65／65 通過（新增：預設依程式分組、系統群組在最後且預設收合、展開後可再收合；`collapsed` 的清理與上限、收合切換與上限、超長 id 不存；位元組上限含最大 `collapsed`） |
| `pnpm lint` | 通過 |
| `pnpm test:unit` | 2072 項：2069 通過、1 失敗（已知的 `quota-parsing` Codex 測試，與本 phase 無關） |
| `vue-tsc --noEmit`、`vite build`、`git diff --check` | 通過 |
| 真實 Electron 驗收（macOS，離螢幕） | 59／59 通過；新增：預設依程式分組且系統群組在最後並收合、分組收合、收合狀態重開後保留、篩選面板預設關閉並可展開。驗收腳本在找列之前先展開所有「顯示其餘」。 |
| 截圖 | 深色、淺色、360 px、強制色彩；360 px 沒有水平溢出 |

## 剩餘風險

- Windows 與 Linux 只靠宿主服務層測試；插件面板與宿主修正都沒有在 Windows 實機確認。
- 降回 0.3.2 後收合狀態會在下一次寫入時遺失（篩選、釘選、忽略不受影響）。

## 建議版號

已升為插件 **0.4.0**（minor）：prefs 新增持久欄位、面板互動大改。宿主修正走 App 的 patch。
