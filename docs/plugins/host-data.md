# Reading usage, quota, turns, skills and language

Available from Agent Pets 1.15.2, in the Worker and on the panel page. The Worker and the page of one plugin share the same limits.

| API | Permission | What you get |
|---|---|---|
| `usage.list(query)` | `usage: true` | Token totals per day or per hour, by agent and public model name |
| `quota.get()` | `quota: true` | Codex and Claude quota percentages and reset times |
| `turns.list(cursor?)` | `turns: true` | When the most recent turns started and ended, and how they ended |
| `skills.list()` | `skills: true` | Name, description and location of the skills installed for AI tools |
| `locale.get()` | none | The app language, `zh-TW` or `en-US` |

None of them contains a session id, prompt, reply, account or plan name. Project names and paths are left out too, except that a skill's name and description are free text and can mention anything.

Older apps reject a manifest with a permission they do not know (`invalid_permissions`), and have no `api.locale`. Set `"minAppVersion": "1.15.2"` in the [catalog entry](publishing.md) of every version that uses any of these.

## Follow changes

`usage.onChange`, `quota.onChange` and `turns.onChange` call you when there is something new to read. They pass no data. **Subscribe first, then read**; the other way round, a change between the two is missed.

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

Notifications are combined: at most one every 5 seconds for `usage`, one per second for `quota` and `turns`. In the Worker, `onChange` throws `not_permitted` when the permission is missing. On the panel page it does not throw and is never called; the read methods report `not_permitted` in both places. `locale.onDidChange` passes the new language.

## `usage.list(query)`

```js
const byDay = await api.usage.list({ grain: 'day', from: '2026-12-01', to: '2026-12-23' })
const byHour = await api.usage.list({ grain: 'hour', from: Date.now() - 24 * 3_600_000, to: Date.now() })
```

- `day`: local dates, both ends included, at most 366 days. Each row has `date`.
- `hour`: epoch milliseconds, at most 48 hours. You get every whole hour that overlaps `[from, to)`; `startAt` is the start of the hour, counted in UTC (in a zone with a half-hour offset it is not on the local hour), and the numbers cover the full hour, so do not add a partial hour yourself.
- Every row has `agent`, `model`, `input`, `output`, `cacheRead` and `cacheWrite`. The four numbers do not overlap. Rows are sorted by time, agent and model; hours, days and models without usage are left out.
- `model` is given only when the whole name is made of public words and version numbers. Anything else, such as a custom deployment name, is `other`; a missing name is `unknown`.
- `today` and `timeZone` are the app's current local date and zone. Dates are stored when usage is recorded, so older days may have been counted in another zone.
- Hourly numbers are complete only from `hourSince` on; earlier usage exists only per day.
- Usage comes from the local logs of Claude Code and Codex. OpenCode does not write such logs, so it never appears, and neither do token counts sent by custom HTTP events.
- Rows are sums. Some models charge more for a single long request; a daily or hourly sum cannot tell you which price applied, so label any cost you compute as an estimate.

## `quota.get()`

`providers` has one entry per agent with `windows` and, when the last read failed, `errorKind` (`not-signed-in`, `expired`, `timeout`, `rate-limited`, `unavailable`). With `stale: true` the windows are the last good reading, taken at `fetchedAt`.

Each window has `id`, `usedPercent`, `remainingPercent` and, when known, `resetsAt`, `windowMinutes` (the length of the window, such as 300 or 10080) and `overage`. `id` is `session`, `weekly`, or `other-1`, `other-2` … for windows without a public name. Those numbers follow the order of the current reading; do not store them.

`updatedAt` is when the app last read the quota. It, `fetchedAt` and `resetsAt` are ISO 8601 strings; times in `usage` and `turns` are epoch milliseconds.

A reading younger than 5 minutes is returned as is. No matter how many plugins ask, plugins cause at most one refresh every 5 minutes.

## `turns.list(cursor?)`

A turn is one prompt and the work that follows it. A prompt sent while the agent is still working joins the running turn. A row is added when the turn ends:

```js
{ seq: 12, agent: 'claude', outcome: 'success', startedAt: 1798008186400, endedAt: 1798008190000 }
```

`agent` is `claude`, `codex`, `opencode` or `other`; `outcome` is `success`, `error` or `interrupted`; `startedAt` is `null` when the start was not seen, for example because the app was started in the middle of a turn. Work by subagents is not a turn of its own.

The app keeps the last 100 turns in memory. To read only new ones, pass back what you got:

```js
let cursor
async function readNew() {
  const { epoch, oldestSeq, latestSeq, rows } = await api.turns.list(cursor)
  const missed = cursor && (cursor.epoch !== epoch || cursor.after < oldestSeq - 1)
  cursor = { epoch, after: latestSeq }
  return { rows, missed }
}
```

`epoch` changes each time the app starts; with an old `epoch` you get everything that is kept. A cursor ahead of `latestSeq` is rejected with `invalid_request`.

Agents do not report everything, so treat turns as a good record rather than an exact one:

- When an agent stops without saying so, the turn ends as `interrupted` once the next prompt arrives, at the time it was last seen working.
- When an agent goes on by itself after it stopped, for example because of a stop hook, the turn keeps its first ending. If the app was restarted during that turn, the continued work can add rows of its own.
- A prompt sent while OpenCode is still working on the previous one joins that turn. A turn whose prompt never reached the app is not listed.

## `skills.list()`

A skill is a folder with a `SKILL.md` file. This lists the ones in the user's own skill folders:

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

| Directory | Read by |
|---|---|
| `~/.agents/skills` | Codex, Gemini CLI, OpenCode |
| `~/.claude/skills` | Claude Code, OpenCode |
| `~/.codex/skills` | Codex |
| `~/.gemini/skills` | Gemini CLI |
| `~/.config/opencode/skill`, `~/.config/opencode/skills`, `~/.opencode/skill`, `~/.opencode/skills` | OpenCode |

When `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME` or `GEMINI_CLI_HOME` is set, `directory` names the variable instead, for example `$CODEX_HOME/skills`. Settings of a tool that add or hide skill folders, such as `OPENCODE_CONFIG_DIR`, are not looked at.

- A link and its target are one skill with several `locations`. Two copies are two skills. `name` can repeat, so do not use it as an identifier.
- `agents` says which tools list a skill with this place and format, and under which name: Claude Code uses the folder name, the others the name in the file (Codex falls back to the folder name). It does not say that the tool is installed or the skill is enabled, and it can be empty, for example when the description is missing. More agents may be added; ignore the ones you do not know.
- Where the disk ignores case (the default on macOS and Windows), a file named `skill.md` counts too. Codex accepts only `SKILL.md`, so `agents` leaves out `codex`. Listed since 1.15.4.
- `unread` has the skills that could not be read, or whose header the tools do not all read the same way. An empty `path` means the whole directory.
- `truncated: true` means a scan limit was reached and the list is incomplete.
- Skills of a project, from a tool's own plugins, built into a tool or synced from an account are not included. Neither is anything in `SKILL.md` after its header.
- Names are cut to 128 characters and descriptions to 1024. They were written by someone else: show them as text, never as HTML.
- There is no change event. Read when your panel opens or the user asks.

## Limits and consent

- Each of `usage.list`, `quota.get`, `turns.list` and `skills.list` accepts 30 calls per plugin per minute, then rejects with `rate_limited`. Calls rejected for wrong arguments count too.
- `host_unavailable` means the usage history or the skill folders cannot be read right now.
- `skills` cannot be combined with `network` or `links`, like `localPorts`. A plugin that starts or stops using either of them starts with empty storage, because what it wrote before stays with the other kind of version.
- `usage`, `quota` and `turns` can be combined with `network` and `links`. The install sheet then names the data and the sites it could reach, and the user has to tick **I understand these changes**. `net.requestHost` dialogs name the data too. Data your plugin has already stored counts as well.

See [usage-card](examples/usage-card/) for a complete plugin.
