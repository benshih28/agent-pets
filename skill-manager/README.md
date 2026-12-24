# AI 技能管理 · AI Skill Manager

這是 Agent Pets 的唯讀技能清單插件，需 Agent Pets **1.15.2 或以上**。宿主清單使用 `skills` 權限，手動清單使用 `storage` 權限。兩份清單各自管理。插件不執行技能、連網或修改 AI 的檔案。

## 安裝與使用

1. 在專案根目錄執行 `node skill-manager/pack.mjs`。從 Agent Pets 的「設定 → 插件 → 已安裝」安裝 `skill-manager/release/host-api/skill-manager-0.2.0.agentpet-plugin`，確認新增的技能權限並啟用。這是未簽章的本機測試包。開發者模式也可直接選擇 `skill-manager/plugin`。
2. 「宿主清單」依多工具共用、各 AI 及未標示適用 AI 分組，標題顯示符合搜尋及篩選的數量。可依 AI 篩選，或搜尋名稱、說明、位置及工具使用的別名。每列顯示位置，展開可查看其餘位置。同一技能的連結與目標由宿主合為一列，不同位置的同名副本保留各自一列。AI 標籤表示該工具可以辨識這種位置及格式。實際啟用與載入狀態請以各工具為準。
3. 點「顯示的 AI」勾選要顯示的工具。預設全選，偏好會保存在插件內。宿主清單只依已勾選的適用工具分組。技能剩一個適用工具時，會移到該工具的分組。如果所有適用工具都未勾選，該技能會隱藏。原本未標示適用 AI 的技能仍會顯示。
4. 宿主未提供變更通知。檔案有變動時按「重新整理」。宿主若略過無法讀取或辨識的位置，面板會提示。達掃描上限時也會標示清單可能不完整。

## 手動清單

切到「手動清單」後點「載入技能」，選擇來源，再選取資料夾或單一 `SKILL.md`。清單依選取時的來源分組。可用這個方式查看自訂位置或原文。當次選取的技能可展開「查看 SKILL.md」，按「移出清單」只會移除插件內的記錄。

選取 `skills` 根目錄會以讀取成功的資料夾更新同一來源的同名記錄，包含曾從其他位置個別載入的同名資料夾。更新後仍保留個別載入標記，之後根目錄未讀到時會保留清單記錄。若有檔案無法讀取，也會保留其他未更新的舊項目。舊版未記錄載入方式的項目會保留，直到成功讀取同一項目或手動移除。直接選取單檔時，會依檔頭的 `name` 更新同來源的單檔記錄。

| 來源 | 常見位置 |
| --- | --- |
| Codex | `~/.codex/skills` |
| Claude Code | `~/.claude/skills` |
| Gemini CLI | `~/.gemini/skills` |
| OpenCode | `~/.config/opencode/skills` |
| 共用 | `~/.agents/skills` |

## 資料與限制

- 系統選取器可能略過符號連結。若找不到連結的技能，請直接選取原始資料夾或 `SKILL.md`。插件只讀取所選目錄本身或下一層非隱藏資料夾內的 `SKILL.md`。掃描 `skills` 根目錄時會提示略過的巢狀技能與根層一般 Markdown。使用 UTF-8，每份最多 256 KiB，每個來源上限 512 項。前 16 KiB 內須含有完整檔頭才能解析名稱與說明。若未讀到名稱，可使用資料夾名稱。
- 宿主清單只在面板開啟期間保留。手動清單在插件儲存中只保存名稱、說明、資料夾名稱和載入方式。面板關閉後不保留原文或檔案控制代碼。檔案有變動或要重讀原文時，請再次選取。
- 新版因 `skills` 權限使用隔離儲存，舊手動版的清單不會自動帶入。要重建手動清單，請重新選取。舊宿主仍可使用先前保留的手動版包；含 `skills` 的新包會被舊宿主拒絕。若上架插件目錄，此版本須設定 `minAppVersion` 為 `1.15.2`。
- `skills.list()` 只提供名稱、說明和位置標籤，面板無法透過它開啟系統資料夾、讀取技能原文、匯出 ZIP 或安裝技能。
- 在 macOS 的隔離 Electron 自動化測試中，連續選取整個資料夾時，第二次選取會收到取消事件。尚未確認原生對話框是否也有這個行為。如果清單沒有更新，可用「選取 SKILL.md」逐一載入，原有清單會保留。

## English

Requires Agent Pets **1.15.2 or later**. Run `node skill-manager/pack.mjs` and install the unsigned `skill-manager-0.2.0.agentpet-plugin` from `skill-manager/release/host-api/`, or select `skill-manager/plugin` in developer mode. Approve the read-only skills permission and enable the plugin.

The **Host inventory** groups skills by tool support, with a shared section for skills recognized by multiple AI tools. Search names, descriptions, locations and aliases or filter by AI tool. Rows show the location and can be expanded for more. Use **Refresh** to rescan. The panel shows unread locations and incomplete scans. The inventory remains in memory.

Open **Visible AI tools** to choose which tools to show. All are selected by default. The host inventory groups skills by the selected compatible tools. A skill moves into a tool's group when that is the only compatible tool still selected. A skill is hidden when all its compatible tools are deselected. Skills originally listed without an AI label stay visible. Preferences are saved locally.

The separate **Manual catalog** supports selected skill folders and individual `SKILL.md` files. Select the files again to view their Markdown after reopening the panel. Removing a record leaves the original file intact. The host isolates storage for versions that request skill access, so older manual records will not carry over. Re-select folders or files to recreate them. The earlier package in `skill-manager/release/` can still be used with older hosts.

In isolated macOS Electron automation, the second consecutive folder selection returned a cancellation. Native dialogs were not tested. If the list stays unchanged, use **Choose SKILL.md** to load individual files.

## 打包與簽章

開發測試可不帶參數執行，產出未簽章套件。發布準備時用作者自行保存的 Ed25519 PEM 私鑰簽章。請將私鑰留在 `plugin/` 與版本庫之外。

```sh
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON skill-manager/pack.mjs
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON skill-manager/pack.mjs --key /path/to/author-ed25519-private.pem
```

- 簽章成品預設寫入 `skill-manager/release/host-api/signed/`。可用 `--out /path/to/output` 指定其他成品目錄。前一次的未簽章包仍留在 `skill-manager/release/host-api/`。
- 打包器遞迴收集 `plugin/` 的一般檔案，略過以點開頭的項目，拒絕符號連結和預先放進去的根目錄 `signature.json`。封裝順序與 ZIP 時間固定，相同內容和金鑰可重建相同成品。
- 成品落盤前會經 Agent Pets 的安裝計畫驗證。打包器再核對壓縮包內的位元組，並輸出 SHA-256、大小、最低宿主版本和簽章指紋。這個步驟只產生本機檔案。 [宿主簽章規格](../docs/plugins/signing.zh-TW.md)

For release builds, pass `--key` with the author's Ed25519 PEM private key. Signed packages default to `skill-manager/release/host-api/signed/`. The packer collects plugin assets automatically, writes a fixed ZIP timestamp, checks the final archive with the host's install planner, and prints its SHA-256, size and key fingerprint.

## 本機驗證

```sh
node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON skill-manager/*.test.mjs
pnpm exec eslint skill-manager
pnpm exec vite build
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON skill-manager/panel.e2e.mjs
```

面板測試使用螢幕外的隔離 Electron、暫存家目錄、合成技能與一次性簽章金鑰。它驗證簽章套件安裝、宿主／手動清單切換、AI 顯示偏好與重開後的還原，以及既有成功和錯誤提示在切換語言後立即更新。

The panel test uses an isolated offscreen Electron instance, synthetic skills and a disposable signing key. It checks signed installation, catalog switching, visibility preferences across reopen, and notice translation.
