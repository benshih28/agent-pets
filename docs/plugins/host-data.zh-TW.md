# 讀取用量、額度、回合、技能與語言

Agent Pets 1.15.2 起可用，Worker 與面板頁都有。同一個插件的 Worker 與面板頁共用限制。

| API | 權限 | 內容 |
|---|---|---|
| `usage.list(query)` | `usage: true` | 每天或每小時的 token 合計，依 Agent 與公開型號分開 |
| `quota.get()` | `quota: true` | Codex 與 Claude 的額度百分比與重置時間 |
| `turns.list(cursor?)` | `turns: true` | 最近幾個回合的開始時間、結束時間與結果 |
| `skills.list()` | `skills: true` | 為 AI 工具安裝的技能名稱、說明與位置 |
| `locale.get()` | 不需要 | App 語言，`zh-TW` 或 `en-US` |

以上都不含 session id、提示、回覆、帳號或方案名稱，也不含專案名稱與路徑；唯一的例外是技能的名稱與說明，那是別人寫的文字，可能提到任何內容。

舊版 App 會拒絕含有未知權限的 manifest（`invalid_permissions`），也沒有 `api.locale`。用到其中任何一項的版本，請在[目錄項目](publishing.zh-TW.md)設定 `"minAppVersion": "1.15.2"`。

## 追蹤變更

有新資料可讀時會呼叫 `usage.onChange`、`quota.onChange`、`turns.onChange`，但不附資料。**先訂閱，再讀取**；反過來的話，兩者之間的變更會漏掉。

```js
export default {
  async activate(api) {
    const refresh = async () => {
      const { rows } = await api.turns.list()
      await api.badge.set(rows.length ? { text: String(rows.length) } : null)
    }
    api.turns.onChange(refresh)
    await refresh()
  },
}
```

通知會合併：`usage` 最多每 5 秒一次，`quota` 與 `turns` 最多每秒一次。沒有權限時，Worker 的 `onChange` 會拋 `not_permitted`；面板頁不會拋錯，也永遠不會被呼叫；讀取方法在兩邊都會回 `not_permitted`。`locale.onDidChange` 會附上新的語言。

## `usage.list(query)`

```js
const byDay = await api.usage.list({ grain: 'day', from: '2026-12-01', to: '2026-12-23' })
const byHour = await api.usage.list({ grain: 'hour', from: Date.now() - 24 * 3_600_000, to: Date.now() })
```

- `day`：本地日期，含頭尾，最多 366 天。每列有 `date`。
- `hour`：epoch 毫秒，最多 48 小時。會回傳和 `[from, to)` 有重疊的每個整點小時；`startAt` 是該小時的開始，以 UTC 整點計算（時差有半小時的時區，不會落在當地整點），數字是整個小時的合計，不要自己再補不滿一小時的部分。
- 每列都有 `agent`、`model`、`input`、`output`、`cacheRead`、`cacheWrite`，四個數字互不重疊。列依時間、Agent、型號排序；沒有用量的小時、日期與型號不會出現。
- 整個名稱都由公開詞彙與版本號組成時才會提供 `model`；其他名稱（例如自訂部署名稱）一律是 `other`，沒有紀錄則是 `unknown`。
- `today` 與 `timeZone` 是 App 目前的本地日期與時區。日期在記錄用量時就決定，所以較早的日期可能是用別的時區算的。
- 每小時的數字從 `hourSince` 起才完整；更早的用量只有每日合計。
- 用量來自 Claude Code 與 Codex 的本機紀錄檔。OpenCode 沒有這種紀錄檔，所以不會出現；自訂 HTTP 事件附帶的 token 數也不包含在內。
- 每列都是合計。有些模型會對單次的長請求收較高的價格，從一天或一小時的合計看不出適用哪個價格，所以自行計算的費用請標示為估計。

## `quota.get()`

`providers` 每個 Agent 一項，含 `windows`；上次讀取失敗時另有 `errorKind`（`not-signed-in`、`expired`、`timeout`、`rate-limited`、`unavailable`）。`stale: true` 表示 `windows` 是最後一次成功的結果，讀取時間是 `fetchedAt`。

每個視窗有 `id`、`usedPercent`、`remainingPercent`，已知時另有 `resetsAt`、`windowMinutes`（視窗長度，例如 300 或 10080）與 `overage`。`id` 是 `session`、`weekly`，沒有公開名稱的視窗則是 `other-1`、`other-2`……。編號依這次結果的順序，請不要保存。

`updatedAt` 是 App 上次讀取額度的時間。它和 `fetchedAt`、`resetsAt` 都是 ISO 8601 字串；`usage` 與 `turns` 的時間則是 epoch 毫秒。

5 分鐘內的結果會直接回傳。不論有多少插件呼叫，插件造成的更新最多每 5 分鐘一次。

## `turns.list(cursor?)`

一個回合是一次提示與之後的工作；agent 還在工作時補送的提示併入進行中的回合。結束時才會多一列：

```js
{ seq: 12, agent: 'claude', outcome: 'success', startedAt: 1798008186400, endedAt: 1798008190000 }
```

`agent` 是 `claude`、`codex`、`opencode` 或 `other`；`outcome` 是 `success`、`error` 或 `interrupted`；沒看到開始時（例如 App 在回合中途才啟動）`startedAt` 是 `null`。子代理的工作不會另外算一個回合。

App 在記憶體裡保留最近 100 個回合。只想讀新的，就把上次的結果傳回來：

```js
let cursor
async function readNew() {
  const { epoch, oldestSeq, latestSeq, rows } = await api.turns.list(cursor)
  const missed = cursor && (cursor.epoch !== epoch || cursor.after < oldestSeq - 1)
  cursor = { epoch, after: latestSeq }
  return { rows, missed }
}
```

`epoch` 每次啟動 App 都不同；傳入舊的 `epoch` 會得到目前保留的全部。游標超過 `latestSeq` 會以 `invalid_request` 拒絕。

Agent 不會回報所有事情，所以回合是可靠的參考，不是精確的紀錄：

- Agent 停下來卻沒有回報時，該回合會在下一個提示到來時記為 `interrupted`，結束時間是最後一次看到它工作的時間。
- agent 停下後自己接著做（例如 stop hook 要它繼續），回合仍以第一次停下為結束。如果 App 在那個回合中途重啟過，接著做的部分可能另外多幾列。
- OpenCode 還在處理上一個提示時送出的提示，會併入同一回合。App 沒收到提示的回合不會列出。

## `skills.list()`

技能是含有 `SKILL.md` 的資料夾。這裡列出使用者自己的技能資料夾裡有哪些：

```js
{
  skills: [{
    name: 'pdf-tools',
    description: 'Read and split PDF files.',
    locations: [
      { directory: '~/.agents/skills', path: 'pdf-tools', agents: [{ agent: 'codex', name: 'pdf-tools' }, { agent: 'gemini', name: 'pdf-tools' }, { agent: 'opencode', name: 'pdf-tools' }] },
      { directory: '~/.claude/skills', path: 'pdf', agents: [{ agent: 'opencode', name: 'pdf-tools' }, { agent: 'claude', name: 'pdf' }] },
    ],
  }],
  unread: [{ directory: '~/.codex/skills', path: 'broken' }],
  truncated: false,
}
```

| 目錄 | 會讀的工具 |
|---|---|
| `~/.agents/skills` | Codex、Gemini CLI、OpenCode |
| `~/.claude/skills` | Claude Code、OpenCode |
| `~/.codex/skills` | Codex |
| `~/.gemini/skills` | Gemini CLI |
| `~/.config/opencode/skill`、`~/.config/opencode/skills`、`~/.opencode/skill`、`~/.opencode/skills` | OpenCode |

設了 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`XDG_CONFIG_HOME` 或 `GEMINI_CLI_HOME` 時，`directory` 會改以變數表示，例如 `$CODEX_HOME/skills`。工具自己用來增加或隱藏技能資料夾的設定（例如 `OPENCODE_CONFIG_DIR`）不會讀取。

- 連結和它的目標是同一個技能，會有多筆 `locations`；複製出來的兩份是兩個技能。`name` 可能重複，不要當識別碼。
- `agents` 是依位置與格式會列出這個技能的工具，以及它在該工具裡的名稱：Claude Code 用資料夾名稱，其他工具用檔案裡寫的名稱（Codex 沒有寫名稱時改用資料夾名稱）。它不代表工具已安裝或技能已啟用，也可能是空的，例如沒有寫說明時。之後可能增加其他工具，請忽略不認得的值。
- 磁碟不分大小寫時（macOS 與 Windows 的預設），名為 `skill.md` 的檔案也算，但 Codex 只認 `SKILL.md`，所以 `agents` 不會有 `codex`。1.15.4 起才會列出。
- `unread` 是讀不到的技能，或開頭的寫法讓各工具讀法不一致的技能；`path` 是空字串時代表整個目錄。
- `truncated: true` 表示碰到掃描上限，清單不完整。
- 不含專案裡的技能、工具自己的插件提供的技能、工具內建的技能與從帳號同步的技能，也不含 `SKILL.md` 開頭欄位以後的內容。
- 名稱最多 128 字、說明最多 1024 字，超過會截斷。內容是別人寫的，請當純文字顯示，不要當成 HTML。
- 沒有變更通知。請在面板開啟或使用者要求時讀取。

## 限制與同意

- `usage.list`、`quota.get`、`turns.list`、`skills.list` 各自最多每插件每分鐘 30 次，超過會以 `rate_limited` 拒絕。參數錯誤而被拒絕的呼叫也算在內。
- `host_unavailable` 表示目前無法讀取用量紀錄或技能資料夾。
- `skills` 和 `localPorts` 一樣，不能與 `network`、`links` 一起宣告。插件開始或不再使用這兩者時，儲存空間會從空的開始，因為先前寫下的資料只留給同一類的版本。
- `usage`、`quota`、`turns` 可以與 `network`、`links` 一起宣告。這時安裝畫面會列出資料與可能送達的網站，使用者必須勾選「我已了解這些變更」；`net.requestHost` 的確認框也會列出資料。插件先前存下的資料也算在內。

完整插件請看 [usage-card](examples/usage-card/)。
