# Permissions and user consent

Declare only the capabilities you need. The install confirmation lists requested permissions. A newly installed plugin starts disabled; the user must enable it and the global plugin switch.

| Manifest permission or contribution | Confirmation text |
|---|---|
| `network.hosts: ["api.example.com"]` | `Connect to api.example.com` |
| `links.hosts: ["docs.example.com"]` | `Open docs.example.com in your browser` |
| `secrets: ["githubToken"]` | `Read the secret setting “githubToken”` |
| `schedule` | `Run on a schedule` |
| `storage: true` | `Store plugin data on this device` |
| `agentStatus: true` | `Know when Agents are busy, idle, or waiting` |
| `usage: true` | `Read token usage totals` (medium) |
| `quota: true` | `Read agent quota percentages` (medium) |
| `turns: true` | `Know when each turn starts and ends` (medium) |
| `skills: true` | `See the names and descriptions of the skills you installed for AI tools` (high) |
| `localPorts.list: true` | `List the local ports being listened on and the program names` (high) |
| `localPorts.openInBrowser: true` | `Open locally running services in your browser (home page only)` (medium) |
| `localPorts.terminate: true` | `End programs that hold a port (you are asked every time)` (high; the install sheet asks you to tick “I understand these changes”) |
| `contributes.feed: true` | `Show notifications in the pet status bubble` |
| `contributes.reaction: true` | `Request a pet reaction` |
| `contributes.commands` | `Provide command buttons in the plugin panel` |
| `contributes.tray` | `Add items to the Tray menu` |
| `contributes.badge: true` | `Show a badge in the pet status line` |
| `contributes.skins` | `Provide N pet skins` (the manifest count is substituted) |
| `contributes.panelThemes` | `Provide N panel themes` (low; the count is part of the unit, so adding themes asks again) |
| `contributes.panelThemeFonts` | `Include custom fonts for the panel` (medium; shown when any theme packages `.woff2` fonts) |
| `contributes.eventSource` | `Show plugin-reported work in a separate status list` |

`network.hosts` is the pre-approved host list. With `userGranted: true`, the plugin may call `api.net.requestHost(host, reason)` with a bare DNS hostname (no wildcard) and a 1–120 character reason. The host is checked for public DNS before a native confirmation appears. A denial suppresses another prompt for that host for 24 hours; each plugin can request at most three hosts per 10 minutes. Granted dynamic hosts appear in settings and can be revoked. Consent never permits HTTP, IP literals, localhost, private/reserved IPs, or DNS resolving to a non-public address.

`links.hosts` is a separate exact-host allowlist for `links.openExternal()` in a contributed panel page. It does not grant network access. The host opens only after a current trusted click or Enter/Space activation, must use HTTPS without credentials or a custom port, and is limited to five attempts per plugin per minute. Wildcards are not accepted.

`localPorts` lets the plugin list local TCP listening ports (port, bind scope, program name, whether it is yours, start time) through `api.ports.list()`; `list` must be `true`. A manifest that declares `localPorts` is rejected with `invalid_permissions` if it also declares `network` (in any form, including `userGranted`) or `links`, so the data cannot leave the device through a host-mediated channel. `openInBrowser` lets a panel page open `http://127.0.0.1:<port>/` (or `http://[::1]:<port>/`) of one of the user's own services after a trusted click; the address is built by the host from an opaque id, never by the plugin, and Agent Pets' own ports and system services are refused. `terminate` lets a panel page ask to end the program behind one entry after a trusted click; Agent Pets shows its own confirmation dialog with the port, program name and pid every time (default button: Cancel) and re-checks the program after you confirm. System, container and WSL programs, other users' processes, Agent Pets itself and entries whose start time is unknown are refused with `process_protected`. A program that ignores the first request needs a second confirmation before it is force-ended. Three consecutive cancels block the plugin for 10 minutes (kept in memory only, so restarting the app clears it). The storage directory of a plugin that declares `localPorts` is separate from the directory of a version that does not, so an update that drops `localPorts` and adds `network` cannot read data stored earlier. See the [local ports threat model](../security/plugin-local-ports-threat-model.md).

`skills` lists the skills in the user's folders for Claude Code, Codex, Gemini CLI and OpenCode through `api.skills.list()`. Their descriptions can mention projects or companies, so a manifest that combines it with `network` or `links` is rejected with `invalid_permissions`. See [Reading usage, quota, turns, skills and language](host-data.md).

`usage`, `quota` and `turns` contain no project names, paths, session ids, prompts, accounts or plan names, and may be combined with `network` or `links`. When a version can both read host data (including `agentStatus` and data the plugin stored earlier) and reach a site, the install sheet lists that data and those sites. An update that adds such a combination has to be ticked again, and every `requestHost` dialog names the data. See [Reading usage, quota, turns and language](host-data.md).

`locale.get()`, `locale.onDidChange()`, `theme.get()`, `theme.onDidChange()` and the `--ap-*` tokens on panel pages need no permission and add nothing to the install sheet; they expose only the display values the user already sees (see [Panel themes](panel-themes.md#reading-the-theme-in-your-plugin---ap--host-api-theme)).

## What the install sheet shows

Before installing, updating, downgrading or reinstalling, the sheet shows the source (catalog, local file or developer folder), the version change, the author signature state, and every permission as a plain-language sentence **grouped by risk**: network and links and secrets and local port listing are high, storage, schedule, Agent status, usage, quota and turns are medium, display contributions are low. For an update the new permissions are listed apart from the existing ones. Unknown permission units are always shown as high risk.

An update that adds any permission or contribution requires renewed consent. Declining leaves the installed version in place. High-risk changes also require ticking **I understand these changes**, with focus starting on Cancel: a changed signing key, a dropped signature, new network, link or secret permissions, or data that could now reach a site. The first time a secret is saved, the app shows a one-time notice that secrets are encrypted with the system secure store (macOS may ask about Keychain access). `contributes.settings` allows the plugin to read non-secret values entered by the user in the panel. A `format: "secret"` field is read only with `api.secrets.get` and is omitted from the ordinary settings API.
