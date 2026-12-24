# UI design system

This project has a token layer and a shared primitive component set. They exist because the panel used to accumulate divergent one-off styles per feature. Use this when a change affects markup, styles or interaction; a script-only change does not need it.

Full audit and rationale: [UI-Audit-And-Redesign-Plan.zh-TW.md](../../../../docs/design/UI-Audit-And-Redesign-Plan.zh-TW.md).

## Rule: no bare hex or rgba(), no naked font-size

Every colour, font size, spacing, radius, and shadow in a component `<style>` block must be a `var(--token)` from `shared/styles/tokens.css`. A literal `#8b9cf7` or `rgba(139, 156, 247, 0.15)` in a new `.vue` file cannot follow the theme, and `pnpm check:design:strict` fails on it in CI.

If the colour/size you need does not have a token yet, add one to `tokens.css` with a name that says what it is for (comment only when the name cannot) rather than inlining a literal. Keep the token count small — reuse an existing token before adding a near-duplicate.

The floor for any user-facing text is `--font-xs` (11px). CJK glyphs lose stroke definition below that on both Windows and macOS; do not add a smaller size to "make it fit" — that is a symptom of the container being too small, not a font-size problem (see the panel-sizing note below).

## Token layers (DS-01)

- **Palette** — `--builtin-organic-*` holds the only literal colours in `src/**` (light on `:root`, dark on `:root[data-theme='dark']`), including host-fixed entries (`info-text`, `shadow`, `highlight`). `--organic-*` aliases it; a plugin theme re-points `--organic-*` inline on `<html>`. Spacing and type steps are on the 4px grid / 5-step scale.
- **Semantic** — `--color-*` (`bg`, `surface`, `surface-2`, `overlay`, `sunken`, `text`, `text-2`, `text-3`, `text-faint`, `accent`, `accent-hover`, `accent-text`, `on-accent`, `border`, `border-strong`, `scrim`, `danger`, `success`, `warn`, `info`, `focus`, `shadow`, `highlight`) and the legacy names (`--surface-*`, `--text-*`, `--accent*`, `--border-*`, `--state-*`) are derived from the palette on `:root, .panel-theme-preview`. New CSS reads `--color-*`; never write a literal colour or `color-mix(…, black|white)` — mix with `--color-shadow` / `--color-highlight` / `--color-text` instead.
- **Windows** — both windows use the same layers. `<html data-window>` is `panel` or `pet`; `data-theme` is the panel appearance in the panel window and the pet appearance in the pet window. Typography/spacing/radius aliases of the palette apply only in the panel window. The pet window's floating surfaces (`.desktop-pet`, bubbles, pill) are the palette `surface` at fixed alphas that the theme validator also checks over black and white desktops.
- **State** — the `color` column of `AGENT_STATE_PRESENTATION` (`src/utils/agent-state-presentation.ts`) is `var(--state-*)`; `--state-*` derive from the hue-checked danger/success/warn colours, `accent-text` (thinking/tool) and the muted text levels. Never pass a hex colour from TS.
- `tokens.css` is also served to plugin pages; its `--organic-*` colours read `--ap-*` first there, so the legacy names follow the user's theme. Do not delete a token documented in `docs/plugins/ux-guidelines.md`.

## Foreground/background pairs (DS-10)

`scripts/check-contrast.mjs` (and `tests/design-contrast.test.mts`) resolve `tokens.css` per context (panel light/dark, pet light/dark), follow `var()` and `color-mix()`, and judge translucent surfaces over the worse of a black and a white desktop. Add a pair there when you add a token that carries text. Plugin themes get the same guarantees from the validator's invariants (`panelThemeInvariantFailure`, spec R14).

| Foreground | Background | Min | Notes |
| --- | --- | --- | --- |
| `--organic-text`, `-secondary`, `-muted` | `--organic-bg/surface/surface-2` | 4.5 | body and helper text |
| `--organic-accent-text` | `--organic-surface` | 4.5 | accent used as text; never `--organic-accent` itself |
| `--organic-accent-contrast` | `--organic-accent-hover` | 4.5 | primary button (`Button` uses `--accent-hover` fill + `--accent-on` label; hover mixes 12% toward `--text-primary`) |
| `--organic-text-faint` | `--organic-surface` | 3 | decorative only, never text |
| `--organic-danger/success/warn-text`, `--color-info` | surface, surface-2 | 4.5 | `--text-danger/-success/-warning` |
| `--color-focus` (= accent text) | bg, surface, surface-2, surface-warm | 3 | the one focus ring (`--focus-ring-color`); `Highlight` under forced colours |
| pet bubble / pill text, quota fills, state dots | `--pet-bubble-surface`, `--organic-status-surface` over black and white | 4.5 / 3 | pet window |

State is never conveyed by colour alone: pair status dots with a text label or shape.

## Rule: reuse the primitive before writing a new element

`src/components/ui/` holds the app's only implementations of these UI patterns. Import them; do not hand-roll a competing version.

| Component | Replaces | Use for |
| --- | --- | --- |
| `Button.vue` | any `<button class="...">` with custom styling | Every clickable action. Pick `variant` by role — `primary` (section's main action), `secondary` (supporting: refresh, reset, export), `danger` (destructive: quit, remove, clear), `ghost` (icon-only chrome: header controls, inline row actions). |
| `Card.vue` | any `.xxx-card` / bordered content block | Grouping settings, stats, or list content. Default `tone="neutral"`. Reach for `accent` / `success` / `claude` / `warn` only when the card shares a real semantic identity with other UI using that colour elsewhere in the panel (sessions/streak = success, token/growth numbers = accent, Claude's own quota card = claude, a status that needs attention = warn) — colouring every card turns the panel into noise, and was walked back once already. |
| `ToggleRow.vue` | hand-written `<label class="toggle-row">` + switch markup | Every on/off setting. Takes `label`, optional `help`, `v-model` boolean. |
| `Select.vue` | any `<select>` | Every dropdown. Wraps the native `<select>` (kept native on purpose — a custom listbox would get clipped by the panel's `overflow: hidden` in this frameless window, and loses OS keyboard/typeahead behaviour) but takes over `appearance` and the closed-state chrome so both platforms render identically. |
| `ProgressTrack.vue` | any percentage bar (`quota-track`, `mood-bar`, day-activity bars, etc.) | Any 0–100 value shown as a bar. `tone` picks the fill colour family; `decorative` drops the `role="progressbar"` ARIA wiring for bars that are visual-only. |
| `ConfirmDialog.vue` | `window.confirm(...)` | Every destructive/irreversible action (remove, clear, delete). Never call `window.confirm` or `window.alert` — the native dialog steals OS focus, which the main process reads as the panel window losing focus, which hides the panel out from under the confirmation. It also renders as a different native surface on Windows vs. macOS, which is the kind of cross-platform inconsistency this whole system exists to avoid (see the platform note below). |
| `Icon.vue` | any Unicode/emoji glyph used as a UI icon | Any icon in chrome (nav, buttons, section headers). Plain text glyphs (`⌘ ◈ ✦`) render through the OS font and differ in weight/alignment between Windows and macOS, and some carry unrelated platform meaning (`⌘` is the macOS Command key — do not reuse it as a generic symbol). Add new icons as inline path data in `ICON_PATHS` (`src/components/ui/icons.ts`); keep them on the existing 16×16 grid with 1.4 stroke-width so a new icon does not look heavier or lighter than the rest. A solid-shape icon (such as `more`, the Material `more_vert` dots) goes in `FILLED_ICONS` so `Icon.vue` fills it with `currentColor` instead of stroking it. |
| `SegmentedControl.vue` | hand-written filter/choice pill rows | Labels are never cut: in a narrow panel the options wrap; only `scrollable` keeps one row, because it has buttons that show there is more. Options marked `truncate` are the exception. Capsule single-choice control: `semantics="tabs"` (default, dashboard tabs and settings navigation) or `"radio"` (filters, size, mode). `options`, `v-model`, `id-prefix`, `size`, `fill`, `scrollable`. Keyboard via `useRovingTabs`. |
| `SegmentedTabs.vue` | hand-written tab buttons | A capsule tablist with roving focus and optional count badges (the plugin area's Installed / Explore / Notifications / Advanced, and the plugin detail sections). Same capsule look and wrapping as `SegmentedControl`; arrow keys come from `useRovingTabs`. The caller renders the `role="tabpanel"` with `${idPrefix}-panel-${id}`. |
| `ActionMenu.vue` | native menus, one-off popovers | A trigger button plus an in-page menu of actions (overflow `more` menus, split install menu). Native menus would blur the window and hide the panel. It is open only while the focus is inside it, so anything that takes the focus (a click elsewhere, Tab, a dialog, a hidden panel) closes it; do not add close listeners of your own. |
| `Chip.vue` | per-feature status pills | Status/label pill that always pairs tone with an icon or text (installed, update, signature state). Prefer `Badge.vue` for counts. |
| `NumberField.vue` | `<input type="number">` | Numeric field that reports only valid values on blur/Enter, shows an inline range error and reverts. |
| `ToggleChip.vue` | per-feature icon toggles | Compact on/off chip with icon, label and state text, including an overridden (locked) state. |
| `RelativeTime.vue` | `toLocaleString` and hand-written "N minutes ago" | A `<time>` that updates on the shared clock and shows the full date on hover. |
| `Spinner.vue` | CSS-only loaders | Small inline activity ring; static under reduced motion. |

Additional primitives (all backward compatible; existing props above are unchanged):

| Component | Use for |
| --- | --- |
| `Dialog.vue` + `composables/useDialogA11y.ts` | Every modal. Props `open`, `title`, `description`, `role`, `initial-focus`, `show-close`, `size` (`sm`/`md`/`lg`, or `full` for a full-panel tool such as the theme editor); `#footer` slot; emits `close`. Provides Esc, Tab trap, initial focus, focus restore, everything outside the scrim `inert`, `aria-labelledby/describedby`. Inside the panel it teleports its scrim to an element of its own in the panel (`StatusPanel` provides `DIALOG_HOST_KEY`, see `ui/dialog-host.ts`; never an element Vue patches children of), so the scrim always covers the whole panel — header, search and tabs included — however deep the caller sits (a `position: relative` Card or a scroll frame would otherwise scope and clip it); dialogs opened from inside a dialog go there too. All open dialogs form one stack in opening order: only the last one is usable, and `inert`, Esc/Tab, `z-index` and focus restore are derived from it, and a double click never carries over from one layer to another, so a dialog never handles another one itself and a new kind of overlay must call `useDialogA11y` instead of setting `inert`. The same module keeps the focus when the focused control goes away: a disabled one gets it back once it is enabled, a removed one hands it to the item that took its place, else to the closest surviving parent. Callers do not move the focus after a delete. `ConfirmDialog` is built on it. |
| `Tabs.vue` + `TabPanel.vue` (+ `utils/tab-navigation.ts`) | Underline/pill tablists that render their own panels (the history tabs). The dashboard tabs and settings navigation are capsule `SegmentedControl`s on purpose, and the plugin area uses `SegmentedTabs`; all three share one arrow-key algorithm (`nextTabId`, reached through `useRovingTabs` for the capsules). `v-model` id, `items`, `aria-label`, `orientation` (vertical uses up/down), `variant` underline/pill, `id-prefix` shared with `TabPanel` for `aria-controls/labelledby`. Roving tabindex, Home/End. Hidden panels use the `hidden` attribute. Wrap in `<nav>` for a landmark; never put `role="tablist"` on `<nav>`. |
| `TextField.vue` | Pill-shaped text/search field with leading search icon, clear button and character counter (`v-model`, `search`, `clear-label`, `maxlength`, `error`). Use `Input.vue` for labelled form fields, `TextField` for search boxes and inline rename. |
| `Input.vue` | Every text field. `v-model`, `label`, `help`, `error` (renders `role="alert"`, sets `aria-invalid` and `aria-describedby`), `ariaLabel` when there is no visible label. Extra attrs fall through to the `<input>`. |
| `Checkbox.vue` | Selections inside forms/dialogs (`ToggleRow` stays for on/off settings). `v-model`, `label`, `help` (linked via `aria-describedby`). |
| `Badge.vue` | Plugin / DEV / status / quota chips. `tone` neutral/accent/success/warn/danger, `dot`, `count`. Always pair colour with text. |
| `Toast.vue` + `ToastHost.vue` + `composables/useToast.ts` | Transient messages. Push with `useToast().push({ tone, title, message, actionLabel, onAction, duration })`; mount `<ToastHost />` once near the app root. Danger toasts are `role="alert"`, the rest `role="status"`; max 3 visible. |
| `EmptyState.vue` | "Nothing here yet": `icon`, `title`, `description`, default slot for actions, `compact` inside Cards. |
| `Skeleton.vue` | Loading placeholder (`line` / `block` / `circle`, `lines`). Static under reduced motion; put `aria-busy="true"` on the loading region. |
| `Tooltip.vue` | Replacement for native `title=` hints: hover (300ms) + focus, `aria-describedby`, Esc closes (only the tooltip, not a surrounding dialog), clamped to the viewport. Wrap one focusable element, e.g. an icon button that explains a setting (the theme editor's "where is this colour used" hints). |

New tokens for primitives: `--hit-min` (32px minimum hit area), `--z-*` scale (the only z-index values components may use), `--leading-tight/normal/relaxed`, `--ease-standard`.

A raw `<button>`, `<select>` or `<input>` outside `ui/` is allowed only when no primitive fits (a whole clickable list row, a native `type=color` picker, a range slider, a text link inside the permission bubble). Put `<!-- raw-control: <reason> -->` on the line above it; `check:design` counts unexplained ones as `rawControls`.

## Spacing and motion tokens

Token tables and what each `check:design` field means: [docs/dev/design-tokens.md](../../../../docs/dev/design-tokens.md).

- Spacing: `--space-1`…`--space-5` (4/8/12/16/24px) plus the half steps `--space-0-5` (2px), `--space-1-5` (6px), `--space-2-5` (10px) for dense label stacks and pill padding. A margin/padding/gap px that equals any `--space-*` value must use the token (`literal-spacing`). Off-scale optical nudges (1px, 3px, 5px, 7px …) and negative margins stay literal; `check:design --verbose` lists them as `raw-spacing`. Values inside `calc()`/`max()` (the pet window's `--pet-scale` formulas) are not checked.
- Motion: every `transition` uses `--transition-fast/base/slow` (`literal-transition` fails otherwise). Keyframe durations that repeat with one meaning are tokens — `--duration-spin` (loading spinner turn), `--duration-attention` (pet-window attention pulse), `--duration-breathe` (idle/offline breathing loop) and `--duration-glance` (cursor look left/right); one-off decorative animations (sprite reactions) keep their literal and show up as `raw-motion`. Curves are `--ease-standard` and `--ease-overshoot`; a literal `cubic-bezier()` fails (`literal-easing`). Keyword easings (`ease-in-out`, `linear`) are fine.
- A duration that must match a script timer comes from the script: the permission countdown sets its width transition from `NOW_INTERVAL_MS` (`useNow.ts`); the pet reaction mark and the settings section flash set `--pet-mark-duration` / `--settings-flash-duration` inline from `REACTION_MARK_MS` / `SECTION_FLASH_MS`.
- Reduced motion: `tokens.css` zeroes every `--transition-*` and `--duration-*` under `prefers-reduced-motion` and stops all other animations with one universal rule (`tests/design-motion-tokens.test.mts` checks both). Script-driven motion reads `useReducedMotion()`.
- None of the half steps or `--duration-*`/`--ease-overshoot` are part of the plugin token table; plugin pages can see them in the shared `tokens.css` but must not rely on them.

Session state labels (`label` / `shortLabel` in `AGENT_STATE_PRESENTATION`, `src/utils/agent-state-presentation.ts`) and `SOURCE_LABELS` (Codex CLI, OpenCode Desktop, …) are deliberately **not** localized — they're the agent's technical run states and product/vendor names, not prose, and stay English in every locale. Translating them was tried and reverted, because "Thinking"/"Idle" read as inconsistent next to the untranslated tool vocabulary. Add new state copy to `AGENT_STATE_PRESENTATION` and source copy to the `label` of `AGENT_SOURCE_REGISTRY` in `types/agent.ts` (`SOURCE_LABELS` is derived from it).

## Cross-platform is the constraint, not an afterthought

This app ships for Windows, macOS and Linux (see `package.json` `build`), so a design decision has to work on all of them:

- Never rely on a plain Unicode/emoji character as a UI icon — use `Icon.vue`. Font fallback, glyph coverage, and optical weight differ by platform and there is no CSS that fixes it after the fact.
- Never use `window.confirm` / `window.alert` / `window.prompt` — the native chrome differs by platform (Windows message box vs. macOS sheet), and it steals focus in a way that breaks this app's panel specifically (see above). Use `ConfirmDialog.vue`.
- When touching window-geometry code (`electron/main/panel-geometry.ts`, `electron/pet-window-mode.ts`), verify against both platforms' `workArea` semantics — macOS excludes the menu bar and Dock, Windows excludes the taskbar, and they are not the same shape.
- CJK text and Latin text do not share font metrics; do not assume a string's rendered width or vertical alignment is portable across `zh-TW` / `en-US` without checking both.

## Panel size belongs to the user

The dashboard and Settings share one persisted, user-chosen size (minimum 360×420); switching views never resizes the window. Only the setup wizard and Project MCP overlays raise the minimum while open, through `PANEL_SIZES` and `panelResizeRequest()`, and release it on close. Other content scrolls inside the current bounds instead of calling `resizePanel()`. If a view structurally needs more room, raise it with the user, because that changes the sizing strategy.

## Layer rules (Liquid Glass)

See [liquid-glass.md](liquid-glass.md) for the full material/motion contract. The short version relevant to the primitives above: `--surface-panel` + `--surface-blur` belong on the outer glass container only (`.status-panel`, `ConfirmDialog`'s scrim). Everything inside — cards, rows, buttons — uses a flat `--surface-raised` tint, never a second `backdrop-filter`. Glass-on-glass is a repeated regression, not a style preference.

## What the design checks report

- `pnpm check:contrast` checks the token foreground/background pairs in light and dark themes.
- `pnpm check:design:strict` fails on any finding: undefined `var(--x)`, literal colours outside the palette source `--builtin-organic-*`, sub-11px font sizes, literal `blur()`, spacing px equal to a `--space-*` value, literal `transition` durations and `cubic-bezier()`, text-glyph icons, and untranslated template text. For a colour, add a palette entry or derive it from `--color-*`.
- Report-only counts (`--verbose` lists them): `unused`, `rawControls`, `rawSpacing`, `rawMotion`. Keep `unused` and `rawControls` at 0; CI does not fail on them. Tokens promised to plugin pages in `docs/plugins/ux-guidelines.md` count as used.

## When you're done

- Run the checks in [build-environment.md](build-environment.md) that match the change; `check:design:strict` and `check:contrast` cover literals, small font sizes and contrast.
- Leave surfaces the task did not ask about as they are, and keep the pet's existing visual personality.
- Look at the result in the isolated, off-screen app in light and dark themes.
- A new interactive element is reachable by keyboard with a visible `:focus-visible`, and does not nest a `<button>` inside another `<button>`: the browser closes the outer tag early, which breaks both. Use `role="button"` + `tabindex="0"` + `keydown` handling on a container that must hold other buttons.
