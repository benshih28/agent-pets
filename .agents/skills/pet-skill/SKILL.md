---
name: pet-skill
description: Architecture boundaries, validation and release rules for Agent Pets, an Electron/Vue desktop pet. Use when planning, implementing, reviewing, testing, securing, documenting or versioning changes in this repository, including hooks and event ingestion, pet and panel UI, permissions, quota, sprites, plugins, packaging and releases.
---

# Agent Pets project guide

Write user-facing plans, reports and handoffs in Traditional Chinese. Keep code identifiers and established UI copy as they are in the source.

## Open only what the task needs

| Task | Read |
| --- | --- |
| Finding the owner of a behaviour, or touching a contract, registry, port, storage key or IPC channel | Search [project-map.md](references/project-map.md) for the file or concept; it is long, so read the matching entries rather than all of it |
| Visual or interaction change | [ui-design-system.md](references/ui-design-system.md); add [liquid-glass.md](references/liquid-glass.md) when a floating surface, blur or window chrome changes |
| Security boundary, persisted data, phase completion or version change | [phase-gates.md](references/phase-gates.md) |
| Install, lint, real-app check, packaging, signing or release | [build-environment.md](references/build-environment.md) |
| Roadmap or architecture work | The relevant section of [Desktop Pet Architecture v2](../../../docs/architecture/Desktop-Pet-Architecture-v2-Feature-Roadmap.zh-TW.md) |

A small fix usually needs none of these beyond the code itself. Where a reference and the code disagree, trust the code and correct the reference in the same change.

## Architecture boundaries

- Hooks and Agent Adapters are observed fact sources; normalize events before product policies consume them.
- Electron-native operations stay in the main process behind narrow, typed preload methods. Validate every IPC sender and payload there, because TypeScript types do not exist at run time.
- Permission handling stays in an isolated Control Plane. Generic events and MCP never supply callback URLs, commands, ports or response pipes: any local token holder can send them.
- MCP is presentation-only (status, reaction, speech). It gets no command, file, permission, XP or achievement mutation tools.
- Mood is short-term and XP is long-term. Durable rewards go through idempotent ledgers, so a replayed event cannot pay twice.
- Per-state, per-source, per-family and per-cue data live in the existing registries (see [project-map.md](references/project-map.md)), frozen with `deepFreeze`. A parallel switch, table or source list drifts from them.
- Fix behaviour for every state and agent that shares the cause, with the differences as registry data rather than branches for one agent.
- Main-process state belongs to exactly one service in `electron/main/`; other code asks its owner. New behaviour goes into the owning service or a new one assembled in `services.ts`, not into `main.ts` or `services.ts` itself.
- New user-visible text goes through the locale files with Traditional Chinese and English wording. Agent states, product names, MCP and token terms stay as they are: they are external contract terms.

## Keep comments rare

Comments cost every agent that reads the file context without explaining the project. Background, history and design rationale belong in phase reports, `docs/` or the project's work records.

- Default to no comment. Names, types, registries and test names carry the meaning.
- Keep a comment only when removing it would likely lead the next reader to break the code: a platform or third-party quirk, an external contract value, an ordering, security or concurrency invariant, or a deliberate trade-off that looks like a bug. One or two lines; say why, not what.
- Keep functional markers: shebangs, `/// <reference …>`, `<!-- raw-control: <理由> -->`, `eslint-disable*`, `@ts-expect-error`, and the reason next to an `as unknown as` cast.
- On exported plugin, MCP, IPC or persisted types, keep a short doc comment only for what the type cannot say (units, ranges, who writes it, stability).
- Leave out section banners, change history, commented-out code and step-by-step narration in tests.
- Write new comments in Traditional Chinese. Do not translate an existing comment just to change its language.

## Scope and approval

- Keep each change to one coherent purpose. For roadmap work that is one phase; a small fix needs no phase report.
- When the user hands over a whole multi-phase task, continue from phase to phase without asking, and change the version once, after the last phase.
- Otherwise stop when the phase passes and report the result.
- Ask before changing the version, and do not create a tag or release by hand: CI does both when a new version reaches `main`.

## Evidence

Match the check to what changed; [build-environment.md](references/build-environment.md) has the commands.

- An HTTP 204, static config, type-check or build does not prove visible behaviour.
- For hooks, verify delivery, canonical mapping, store state and the rendered pet separately; each has failed while the others passed.
- For desktop UI, verify a real Electron flow in the isolated, off-screen app, not only a browser component. Never take focus or open native dialogs in front of the user; if a check needs real focus, ask first.
- For transparent windows, test hit targets, click-through, the work area and multi-monitor/DPI behaviour when affected.
- Packaged Windows hooks need a real `node.exe`; the packaged app cannot act as a Node interpreter because the run-as-node fuse is off.
- Say what was not tested. Windows results do not cover macOS or Linux.
