# 提案：為 Agent Pets 插件新增唯讀 AI 技能清單 API

> 本文保留上游 [Issue #69](https://github.com/Ponpon55837/agent-pets/issues/69) 的原始提案草稿。宿主從 Agent Pets 1.15.2 起提供唯讀技能清單，實際權限、符號連結處理與 API 契約以[宿主文件](../docs/plugins/host-data.zh-TW.md)為準。

希望 Skill Manager 能在面板顯示 Codex、Claude Code、Gemini CLI 與 OpenCode 的個人技能。使用者目前必須手動選取技能目錄，檔案變更後也要再選一次。建議新增 `window.agentPetsPlugin.skills.list()`，讓宿主掃描使用者已授權的預設目錄，插件就能在開啟或刷新時重建清單。這則 Issue 的範圍是唯讀清單。 [現有面板 API](https://github.com/Ponpon55837/agent-pets/blob/a822145dee593d0a3de7e93e8ce1867daba36f27/docs/plugins/panel-view.zh-TW.md#面板-api)

## 來源範圍與 Codex 實測

首版自動掃描以下預設的個人目錄，由使用者逐一授權。目錄與 AI 可為多對多，清單以實際目錄為來源。建議在宿主集中維護對應表、各來源的檔案格式及核對日期，方便工具改版後一起更新。下表核對於 **2026-12-23**。

| 預設目錄 | 預設設定下可能讀取的 AI | 依據 |
| --- | --- | --- |
| `~/.agents/skills` | Codex、Gemini CLI、OpenCode | 官方文件。Codex CLI 0.155.1 另實測分組子目錄 |
| `~/.codex/skills` | Codex | macOS 上的 Codex CLI 0.155.1 本機實測 |
| `~/.claude/skills` | Claude Code、OpenCode | 官方文件 |
| `~/.gemini/skills` | Gemini CLI | 官方文件 |
| `~/.config/opencode/skills` | OpenCode | 官方文件 |

[Codex 技能](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills) · [Claude Code 技能](https://code.claude.com/docs/en/skills) · [Gemini CLI 技能](https://geminicli.com/docs/cli/skills/) · [OpenCode 技能](https://opencode.ai/docs/skills/#discovery)

Codex 官方文件把 `~/.agents/skills` 列為個人位置。用 macOS 上的 **Codex CLI 0.155.1**、暫存家目錄、空白工作目錄及 App Server 的 `skills/list` 實測，未設定 `CODEX_HOME` 時，`~/.agents/skills` 與 `~/.codex/skills` 都能列出分組技能。在這兩個來源中，`parent/SKILL.md` 與 `parent/child/SKILL.md` 都列為已啟用的個人技能。以來源根目錄為第 0 層，兩處都找到第 6 層的技能，第 7 層的測試技能則未列出。將 `CODEX_HOME` 指到另一個暫存目錄時，Codex 改讀該設定目錄下的 `skills`，並繼續讀取 `~/.agents/skills`。Claude Code、Gemini CLI 在個人來源中的分組載入行為仍未確認。 [Codex App Server 的技能清單](https://learn.chatgpt.com/docs/app-server#skills)

現有 `agent-config-dirs.ts` 只解析三種 AI 設定目錄，Gemini CLI 與共用來源要另外建模。宿主可辨識到 AI 使用自訂設定目錄時，依確認的規則調整預設目錄的 AI 標示。例如 `CLAUDE_CONFIG_DIR` 指向其他設定處後，`~/.claude/skills` 可能只適用於 OpenCode。自訂目錄透過手動選檔使用。首版只掃描宿主所在系統，Windows 版不掃描 WSL 的 Linux 家目錄。 [現有目錄解析](https://github.com/Ponpon55837/agent-pets/blob/a822145dee593d0a3de7e93e8ce1867daba36f27/electron/agent-config-dirs.ts) · [Claude Code 環境變數](https://code.claude.com/docs/en/env-vars)

## 為什麼採用技能專用 API

通用的持續唯讀資料夾授權能服務更多插件。對技能清單來說，宿主只需開放固定來源與少量顯示欄位。專用 API 可以把絕對路徑、技能原文和附檔留在主程序，面板用來源內的顯示位置即可搜尋和區分同名技能。這也讓安裝時的權限描述、可掃描範圍和撤銷效果更明確。

```mermaid
flowchart LR
    Panel["插件面板<br/>清單、搜尋、來源篩選"] --> API["skills.list()"]
    API --> Host["Agent Pets 主程序<br/>驗證功能權限與來源授權"]
    Host --> Roots["已授權的預設技能目錄"]
    Host --> Result["清理後的技能資料與來源狀態"]
    Result --> Panel
```

## 首版 API 草案

### Manifest 與同意畫面

```json
{
  "permissions": {
    "skills": { "list": true }
  }
}
```

這是 manifest 的權限片段。首版 `skills` 只接受 `list: true`，其他鍵或型別以 `invalid_permissions` 拒絕。比照 `localPorts`，同一 manifest 不得並用 `network` 或 `links`。新增 `skills:list` 權限單位、安裝與更新差異、對應 JSON schema 和雙語文案。

| 畫面 | 繁體中文草案 | English draft |
| --- | --- | --- |
| 安裝或更新的高風險權限 | 列出你允許的本機 AI 技能名稱、說明與相對位置 | List names, descriptions, and relative locations of local AI skills in sources you allow |
| 宿主設定內的來源授權 | 允許此插件列出「{來源}」中的技能 | Allow this plugin to list skills in “{source}” |
| 撤銷按鈕 | 撤銷此來源的授權 | Revoke access to this source |

安裝同意只授予列出功能。目錄另在宿主設定中逐一授權，按插件及來源記錄，並綁定實際根目錄。授權前可顯示預定標籤和狀態，宿主不探查該目錄。撤銷時清除該來源的快取，由宿主關閉該插件的面板，掃描中的請求亦不再交付。重新開啟後，該來源會顯示未授權。根路徑變更需重新確認。插件已取得的顯示資料無法回收，建議自動清單只放在面板記憶體。面板與插件儲存依權限隔離，涵蓋升級、降級與同時使用 `localPorts` 的情況。 [現行同意流程](https://github.com/Ponpon55837/agent-pets/blob/a822145dee593d0a3de7e93e8ce1867daba36f27/docs/plugins/permissions.zh-TW.md) · [本機連接埠權限設計](https://github.com/Ponpon55837/agent-pets/blob/a822145dee593d0a3de7e93e8ce1867daba36f27/docs/security/plugin-local-ports-threat-model.md)

### TypeScript 回應型別

```ts
type SkillAgent = 'codex' | 'claude-code' | 'gemini-cli' | 'opencode'

type SkillSourceKey =
  | 'shared-agents'
  | 'codex-legacy'
  | 'claude-personal'
  | 'gemini-personal'
  | 'opencode-personal'

interface SkillEntry {
  name: string
  description: string | null
  relativePath: string
  possibleAgents: SkillAgent[]
  metadataStatus: 'ok' | 'incomplete' | 'invalid'
}

interface SkillSourceBase {
  key: SkillSourceKey
  label: string
  possibleAgents: SkillAgent[]
}

type SkillSource = SkillSourceBase & (
  | {
      status: 'ready'
      skills: SkillEntry[]
      truncated: boolean
      skipped: number      // 已掃描後略過的項目總數
      skippedLinks: number // skipped 中的符號連結與 junction
    }
  | { status: 'not_granted' | 'missing' | 'unsupported_link' }
  | { status: 'unavailable'; reason: 'access_denied' | 'timeout' | 'io_error' }
)

interface SkillSnapshot {
  capturedAt: number // Unix epoch 毫秒，沿用 ports.list() 格式
  sources: SkillSource[]
}

interface SkillPanelApi {
  skills: {
    list(): Promise<SkillSnapshot>
  }
}
```

`skills.list()` 不收參數，只提供給啟用中的插件面板。每次成功都回傳五個預設來源的狀態。已有功能權限但完全未授權目錄時，五個來源皆為 `not_granted`。來源層的 `possibleAgents` 反映該目錄目前可能對應的 AI，技能層取此清單與該技能的格式和探索規則相容的 AI 的交集。兩者都不表示已載入。面板用來源的 `key` 與技能的 `relativePath` 識別清單項目。宿主在所有平台（包含 Windows）都以 `/` 分隔 `relativePath`，例如 `teams/release`。單檔例如 `review.md`。兩個欄位均供清單呈現與搜尋，其用途不包含操作檔案。檔案操作所需的識別方式留到後續提案。

| 來源狀態 | 面板提示 |
| --- | --- |
| `not_granted` | 前往 Agent Pets 的來源授權設定，或使用手動選檔 |
| `missing` | 已授權，但目錄不存在。確認位置後再刷新 |
| `unsupported_link` | 根目錄是符號連結或 junction。首版改用手動選檔 |
| `unavailable` | 依原因提示沒有讀取權限、逾時或暫時無法讀取。其他來源仍可列出 |
| `ready` | 顯示技能、略過總數及其中的連結數量。目錄存在但沒有技能時，回傳空陣列 |

整次呼叫失敗時，沿用面板的 `error.code`。個別來源的存取問題走上表的狀態。

| 錯誤碼 | 條件 |
| --- | --- |
| `not_permitted` | 插件缺少已同意的 `skills:list` 權限 |
| `invalid_request` | 呼叫帶參數或通道不受支援。Worker 不暴露 `skills` |
| `disabled` | 插件已停用，或面板已關閉 |
| `rate_limited` | 超出插件的清單呼叫頻率 |
| `timeout` | 整次呼叫逾時，無法回傳快照 |
| `host_unavailable` | 宿主技能服務無法使用 |

## 掃描與不可信內容

- **檔案範圍。** 檢查來源根目錄與實際檔案邊界。略過符號連結、Windows junction、隱藏項目、`node_modules`、Claude Code 的 `synced` 與專案、內建及遠端技能。掃描深度以來源根目錄為第 0 層，Codex 和 OpenCode 的分組技能都掃至第 6 層，符合 Codex 0.155.1 的 macOS 實測及 OpenCode 文件。OpenCode 相容來源也支援根目錄 `*.md`。 [OpenCode 探索規則](https://opencode.ai/docs/skills/#discovery)
  - **Codex 來源：** `~/.agents/skills` 與 `~/.codex/skills` 遇到含 `SKILL.md` 的資料夾時，列出該技能後仍繼續搜尋其子目錄。沿這條規則找到的子技能只標示 Codex，並且依然受來源當下的 AI 清單限制。
  - **其他來源與 AI：** 遇到含 `SKILL.md` 的資料夾即停止向下搜尋。共用目錄中的 OpenCode 標示也套用此停止規則。Claude Code 與 Gemini CLI 尚未確認分組技能載入前，巢狀項目不加上這兩個 AI 的標示。
- **YAML 解析。** 提案在宿主新增 `yaml` 為直接執行期相依。`SKILL.md` 與 OpenCode 根目錄的單檔 `*.md` 採用相同規則，只解析檔案開頭有上限的 YAML 檔頭（建議 16 KiB），以 YAML 1.2 的文件節點讀取頂層 `name` 和 `description` 字串，支援未加引號、引號及多行區塊等常見格式。拒絕重複鍵、自訂標籤與別名，不展開合併鍵，也不把整份檔頭轉成 JavaScript 物件。解析失敗或檔頭超過上限時走無效檔頭的備用顯示。 [yaml 解析文件](https://eemeli.org/yaml/#parsing-documents)
- **名稱、說明與位置。** 移除名稱、備用名稱及說明中的控制字元與雙向文字控制碼，去除首尾空白後再判定缺值。名稱及備用名稱截斷至 128 個 Unicode 碼點，說明截斷至 1,024 個。相對位置也用於識別清單項目，保留合法位置的完整值。含控制字元、雙向文字控制碼或超過 512 個碼點的位置，略過該項並計入 `skipped`，避免改寫後與另一項合併。面板用 `textContent` 或等同的純文字方式顯示，不接收技能內文或附檔。
- **缺欄位或無效檔頭。** 檔案可讀但欄位缺漏、空白或型別不符時仍列出，標為 `incomplete`。缺名時用清理後的資料夾名或單檔檔名，缺說明回傳 `null`。YAML 無法解析時標為 `invalid`，使用相同的備用名稱及空說明。若沒有可用的安全顯示名稱、檔案不可讀或超過單檔上限，則略過。`skipped` 統計已檢查並略過的項目，`skippedLinks` 是其中因符號連結或 junction 而略過的數量，未掃到的項目不計。
- **效能。** 採非同步掃描並合併並行刷新。建議先以單來源一秒、整次三秒的逾時、五秒快取和每個插件每分鐘 12 次為初始值。回傳前重查授權。建議與手動版對齊，單檔上限 256 KiB，每來源最多列出 512 筆。另設每來源最多走訪 4,096 個目錄項與整份面板回應 2 MiB 的預算。六層深度界定正常掃描範圍，抵達此邊界不觸發截斷提示。只有走訪、筆數或回應大小上限導致掃描範圍內的結果無法完整回傳時，才將受限的 `ready` 來源標為 `truncated: true`，並保留五個來源的狀態。

## 相容性與首版驗收

舊宿主可繼續使用手動版。插件目錄可透過 `minAppVersion` 篩選新版本。本機包的 manifest 目前沒有此欄位，下載說明應標明最低版本，舊宿主會拒絕未知權限。升級後，舊手動版清單不會自動移入新版的隔離儲存空間。使用者可重新手動選取，或授權預設來源後刷新。 [插件目錄檢查](https://github.com/Ponpon55837/agent-pets/blob/a822145dee593d0a3de7e93e8ce1867daba36f27/electron/plugin-catalog.ts) · [manifest 檢查](https://github.com/Ponpon55837/agent-pets/blob/a822145dee593d0a3de7e93e8ce1867daba36f27/electron/plugin-manifest.ts)

- **最低實測平台為 macOS、原生 Windows 與 Linux。** 用實際 Electron 面板以合成技能測試安裝同意、來源授權、刷新、撤銷、空目錄與錯誤提示。涵蓋 Windows junction、macOS 和 Linux 的符號連結及分開計數、兩個 Codex 來源的父子技能與第 6／7 層邊界，以及 OpenCode 單檔與分組技能。用共用來源驗證父技能可標示多個 AI，父技能目錄中的子技能只標示 Codex。
- **契約及安全測試。** 核對 manifest、權限單位、毫秒時間戳、含 Windows 在內的 `/` 路徑分隔、升級時的重新同意及舊版安裝錯誤。驗證未授權時不掃描來源、撤銷後不回傳快取、掃描上限及逾時、欄位截斷、文字的純文字顯示，以及有效多行、損壞或含不支援語法的檔頭。確認過深的附檔目錄不會觸發清單截斷，走訪、筆數或回應大小上限造成結果缺漏時則會提示。
- **交付。** 附威脅模型、中英文文件與 API 型別，並同步更新插件庫驗證器。

## 實作分工與後續方向

希望宿主維護者先審查唯讀契約，並確認是否願意承接宿主實作。提案方可提供 Skill Manager 的操作流程與測試案例。若維護者希望收外部 PR，可在介面定案後再協調。也請評估首版略過連結的取捨。macOS 上實測 Codex CLI 0.155.1 會列出 `~/.agents/skills` 中以符號連結指向其他目錄的合成技能。若宿主照提案略過連結，這類 Codex 技能就不會出現在插件清單。 [Codex 技能探索](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

開啟資料夾、匯出和匯入可另開 Issue。OpenCode 單檔匯出格式、單一 `SKILL.md` 的安裝資料夾命名與同名判定，都留在後續討論。匯入會寫入 AI 日後可讀取的指令與附檔，需另外審查寫入權限與確認流程。啟用、停用、更新及移除也各自留待後續評估。
