# 08 · Observe, Dev F3 Overlay & Release Pack

## Static vs Runtime Inspect
- **Static (`--handoff --brief`):** `npx threedog-native --handoff main.mjs --brief` prints a 1-page brief (entry, static writers, invariants, unknowns, and 1 verify command).
- **Runtime (`--observe`):** `npx threedog-native main.mjs --observe obs.json --observe-steps 1,3,5 --frames 5 --pixel 640,360` captures multi-step state and same-frame opaque pixel attribution (`aliasMode="off"`).

## Minimal Runnable Snippet (Dev-Only F3 Overlay)
```js
// Dev scripts only — never import in production game code (pack.mjs rejects src/dev/*).
import { createF3Overlay } from 'threedog-native/src/dev/f3Overlay.js';

const f3 = createF3Overlay(engine, { hotkey: 'F3' });
await f3.toggle(true);
const hit = await f3.pick(640, 360);
f3.preview({ target: 'sun', prop: 'intensity', value: 4.0, space: 'scene', unit: 'lux' });
const diff = f3.copyDiff(); // structured diff only; never writes files or saves
f3.undoAll();
await f3.dispose();
```

## Release Packing
```powershell
node packages/native/tools/pack.mjs main.mjs --out dist --name MyGame --upscaler off --no-rt
```
`pack.mjs` excludes the development bridge, observe, F3 overlay and semantic search. The game's WebView2 HUD and readable source ship with the runtime. Keep personal files outside the game folder. Asset collection skips root editor settings and development notes, local environment files and editor directories. Files explicitly referenced by code can still ship. Check `app/entry.txt` and the package contents before sharing. Cross-tree relative imports can require the original directory structure.

## Common Errors
- `f3-packed-forbidden` or `pack.mjs` refusing to pack: remove any production import of `src/dev/f3Overlay.js`.
- `Stale or unbound evidence`: re-run `--observe` after editing source files so `revision` matches `--handoff`.
