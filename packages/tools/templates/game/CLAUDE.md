# Notes for this game

__GAMEPLAY_NOTE__

**Three rules.** 1. Name everything (`engine.describe()`, `explain module <name>`).
2. One owner per thing: `add` returns a handle (`h.remove()` undoes it; not `engine.add`, `world.add`); `define` names a kind; `input.bind` sets keys.
3. Shared values/services have one owner (`engine.mod`, `provides`).

## Already here
Run CLI via `npx threedog <cmd>` (project-local).
**Before writing a system:** use the engine row below, or run `npx threedog how "<task>"` first (English or Chinese; prints the section, `--read <name>` for one option).
`npx threedog check` may print reminders (`!` lines) when code duplicates an engine system: switch to the named engine API (`// hint-off(kind)` only when hand-rolled on purpose). Fix all `✗` lines.
Wired in `main.js`: start screen, autosave, Esc pause and quality settings (keep, replace or delete). Full table: `node_modules/threedog/docs/AI.md`.
__DEFAULT_LAYER__

## The loop
1. Run: `npx threedog play` (`--stop` ends) for AI; `npx threedog dev` for humans; MCP: `npx threedog mcp`.
2. Look: `npx threedog shot` (`--play` past title), `engine.describe()` for state. Add new views to `shots.json`; `npx threedog hub` shows all.
3. Fix: errors carry `code`, `fix` and docs (`.threedog/errors.log`); fix root cause once. Custom `engine` handles: `declare module` (recipe 14).
4. Symptom -> tool (`npx threedog`): undrawn mesh `scene --hidden`; blocked op/quest `explain op|quest <id>`; placed object `pick x,y` + `content set`; low FPS `inspect perf`.
5. After changes: `npx threedog map`, `npx threedog check`, `npx threedog test <name>`.
Subagents: run `npx threedog how` first, recipes 60 + 62, clean `check`. Taking over: STATUS.md, then DESIGN.md.

## Before you call it done
Done = plays and looks per DESIGN.md: `npx threedog shot --play` beside reference (recipe 60); restyle placeholder `picture/` via recipe 62 (bloom/AO/grading: `@threedog/post-effects`); test weighted logic, cover end states with scenarios, lock invariants with `npx threedog expect`.

## Working rules
- Clear request: build it, no confirmation round. Ask only when a choice changes the outcome or overrides DESIGN.md; if visuals are unspecified, ask for references/style. Log unasked picks in DESIGN.md "(picked, not asked)".
- Thin slice first; stop at DESIGN.md "Done for this version". List affected files first; minimal complete code, delete replaced paths.
- Keep save safety, input checks and requested behavior. Tag known-limit shortcuts `// shortcut: <limit>, <when to upgrade>`.
- Report only verified facts; never claim a picture is "close to reference". Check third-party licenses. Update only stale records. Reply in user's language.

## Picture and content
Plain three.js in `picture/`, one file per job (recipe 62 §0); `npx threedog lib list` for saved effects. __PICTURE_ROUTE__
Shape is code, placement is data (`content/`): never recreate saved entities at startup. Gameplay: `game/`, one createX(engine) per system wired in `main.js`.

<!-- "Working rules" adapt principles from the ponytail skill (github.com/DietrichGebert/ponytail, MIT). -->
