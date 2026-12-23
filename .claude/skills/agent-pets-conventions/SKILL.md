---
name: agent-pets-conventions
description: Code conventions for agent-pets that lint does not fully explain - import layers (shared/electron/src) and spelling, comments, locale JSON files, registries vs switch/if, script setup grouping, shared code extraction, shallowRef and scoped CSS. Use when writing or refactoring src/**/*.vue, src/**/*.ts or electron/**/*.ts in this repo.
---

# Agent Pets 程式碼慣例

只寫從程式碼看不出來、或 lint 報錯時需要知道原因的事。架構邊界、驗證與發版在 `.agents/skills/pet-skill/SKILL.md`。只用 pnpm。

章節編號被 `eslint.config.mjs` 與 `docs/dev/` 引用，調整時一起改。

## 1. Import 路徑

- 三層：`shared/`（主程序與畫面共用）、`electron/`（主程序）、`src/`（畫面）。`electron` 與 `src` 只能 import `shared` 和自己；`shared` 不 import 套件、Node、Electron 或 DOM（`tsconfig.shared.json` 只給 ES2022 的全域）。兩邊都要用的東西放 `shared/`，不要讓一邊去拿另一邊的檔案。
- 每個（來源檔, 目標檔）只有一種寫法：引用 `shared` 用 `#shared/…`，`src` 內互相引用用 `#src/…`（含 `<style scoped src="…">`），`electron` 內、`shared` 內與測試用相對路徑；一律寫副檔名。別名定義在 `package.json` 的 `imports`，Node、Vite 與型別檢查都直接認得。
- `scripts/check-imports.mjs`（在 `pnpm lint` 裡）檢查分層方向、檔案存在、寫法與循環依賴；寫法不對用 `pnpm fix:imports` 改。循環沒有例外：把兩邊都要的型別或資料移到較底層的檔案。
- 排序：第三方套件 → `#shared/` → `#src/`（stores → types → components → utils）。

## 2. 註解

準則在 pet-skill 的「Keep comments rare」：預設不寫；只有拿掉後下一個讀者很可能改壞程式時，才留一到兩行「為什麼」。功能性標記一律保留，新註解用繁體中文。

## 3. 語系檔

- 文案放 `shared/locales/<領域>/{zh-TW,en-US}.json`，key 以 `<領域>.` 開頭，兩個檔案一起改。`tests/locale-domains.test.mts` 檢查 key、前綴與參數是否一致。
- 新增領域時要在 `shared/i18n.ts` 匯入並併入兩份字典；`themeEditor` 例外，由 `src/utils/theme-editor-i18n.ts` 載入。
- 查表與參數代換在 `shared/i18n.ts`；「目前語系」各自擁有：畫面用 `src/i18n.ts`（Vue ref），主程序用 `electron/i18n.ts`。
- 沿用現有的 `t(key, params)`，不引入 vue-i18n。後端錯誤用穩定代碼，由 `translateBackendError` 或語系檔轉成文案，主程序不寫死中文。
- 數字、日期、時長與複數走共用工具（`src/utils/intl-format.ts`、`token-format.ts`、`tPlural`），不各自呼叫 `toLocaleString`。

## 4. 分支與對照表

- 每個狀態、來源、工具家族或音效 cue 都要有的資料，加進既有 registry，不另開 switch、`source === 'a' || …` 或手寫清單。registry 以 `satisfies Record<…>` 保證新增項目時漏一格就編譯失敗。

  | 資料 | 位置 |
  | --- | --- |
  | 狀態：主程序也用的策略 | `AGENT_STATE_POLICY`（`shared/types/agent.ts`） |
  | 狀態：畫面呈現與音效 cue | `AGENT_STATE_PRESENTATION`（`src/utils/agent-state-presentation.ts`） |
  | 來源與家族 | `AGENT_SOURCE_REGISTRY`、`AGENT_FAMILY_REGISTRY`（`shared/types/agent.ts`），見 `docs/dev/agent-sources.md` |
  | 音效 | `SOUND_CUE_REGISTRY`（`shared/types/sound.ts`），見 `docs/dev/sound-registry.md` |

- 狀態 → 寵物動作（`src/utils/pet-motion-plan.ts`）是例外：它要看前一個狀態、隨機與時間，所以維持 switch；新增狀態時這裡也要補 case。
- 不可信的字串先過 `isAgentState`／`isAgentSource`／`isAgentFamilyKey`／`isQuotaFamilyKey` 再查表。用 `in` 或直接索引普通物件，會把 `constructor` 這類原型鏈名稱當成合法值。
- registry 裡的字串是已儲存的資料或插件契約，改名等於資料遷移。hook 檔案（`integrations/*`、`electron/integrations/`、`electron/hook-config.ts`）在 app 外執行，保留自己的字串。
- 其他情況選最好讀的寫法：單純 key → 值用物件表，同一變數的多個離散值用 switch，範圍或多條件判斷用 early return。不為了套形式改寫清楚的 if。

## 5. `<script setup>` 與大檔案

同一功能的 state、computed、function、watch 放在一起，不依種類全域排序，也不加區塊標頭註解。單一分組變臃腫（約 150 行）就拆成 composable 或子元件；搬移時一次一個功能，搬完跑型別檢查與相關測試。

`useAgentStore()` 與 `usePluginPanelController()` 的成員名稱和型別是元件契約，由 characterization 測試固定。

## 6. 共用程式與元件

- 寫新的格式化、數值或 UI 前，先找 `shared/utils/`、`src/utils/`、`src/composables/`、`src/components/ui/`。
- 抽共用前先確認語意與邊界條件真的相同。為了遷就兩個用法而長滿條件 props 的元件，不如維持分開。

## 7. 效能

- 有量測依據才優化；主程序的事件熱路徑比畫面渲染更值得看，因為 app 長時間常駐。
- 只會整體替換的大型狀態用 `shallowRef`。`sessions.ts` 的 session 物件、`pets`、`projectPets` 會就地修改欄位或元素，必須維持深層響應式，否則畫面會不聲不響停止更新。
- 既有的動畫節流與視窗量測邏輯是刻意設計的，重構時原樣搬移。
- 不為了建置速度更動 `electronFuses`、`asar` 或簽章設定，它們是安全設定。

## 8. 樣式

- `<style scoped>` 超過約 150 行時抽成同目錄、同名的 `.css`，用 `<style scoped src="#src/components/…">` 引入；`ui/` 的小元件不用抽。專案沒有 Sass。
- 顏色、字級、間距與動態用 `tokens.css` 的 token，規則見 pet-skill 的 `references/ui-design-system.md`。
