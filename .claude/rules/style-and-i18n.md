---
paths:
  - "**/style/**"
  - "**/picture/**"
  - "packages/engine/render/**"
  - "packages/engine/ui/**"
  - "packages/engine/core/base/I18n.js"
---

# Styles, rendering, UI and i18n

- Hard rule 1 (`AGENTS.md`) in practice: the engine ships no art: no default look, character model, terrain drawing or generator, and no `style` option (`createEngine({ style })` throws). A game's picture lives in its own `picture/` folder (plain three.js, what `init` generates); sounds are the game's (`createEngine({ audio })`). A new picture parameter falls back to neutral gray in the engine; examples that need a value set it in their own `picture/` (e.g. `packages/engine/examples/world/picture/`; its procedural models are art in `examples/world/art/`). Picture plugins in a `plugins/` folder go through `engine.plugins`; never add a second loader.
- Never hard-code player-facing text in the engine: it goes through i18n (`e.i18n.t('key')`, strings added with `e.i18n.set`). Developer-facing text (console warnings, errors, `describe` output) is English. R12 checks that strings from `STRINGS` tables are not shown to players directly; don't touch its `SINK_*` patterns.
- Never rename an I18n key. Only developer text may be edited; both the zh-CN and en player-facing tables stay. `check.mjs` finds keys by the `'module.n':` form appearing once in each table; keep that format.
- The default locale follows the player's browser (Chinese browser -> Chinese, otherwise English); a game may set it explicitly with `createEngine({ locale })`.
- Pure WebGPURenderer + TSL (WebGL2 fallback via TSL; Native D3D12 via `HLSLNodeBuilder`): backend differences are read in `render/backend.js`; the engine's shared shader numbers exist once in `render/fxNumbers.js`; where a patch's code goes is the one table `render/slots.js`; an effect unsupported on a backend must fail loudly at start naming itself, never silently draw nothing.
- Shader code goes in as named patches via `applyEffects` (`render/patches.js`). A patch declares needs / conflicts / shadow / cacheKey (see the header of `render/patches.js`); post effects are named entries in `engine.gfx.post` slots (R26 enforces both and warns on `material.clone()` without `copyPatches`).
