# Phase 4：打包簽章、README 與正式驗收腳本

> 分支：`feature/port-manager`（基準 `c1a015e`，App 1.14.8）
> 插件：`local-port-manager` 0.3.1（使用者確認 phase 4 後由 0.3.0 升級）

## 範圍

| 項目 | 內容 |
|---|---|
| 簽章金鑰 | 新的 ed25519 金鑰，存在 `~/.config/agent-pets/plugin-signing/local-port-manager-ed25519-private.pem`（權限 600），指紋 `680e522028fe07b2` |
| 打包腳本 | `port-manager/scripts/pack-plugin.mts`：產生簽章、用宿主的驗章與安裝檢查確認成品、輸出到 `port-manager/release/`，並印出插件商店 `index.json` 的版本項目 |
| README | `port-manager/README.md`，繁體中文在前、英文在後：功能、權限、設定、已知限制、開發與發布步驟 |
| 正式驗收腳本 | `port-manager/scripts/e2e.mjs`，由 phase 1–3 的暫存副本整理而來，只驗插件自己的行為；可加 `--screenshots <目錄>` 存截圖 |
| 自動更新驗收 | 補上前幾個 phase 缺的兩項：面板約每 10 秒自動更新；40 秒沒手動重新整理時「在瀏覽器開啟」仍有效 |
| 面板 | 「最後更新」改用 `<time datetime>`，畫面文字不變 |
| lint | `eslint.config.mjs` 為 `port-manager/` 三個資料夾設定 globals（腳本 node、面板 browser、Worker worker） |

不在本 phase：發布到插件商店（README 只寫步驟）、宿主與上游腳本的修改。

## 設計決定

- **打包結果可重現**：檔案依路徑排序、zip 時間固定、跳過點開頭的檔案。測試在 UTC、台北、洛杉磯三個時區分別打包，SHA-256 相同。
- **打包前先拒絕**：找不到私鑰、資料夾內有符號連結、已經有 `signature.json`、或 id 不是 `local-port-manager`，都直接失敗，不產生檔案。
- **成品用宿主的程式驗證**：簽章用 `createPluginSignaturePayload` 與 `verifyPluginSignature` 驗證，再用 `PluginRegistry.planInstall` 確認可以安裝，所以格式跟著宿主走，不會各寫一份。
- **驗收腳本只測插件**：宿主的網路隔離與紅隊探測留在上游的 `scripts/e2e-port-manager.mjs`，本腳本不重複，也不修改它。
- **自動更新用 `<time datetime>` 量**：每 200 毫秒讀一次值，相鄰兩次不同值的間隔就是面板的更新間隔，與顯示語言無關。
- **重啟後仍保留的資料用單元測試驗**：啟動器每次都用新的 userData，所以改用兩個 `PluginBroker` 共用同一個資料目錄，確認釘選與忽略寫在 `data-local-ports/`，重啟後讀得回來。

## 驗證

| 檢查 | 結果 |
|---|---|
| `tests/port-manager-plugin.test.mts` | 59／59 通過（新增 5 項：打包成品的簽章與檔案清單、三個時區的 SHA-256 相同、各種拒絕情況、重啟後資料仍在、README 與 manifest 一致） |
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm exec vite build` | 通過 |
| `eslint port-manager eslint.config.mjs` | 通過（加入 globals 之前，phase 1 起就有 86 個 `no-undef`） |
| `git diff --check` | 通過 |
| `node port-manager/scripts/e2e.mjs --screenshots …` | **55／55 通過**（macOS，螢幕外的隔離實例） |

### 驗收腳本的檢查項目

- 基本（27 項）：安裝計畫、面板列出本腳本的 server、非真實點擊被拒、真實點擊開出正確網址、新服務通知、`denied` 時的白話錯誤、結束程式與強制結束的確認流程，以及新增的兩項：
  - 面板自動更新的間隔：`[10062, 10058, 10045]` 毫秒，在 10 ± 2 秒內。
  - 距最後一次手動操作超過 40 秒後按「在瀏覽器開啟」：開出 `http://127.0.0.1:65155/`。
- 釘選、忽略、搜尋、儲存、Worker 套用忽略規則、360 px 不溢出、0.1.0 → 0.2.0 更新計畫（phase 2）。
- 設定、語言、釘選停止通知、徽章、tray 暫停與恢復、0.2.0 → 0.3.0 更新計畫（phase 3）。

phase 3 報告的 72 項包含宿主的網路隔離與紅隊探測，那些已留給上游腳本，所以本腳本是 55 項。

## 安全審查

- **私鑰**：只在 `~/.config/agent-pets/plugin-signing/`，權限 600；repo 內沒有任何私鑰（`grep "PRIVATE KEY"` 只找到宿主的遮蔽規則字串）。打包腳本只讀私鑰、不複製，成品只含 `signature.json` 的公開簽章。
- **成品內容**：只有 `plugin.json`、`signature.json`、`dist/core.js`、`dist/main.js`、`ui/index.html`、`ui/panel.css`、`ui/panel.js`；測試逐一比對清單，README、腳本與點檔都不會被打包。拒絕符號連結，避免把資料夾外的檔案帶進去。
- **輸出位置**：`port-manager/release/` 已被根目錄的 `release` 規則忽略，不會被誤 commit。
- **驗收腳本**：只結束自己啟動的子程序、自己啟動的 App 與啟動器；刪除暫存資料夾前確認名稱是 `agent-pets-e2e-` 開頭且位於系統暫存目錄；瀏覽器與確認視窗都由啟動器攔截。
- **權限沒有變**：仍是 `localPorts`、`schedule`、`storage`。面板的修改只是把文字放進 `<time>` 元素，仍用 `textContent`。
- **依賴**：沒有新增。

## 殘餘風險與缺口

- **尚未發布**：依決定只寫步驟；發到插件商店需要到 `agent-pets-plugins` 發 PR，是對外的動作。
- **金鑰只有一份**：遺失私鑰就要換金鑰，已安裝的使用者必須重新確認信任。建議另外備份到密碼管理器。
- **macOS 以外沒有實機驗證**（同前）。
- **tray 點擊是程式呼叫**（同 phase 3）。

## 版本建議

面板改了一個檔案（`<time>` 元素），已發布的版本號不能重複使用，所以插件升到 **0.3.1**（修補）。沒有權限、設定或儲存格式的變更。App 版本維持 1.14.8。

升版後的打包成品：

| 項目 | 值 |
|---|---|
| 檔案 | `port-manager/release/local-port-manager-0.3.1.agentpet-plugin`（不進 git） |
| SHA-256 | `67fbe40a05d821cf68761d2d190cc01ed56483f0a88cce5a988f6e9d5d2466fd` |
| 大小 | 23005 bytes |
| 金鑰指紋 | `680e522028fe07b2` |
