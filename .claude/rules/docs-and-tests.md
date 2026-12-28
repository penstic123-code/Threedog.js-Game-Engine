---
paths:
  - "packages/engine/docs/**"
  - "packages/engine/tests/**"
  - "**/*.md"
---

# Docs, tests and verification

- For daily changes, use local logic tests and short transitions from known state. Reuse a matching development session. Do not automate full playthroughs unless explicitly requested. Give the user a short pending human check for relevant controls, art, sound, difficulty, pacing, first-time discovery and natural completion. Never claim a human pass from scripted evidence.

- See "Commands" and "Maintainer hard workflow rules" in `AGENTS.md` for checks and reporting.
- To learn game state read `describe.text()` (English text) for logic checks instead of screenshots; each module's fields are in `describe().<module>`. Register custom state with `engine.describe.add(name, () => ({...}))`.
- Operate Native runs with `runFrames`, `--observe`, and `capture.pixel`; operate Browser runs with the dev bridge (`npx threedog describe | step | press | state | js | errors | describe --save`), not throwaway Playwright scripts.
- Screenshots are for what only the eye can judge (wind and shadows, animation feel, UI occlusion and other visuals); logic checks use describe first; when a page errors read `.threedog/errors.log` first. Guard gameplay state with describe snapshots (`expectDescribe` / `threedog describe --save|--diff`) instead of screenshots.
- Generated docs (GAMEMAP, API.md, api/, docs/CODEMAP.md, `types/generated/`) are never edited by hand: `npm run map`.
- Code blocks in `packages/engine/docs/recipes/*.md` are checked by R13; keep them runnable. Recipe file names and numbers are referenced elsewhere: don't rename or renumber.
- Docs shipped with the package (`AI.md`, recipes) use paths relative to the package (`recipes/...`, `node_modules/threedog/docs/...`), never `packages/engine/...`.
- Tests that match text: a test and the source string it matches change in the same commit; the user-facing example content (NPC names, item names, dialogue lines, i18n zh-CN values) stays as is; developer text (warnings, `describeText`) is matched in English.
- Names in hand-written docs (paths, test names after `npm test --` or `threedog test`, commands, events, `engine.x.y`) are checked by R18; a doc that names a test keeps the test name in the same commit. Tests wait on conditions (`frames`, `__t.until`), never fixed sleeps or wall-clock pass/fail.
