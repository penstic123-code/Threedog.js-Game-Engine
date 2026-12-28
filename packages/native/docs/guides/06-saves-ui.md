# 06 · Saves, Session & WebView2 HUD

## Static vs Runtime Inspect
- **Static (`--schema`):** `npx threedog-native --schema services`
- **Runtime (`inspect`):** `engine.ui._overlay.stats` (queue depth, drops, focus, handler count)

## Minimal Runnable Snippet
```js
import { createEngine } from 'threedog-native';
import { join } from 'node:path';

const engine = createEngine({
  headless: true, width: 640, height: 360,
  state: { files: false, restart: false },
  quality: { preset: 'low', rt: false },
});
let score = 0;
engine.saves.define('progress', {
  initial: () => ({ score: 0 }),
  save: () => ({ score }),
  load: d => { score = d?.score ?? 0; },
});
await engine.start();
engine.ui.load(join(import.meta.dirname, 'hud.html'));
engine.ui.send({ type: 'hud:score', score: 42 });
await engine.dispose();
```

## Opt-Out / Exit Path
- Headless batch/render scripts do not boot WebView2 unless `engine.ui.load(...)` or a visible UI part is opened.
- Custom HTML HUDs can call `engine.ui.load(path)` directly and bypass built-in `uiHost.html` templates.

## Common Errors
- `native-ui-fn`: Function UI parts/templates cannot cross into WebView2; pass `{ module: './ui/myPart.js' }` instead.
- `save-initial-required`: Every `saves.define(...)` registered after `engine.start()` must include `initial: () => ...`.
- Pre-ready message flood: `NativeUI` caps queued sends at `maxPending` (default `256`, drop-oldest) and clears handlers on `dispose()`.
