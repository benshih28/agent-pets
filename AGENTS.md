# Agent Pets agent instructions

The project skill is `.agents/skills/pet-skill/SKILL.md`; it says which reference to open for which kind of change. Conventions for `src/**` and `electron/**` code are in `.claude/skills/agent-pets-conventions/SKILL.md`.

- Use pnpm, not npm or npx: `pnpm lint`, `pnpm exec vue-tsc --noEmit`, `pnpm test:unit`, `pnpm exec vite build`.
- Ask the user before changing the version in `package.json`. Merging a new version into `main` publishes a release automatically.
- Do not use `pnpm build` or a packaged app as a routine check: the build stops any Agent Pets started from this folder, and a packaged app binds the same ports as the one the user is running. Use the isolated Electron scripts in `docs/dev/e2e-without-keychain.md`.
- Keep user-owned work. In `.claude/`, only `skills/` belongs to the repository; leave local settings and `worktrees/` alone unless asked. The same goes for local and global MCP configs (`.mcp.json`, `opencode.json`, `.codex/config.toml`): they are gitignored, so a diff will not show an accidental change.
