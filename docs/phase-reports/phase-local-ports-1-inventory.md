# Phase 1：本機連接埠清單宿主服務（issue #55）

狀態：通過，使用者確認後升 patch 版 1.14.7
開始：2026-12-11 13:56（UTC+8）
基準：`main` @ `411208c`，版本 1.14.6，工作樹乾淨

## 範圍

主程序唯讀服務，列出本機 TCP LISTEN socket。不開放給插件，沒有 IPC、token、terminate 或 openInBrowser，也沒有新增相依套件。

| 檔案 | 狀態 | 內容 |
|---|---|---|
| `src/types/local-ports.ts` | 新增 | 快照型別、`deepFreeze` 凍結的程序 registry（WSL、容器執行環境、AirPlay 接收器）與 O(1) 查詢 |
| `electron/port-inventory-parse.ts` | 新增 | `lsof`、`/proc/net/tcp{,6}`、`netstat`、PowerShell、`ps` 輸出的純函式解析器，綁定範圍分類與程序名稱淨化 |
| `electron/port-inventory.ts` | 新增 | 各平台擷取策略表、擁有者判定、組合、5 秒快取與 single-flight |
| `tests/port-inventory-parse.test.mts` | 新增 | 解析器 fixture 測試 |
| `tests/port-inventory.test.mts` | 新增 | 假執行器的服務測試（三個平台） |
| `tests/port-inventory-live.test.mts` | 新增 | 在目前 OS 用真實工具列出本程序開的 socket |
| `.github/workflows/ci-platforms.yml` | 修改 | 改到連接埠清單時，PR 也跑 macOS／Windows 矩陣 |
| `package.json` | 修改 | 只改 `test:coverage`，把 `electron/port-inventory*.ts` 納入 85% 行覆蓋門檻 |

## 演算法與成本

- 組合用雜湊連接：先建 pid → 程序資訊的 Map，再用 Map 依 `p:<pid>:<port>`（本人）或 `u:<port>`（非本人）分組。成本 O(S + P + E log E)，S 是 socket 數、P 是程序數、E 是項目數。
- Linux 的 socket → pid 用 inode 雜湊連接：listening inode 的 Set 對照 `/proc/<pid>/fd` 的 `socket:[inode]`，成本 O(L + F)，L 是監聽 socket 數、F 是可讀程序的 fd 總數。
- pid 重用不變式：記下開始擷取的時間 t0；`startedAt > t0` 的程序不可能持有這次擷取到的 socket，因此一律視為非本人。
- 綁定範圍取各 socket 的最大等級：loopback 0 < other 1 < all 2。
- `list()` 每個插件每分鐘的上限（Phase 2）由公式得出：60 秒 ÷ 快取 5 秒 = 12 次。
- 同時呼叫共用一個 in-flight Promise，失敗不快取。

## 各平台做法

| 平台 | 支援 | 工具（固定絕對路徑、`shell: false`） | 擁有者判定（判斷不了一律視為非本人） |
|---|---|---|---|
| macOS | stable | `/usr/sbin/lsof -nP -iTCP -sTCP:LISTEN -F pcn`、`/bin/ps -A -o pid=,uid=,lstart=,comm=` | `ps` 的 uid 等於 `process.getuid()` |
| Linux | experimental | 直接讀 `/proc/net/tcp`、`/proc/net/tcp6`、`/proc/<pid>/fd`，名稱取 `/proc/<pid>/exe` 的 basename（comm 是執行緒名稱，Node 會改成 `MainThread`）；`ps` 只用來取啟動時間 | socket 的 uid 等於 `process.getuid()`，而且在 `/proc/<pid>/fd` 找得到持有者 |
| Windows | stable | `%SystemRoot%\System32\netstat.exe -ano`、寫死腳本的 `powershell.exe`（一次批次查 `Win32_SessionProcess` 與 `Win32_Process`） | 程序的 logon session 等於 PowerShell 自己（Agent Pets 的子程序）的 logon session |

- POSIX 工具固定 `LC_ALL=C`，`ps` 另外固定 `TZ=UTC0` 並用 `Date.UTC` 解析，`lstart` 的格式和時區才不會隨系統設定改變。
- PowerShell 腳本先設 `[Console]::OutputEncoding` 為 UTF-8，非 ASCII 程序名稱才不會在 OEM 碼頁（例如 cp950）下變亂碼。
- Windows 的 netstat 標頭是在地化的（這台是 Big5），所以用結構判斷資料列：`TCP` 開頭、外部位址 port 為 0 就是 LISTEN，pid 取最後一欄。狀態文字不比對。
- macOS `lsof` 的命令名稱會截斷，所以程序名稱改從 `ps comm` 取 basename。`lsof` 接受結束碼 0 或 1，之後一律嚴格解析。
- socket 表解析很嚴格：無法解析的資料列直接回 `port_inventory_unavailable`，避免把 port 對到錯的 pid。`ps`、PowerShell 解析較寬鬆：壞的資料列跳過，缺資訊就 fail-closed。
- 不是目前使用者的項目，`processName`、`pid`、`startedAt`、`via`、`knownService` 一律是 `null`。
- 程序名稱會移除 `\p{C}`、`\p{Zl}`、`\p{Zp}`（控制字元、雙向覆寫、零寬字元、行／段落分隔），只留 basename，上限 64 個 code point。
- 成功的結果快取 5 秒；失敗的結果也快取 5 秒（負向快取），避免工具持續失敗時被連續呼叫一直重跑。maxBuffer 8 MiB，約可容納 10 萬列 netstat 連線。

## 與 issue 草案的差異

- **每個工具的逾時由 3 秒改為 10 秒**：在這台實測，PowerShell CIM 要 1.7 秒；初版還用了 `tasklist`（2.5 秒），在平行跑完整測試時 5 秒曾逾時一次。結果有快取，也只會由使用者操作觸發，所以寧可慢，也不要失敗。
- **Linux 不用 `ss`，Windows 不用 `tasklist`**：見下方「內部紅隊複檢」。
- **macOS Phase 1 只用 `lsof`**：審查留言建議用 `netstat -anv` 補上其他使用者的 port，但它的欄位位置隨 macOS 版本變動，沒有 runner 的真實輸出不寫死。因此非 root 時，其他使用者的 socket 在 macOS 上看不到，列為已知缺口。
- **Windows 擁有者判定用 logon session**：`tasklist /FI USERNAME` 在這台要 112 秒，逐一呼叫 `GetOwnerSid` 超過 180 秒，都不能用。改為一次批次查 `Win32_SessionProcess`（1.7 秒）。`runas`、提權或其他使用者的程序都在不同的 logon session，所以會被當成非本人；本人提權執行的程序也會被當成非本人，這是刻意的 fail-closed。

## 內部紅隊複檢

另派一個只看程式碼與規則的審查者，處理結果如下：

| 發現 | 等級 | 處理 |
|---|---|---|
| Linux 從 `ss` 的 `users:` 文字取 pid；程序可以把 comm 改成 `a",pid=7,fd=0)` 偽造 pid | 高 | 根因修正：移除 `ss`，改讀 `/proc/net/tcp{,6}` 的 uid 與 inode，再對照 `/proc/<pid>/fd`。加上偽造 comm 的測試 |
| Windows 用 session 判斷擁有者，同一 session 的 `runas`／提權程序會被當成本人；runner 若在 session 0 執行，live 測試會失敗 | 中 | 改比對 logon session，並拿掉 `tasklist` |
| 套接字表與程序表並行讀取，中間可能發生 pid 重用 | 中 | 加 t0 不變式，三個平台都有測試 |
| netstat 超過 1 MiB 就整份不可用 | 中低 | maxBuffer 改 8 MiB |
| `ps` 時區與 Electron 時區不同會讓 `startedAt` 偏移 | 低 | `TZ=UTC0` 加 `Date.UTC` |
| 失敗不快取，可被連續呼叫一直重跑工具 | 低 | 負向快取 5 秒 |
| `SystemRoot` 檢查重複 | 低 | 只留一條規則：磁碟機開頭的絕對路徑、不含禁用字元 |
| 名稱淨化漏掉 U+2028／U+2029；tasklist 以 OEM 碼頁輸出 | 低 | 改用 `\p{C}\p{Zl}\p{Zp}`；PowerShell 輸出改 UTF-8，tasklist 已移除 |
| 覆蓋率門檻沒包含連接埠清單 | 測試 | 已加入 `test:coverage` |

沒有修改任何既有斷言來讓測試通過。行為刻意改變的兩處：「失敗不快取」改成「失敗快取 5 秒」，「lsof 結束碼 1 且有輸出就拒絕」改成「結束碼 1 一律嚴格解析，格式錯誤才拒絕」。

## 驗證

| 項目 | 結果 |
|---|---|
| `pnpm exec vue-tsc --noEmit` | 通過 |
| `pnpm lint`（eslint、主程序 lint、行尾、測試型別檢查） | 通過 |
| `pnpm exec vite build` | 通過 |
| `git diff --check` | 通過 |
| 連接埠清單測試（parse、service、live） | 46／46 通過 |
| `pnpm test:unit` 完整套件 | 1905 個測試：1866 通過、0 失敗、39 跳過（既有的平台跳過） |
| 覆蓋率（只跑連接埠清單測試） | `port-inventory-parse.ts` 行 100%、`port-inventory.ts` 行 99.45%，高於 85% 門檻 |
| Windows 11 實機（真實工具） | 45 個項目，其中 29 個屬於本人且都有 `startedAt`；綁定 loopback 33、all 11、other 1；首次 1.76 秒（初版用 tasklist 時是 3.5 秒），快取命中低於 0.01 ms |
| `package.json`／`pnpm-lock.yaml` | 未變更 |


## 安全檢查

- 沒有新的 IPC、本機伺服器或檔案寫入。服務目前沒有任何呼叫者，這是刻意的 Phase 1 例外（插件 API 在 Phase 2 才接上）。
- 外部指令：絕對路徑、固定參數、`execFile` 加 `shell: false`、`windowsHide`、`timeout`、`maxBuffer` 8 MiB、固定環境變數。外部輸入不會進入任何參數。PowerShell 腳本寫死，不含主程序傳入的值。
- `SystemRoot` 必須符合磁碟機絕對路徑格式，否則退回 `C:\Windows`。
- 錯誤訊息固定，不含工具輸出或路徑。
- 不給命令列參數、完整路徑、環境變數、工作目錄、實際 IP 或遠端位址。

## 殘餘風險

- macOS 與 Linux 的真實工具路徑沒有在這台機器跑過，要等 `ci-platforms.yml`（macOS／Windows）與 `ci.yml`（Ubuntu）在 PR 上的結果。
- macOS 非 root 時看不到其他使用者的 port。
- `ps lstart` 精度只到 1 秒：同一秒內發生的 pid 重用，t0 不變式擋不住。
- Linux 的 `/proc` 直讀不適用於其他 pid namespace（例如容器內）的程序；找不到持有者的 socket 會被當成非本人。
- PowerShell 失敗時 Windows 上所有項目都會是非本人（只顯示 port）。
- PowerShell 被 AppLocker 或受限語言模式封鎖時，`startedAt` 是 `null`（Phase 4 會因此把這類項目當成受保護）。

## 建議版本

這是公開契約與安全邊界變更的第一步，但 Phase 1 本身沒有對外契約。建議整個 issue（Phase 1–4）完成後一次升 minor；如果 Phase 1 要單獨發版，用 patch。使用者確認 Phase 1 單獨發 patch 版：1.14.7。
