# Validation, security and version gates

Use the sections that match the change. A contained fix needs the everyday checks and the relevant gap checks; a phase, a security boundary or a persisted format needs the full set.

## Acceptance criteria

For roadmap work, turn the active phase in the architecture roadmap into explicit acceptance criteria before editing, and name the trust boundaries it changes: renderer, preload/IPC, local HTTP, filesystem, credentials, hooks, native notifications, global shortcuts or MCP.

## Functional checks

- Everyday checks, what CI already enforces, and how to check the real app: [build-environment.md](build-environment.md).
- Add contract, negative and regression tests in proportion to risk. Change an existing test only when the expected behaviour really changed, and say why.
- Validate the surface the user asked about: Electron window, Tray, notification, hook delivery, MCP call, packaged hook or database migration.

## Security review

CI audits production dependencies. The rest needs judgment:

- Every new IPC channel: sender validation, runtime payload validation, bounded values, least privilege.
- Local servers: loopback-only binding, authentication, body and rate limits, method allowlists, safe shutdown.
- Filesystem operations: canonical paths, traversal, symlinks/reparse points, size limits, atomic writes, permissions.
- Notifications and UI text: no prompt, path, token, tool-argument or secret disclosure.
- Secrets in the diff: distinguish public OAuth client IDs from credentials. Commits, docs, issues and PRs contain no email addresses, absolute local paths or environment values.
- Permission Broker work: spoofing, replay, expiry, concurrent decisions, restart, external resolution, and a compromised renderer.
- MCP work: prove the tools cannot execute commands, access files, decide permissions or mutate progression truth.

## Visual and accessibility review

- Follow [ui-design-system.md](ui-design-system.md) and the acceptance set in [liquid-glass.md](liquid-glass.md).
- Verify transparent-region click-through and hit testing when affected, and multi-monitor and DPI behaviour when window geometry changes.

## Common gaps that trigger extra review rounds

Concrete defect classes from past phases that no automated check catches:

- **New dimension on a shared aggregate.** When a change adds a scoping column (e.g. `project_id`) to an existing table, search every query and writer that touches that table, including legacy/global buckets (e.g. a shared `local-usage` pet-id row). A dimension written in one place and filtered in another silently drops data instead of erroring.
- **A toggle needs a real off switch.** If a feature changes main-process side effects (routing, XP splitting, history isolation), the main process itself must check a persisted flag before doing the work; a renderer-only toggle does not stop the side effect.
- **Hot-path synchronous I/O.** A function reachable from the live event/hook pipeline (per tool call, per state change) must not add a synchronous filesystem stat or database write without caching or throttling. Trace the call frequency first.
- **Overflow in dynamic list rows.** A row that pairs a user- or agent-controlled label with a fixed-width control breaks once the label is long. Give the label `min-width: 0` and `text-overflow: ellipsis`, and check it with realistic long text.
- **Existing component props.** Look at other usages of a shared component (e.g. `ToggleRow`'s `help` prop) before adding markup beside it; an adjacent `<p>` looks different from every other instance.
- **One binding style per prop.** Do not mix `v-model` and an explicit `@update:x` listener for the same event on one component instance: use `v-model` without side effects, `:model-value` + `@update:model-value` with them.
- **No unreachable methods.** A store/service method with no IPC handler or UI entry point is dead code; search for callers before finishing.

## Diff review

- Review the complete diff for unrelated edits, generated artifacts and lockfile changes the task did not need.
- Update both READMEs when user-visible behaviour changes, and the architecture docs or skill references when a contract changes.
- For a phase, write `docs/phase-reports/phase-<slug>.md` with scope, evidence, security result, untested platforms, residual risk and a recommended version increment.

## Version

Merging a changed `package.json` version into `main` publishes a release, so the version is the user's decision.

1. Present the result with a recommended increment and wait for explicit confirmation. The user's choice overrides the guide below.
2. Recommend patch by default, including backward-compatible preference fields, internal IPC and new small settings files.
3. Recommend minor for a persistent-format or data-contract change, a new public contract with a security boundary, or a large architectural change.
4. Change the version once per task. In multi-phase work, intermediate phases do not bump it. When one version spans several PRs, put the bump only in the PR that merges last, otherwise CI publishes an incomplete version.
5. Change only `version` in `package.json` (`pnpm-lock.yaml` does not record it) and rerun the everyday checks.
