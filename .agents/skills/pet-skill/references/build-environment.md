# 建置與本機環境 runbook

## 平常的檢查

| 指令 | 用途 |
| --- | --- |
| `pnpm lint` | ESLint、主程序檢查、行尾、`tests/` 型別檢查 |
| `pnpm exec vue-tsc --noEmit` | `src`、`electron` 型別檢查（沒有另設 script） |
| `pnpm test:unit` | 單元測試；縮小範圍用 `node --test tests/<檔名>.test.mts` |
| `pnpm exec vite build` | 建置 renderer、main、preload，實機檢查前要先跑 |
| `pnpm check:contrast`、`pnpm check:design:strict` | 改到樣式或 token 時 |

只跑跟改動有關的；只改文件時不用跑程式檢查。CI（`ci.yml`）在 PR 會跑以上全部，加上覆蓋率（行 85%）、`bench:lag:check`、Electron 冒煙測試、`check:bundle-size`、`check:bundle` 與 production 依賴稽核。`check (windows-latest)` 不是必要檢查，合併前要自己看結果。

## 實機檢查

一律用隔離腳本，做法與參數在 [docs/dev/e2e-without-keychain.md](../../../../docs/dev/e2e-without-keychain.md)：

- 冒煙測試：`node scripts/ci-smoke-electron.mjs --offscreen`。
- 操作畫面：`node scripts/e2e-isolated-electron.mjs --offscreen`，等 `AGENT_PETS_E2E_READY` 再用 CDP 讀 DOM 或截圖。使用者在同一台機器上工作，所以不搶焦點、不彈原生對話框；`--offscreen` 測不了面板失焦，需要真焦點時先問使用者。
- 真實 hook：`scripts/e2e-real-hook.mts`，不寫入使用者的 `~/.claude`。
- 自動化不能觸發 macOS 鑰匙圈或相機、麥克風、定位等系統權限視窗。

## 打包驗收

只有打包、原生模組、fuses 或發版設定改變時才需要。

- 不用 `pnpm build`／`build:fast`／`electron:build` 當例行檢查：它們先執行 `scripts/stop-agent-pets.mjs`，會關掉從本專案 `release/` 或 workspace Electron 啟動的 Agent Pets，也就是使用者可能正在用的那一個。它依執行檔路徑辨識，不會關其他專案或已安裝的版本；也不要自己用程序名稱終止 `electron.exe`。
- 不直接開打包後的 app：打包版忽略埠的環境變數，會綁使用者正在用的 17373–17375，fuses 也會擋掉假的 `safeStorage`。
- 做法：`pnpm exec vite build` 後，以 `CSC_IDENTITY_AUTO_DISCOVERY=false` 執行 `pnpm exec electron-builder --dir`，解開 `app.asar`，再用隔離腳本的 `--app-root` 啟動。

## pnpm 與依賴

- pnpm 版本看 `package.json` 的 `packageManager`。不用 npm／npx，也不新增 `package-lock.json`。
- Node 下限只寫在 `package.json` 的 `engines.node`；hook／MCP 用的 Node 由 `isSupportedNode()` 判斷，`pnpm lint` 會確認 Electron 內建的 Node 也符合。
- 依賴安裝要保留 devDependencies。production-only 安裝或 prune 會把開發環境縮成 runtime-only。
- 離線重建：設 `CI=true`、`npm_config_confirmModulesPurge=false`，執行 `pnpm install --offline --frozen-lockfile`；用使用者層級的 store，不在專案內建 `.pnpm-store`。
- worktree 要自己安裝依賴，不可用 junction 借主 checkout 的 `node_modules`：`pnpm run` 會自動安裝，把主 checkout 的連結改指向暫存路徑。
- `node_modules/electron/dist/electron.exe` 不存在時，先確認 Electron cache 的 zip checksum，再執行該版本的 install script。

## Windows 開發版 GPU 安全模式

- `vite-plugin-electron` 預設的 `startup()` 參數包含 `--no-sandbox`，所以 `vite.config.mts` 的 main 與 preload 的 `onstart` 都要明確傳入 `['.']`；首次啟動可能由任一 build 觸發，只改一個不夠。
- 硬體加速預設開啟。受 Chromium GPU process crash 影響的 Windows 電腦用 `pnpm dev:safe`；不要求使用者建立 `.env.local`，也不把 safe mode 擴大到一般 `pnpm dev`、正式版、macOS 或 Linux。
- safe mode 由 Vite mode 選擇，只把內部偏好傳給 Electron child process，不用 `VITE_` 前綴、不暴露給 renderer。main process 同時確認 `win32`、未打包、有 `VITE_DEV_SERVER_URL` 與明確偏好，才在 `ready` 前呼叫 `app.disableHardwareAcceleration()`。

## Lint

`pnpm lint` = `eslint .`（快取在 `node_modules/.cache/eslint/`）接 `node scripts/lint-main-process.mjs`（crash guard 契約、原生對話框一律經 `nativeDialogs`、Electron 內建 Node 符合 `engines.node`）與 `node scripts/check-line-endings.mjs`，最後是 `pnpm typecheck:tests`（`tsc -p tsconfig.tests.json`：`tsconfig.json` 只涵蓋 `src`、`electron`，`vue-tsc` 不檢查 `tests/`）。設定在 `eslint.config.mjs`，只開 correctness 規則，不含 stylistic／Prettier。

- `src/**` 禁止 `./`、`../` 的 import，一律 `@/`（`../../electron/*` 例外，沒有別名可用）。
- 會被 Node 測試直接載入的 src 檔案（閉包由 `scripts/node-test-closure.mjs` 在 lint 時從 `tests/*.test.mts` 即時計算）相反：值 import 只能用相對路徑，`@/` 只允許 `import type`。測試若 import `tests/support/src-alias.mts`，該測試的閉包不受限制。新增被測試載入的檔案時不用維護任何清單。
- `electron/**` 開 type-aware 的 `@typescript-eslint/no-floating-promises`（取代舊的 `loadURL` 字串比對）；其他目錄不跑 type-aware 規則以保持速度。
- `@typescript-eslint/no-explicit-any` 與其餘規則都是 error。
- `as never`（與 `<never>` 斷言）由 `no-restricted-syntax` 禁止，`src`、`electron`、`tests` 都適用。`const _exhaustive: never = value` 這類窮盡性檢查是型別註記，不受影響。
- 測試假物件：Electron 物件用 `tests/support/fake-electron.mts`，只呼叫少數方法的服務 class 用 `tests/support/fake-service.mts`，其他依賴照受測函式的依賴介面寫完整物件或 `Pick<…>`。刻意餵給嚴格型別參數、執行期驗證應拒絕的非法值用 `tests/support/invalid.mts` 的 `invalid<T>()`；參數本來就是 `unknown` 時直接傳值。`as unknown as` 只能出現在 support helper，或附上說明理由的註解。測試的暫存目錄用 `tests/support/temp-dir.mts` 的 `removeTempTree` 清理（Windows 檔案鎖會讓沒有重試的 `rmSync` 偶發 EPERM）。
- 不要讓測試 import `vite.config.mts`：vite 的宣告檔會帶進第二份 `@types/node`，讓 tests 的型別檢查出現大量假錯誤；要測的啟動邏輯放在 `electron/dev-runtime.ts`。

## 自動發版

- `.github/workflows/release.yml` 在 `main` 的 `package.json` 版本號變更、且 `v<version>` tag 尚不存在時觸發：Ubuntu 跑 `vue-tsc` 與單元測試，`macos-latest`（arm64）與 `macos-15-intel`（x64）各自打包同架構的 dmg（`AgentPets-${version}-${arch}.dmg`），`windows-latest` 打包 portable exe（`AgentPets-${version}.exe`）與 NSIS 安裝版（`AgentPets-Setup-${version}.exe`），`ubuntu-latest` 打包 Linux x64 的 AppImage 與 deb，最後產生涵蓋所有產出物的 `SHA256SUMS.txt` 並以 `gh release create` 建立 `v<version>` tag 與 Release。所有 action 固定到 commit SHA（行尾註明版本），checkout 不保留憑證。
- 所以升版 commit 合併進 `main` 就等於發版；版本號在使用者確認後才改（見 [phase-gates.md](phase-gates.md)）。不要手動推 `v*` tag：tag 已存在時 release.yml 會判定已發版而跳過。
- CI 直接呼叫 `vite build` 與 `electron-builder --publish never`，不經過 `pnpm build` 的程序清理 preflight。
- 簽章有兩條路，由 repository secrets 決定（設定方式、secret 名稱與驗證見 `docs/dev/release-signing.md`）：
  - **沒有 secret（預設）**：`CSC_IDENTITY_AUTO_DISCOVERY=false`，`package.json` 的 `mac.identity` 是 `"-"`：electron-builder 26 在寫入 fuses 之後才簽章，整個 bundle 會被 ad-hoc 簽章並密封（不公證）。Windows 不簽章。不要改成 `afterPack` 自行簽章，那時 fuses 還沒寫入。
  - **有 secret**：`MACOS_CERTIFICATE_P12`／`MACOS_CERTIFICATE_PASSWORD` 都在時，Package 步驟設 `CSC_LINK`／`CSC_KEY_PASSWORD`，並以 CLI 覆寫 `--config.mac.identity=`（空字串，讓 electron-builder 從暫時鑰匙圈自動挑 Developer ID Application；`null` 是「不簽章」，不能用）、`--config.forceCodeSigning=true` 與 `build/entitlements.mac.developer-id.plist`（只有 `allow-jit`，不叫 `entitlements.mac.plist` 是為了不影響 ad-hoc 路徑）。再加上 `APPLE_API_KEY_P8`／`APPLE_API_KEY_ID`／`APPLE_API_ISSUER` 才公證（electron-builder 簽章後對 `.app` 公證並 staple，再封裝 dmg）。Windows 有 `WINDOWS_CERTIFICATE_P12`／`WINDOWS_CERTIFICATE_PASSWORD` 時以 `WIN_CSC_LINK`／`WIN_CSC_KEY_PASSWORD` 簽 portable 與 NSIS，並以 `Get-AuthenticodeSignature` 驗證兩個 exe 都是 `Valid`。
  - 本機與測試不要設 `CSC_LINK`，打包一律帶 `CSC_IDENTITY_AUTO_DISCOVERY=false`，避免觸發 macOS 鑰匙圈。
- Windows NSIS 是 per-user 安裝（`perMachine: false`、不需要系統管理員，可選安裝目錄），解除安裝不刪 userData。NSIS 沒有 `PORTABLE_EXECUTABLE_FILE`，所以登入項目與重新啟動直接用 `process.execPath`（安裝目錄內的真實 exe）；portable 仍用原始 launcher。`resources/integrations` 與 `node.exe` 解析都不依賴打包形式。
- Linux 的登入項目（Electron 在 Linux 無作用）回報 `unsupported`；系統匣建立失敗不會讓 app 結束；點擊穿透在 Linux 不啟用；`safeStorage` 的 backend 是 `basic_text` 或 `unknown` 時視為無法加密（plugin secrets 拒絕儲存）；全螢幕偵測只在 Windows 實作。Linux 產出尚未在實機驗證。
- x64 不能在 arm64 runner 上打包：pnpm 只裝 host 架構的原生模組（`@koromix/koffi-darwin-*`），會把 arm64 的 `.node` 放進 x64 dmg。Linux 同理，在 x64 runner 上只會裝 `linux-x64`。
- 每個 mac job 打包後執行 `scripts/check-mac-bundle.mjs`（掛載 dmg）：`codesign --verify --deep --strict`、fuses 對照 `build.electronFuses`、每個 Mach-O 與 `*.node` 的 `lipo -archs`，不符就讓發版失敗。選用旗標：`--expect-signed developer-id` 另外檢查 Authority 是 Developer ID Application、有 TeamIdentifier、codesign flags 含 `runtime`（`0x10000`）且 `spctl -a -t exec -vv` 接受；再加 `--expect-notarized` 要求 spctl source 為 `Notarized Developer ID` 且 `xcrun stapler validate` 通過。release.yml 在簽章與公證路徑自動帶這些旗標。本機可對 `electron-builder --mac --<arch> --dir` 產出的 `.app` 執行同一支腳本；在 Intel Mac 上打 arm64 包會因為 koffi 是 x64 而失敗，這是預期結果。

## UI 語言要求

繁體中文是使用者介面的必要語言。新增或修改設定、Tray、通知、HUD、錯誤與 onboarding 文案時，兩個語系檔一起更新；做法見 agent-pets-conventions §3。
