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

## Mouse and keyboard
For a window with a first-person reticle, mark the interactive HTML controls with `data-threedog-hit`. Direct composition passes clicks outside their visible rectangles to the game. Hide the controls with `hidden` or `display:none` while playing. Removing every marked node restores alpha hit testing. CSS pointer-events alone cannot change host routing. Avoid writing identical DOM attributes each tick. See [window composition](../../README.md#directcomposition-矩形点击区域).

In a dev session, inspect `ui.status` before taking a screenshot. A static marked menu should have `direct` and `directBoxes` enabled with no increase in `maskWaits` or `captures`. Explicit image reads still request a capture. A slow alpha mask can cancel the pending press. Once the capture catches up, the default window path attempts to reattach the page. Text fields keep keyboard focus. Confirm foreground keyboard control and switching apps on a real window.

## Opt-Out / Exit Path
- Headless batch/render scripts do not boot WebView2 unless `engine.ui.load(...)` or a visible UI part is opened.
- Custom HTML HUDs can call `engine.ui.load(path)` directly and bypass built-in `uiHost.html` templates.

## Common Errors
- `native-ui-fn`: Function UI parts/templates cannot cross into WebView2; pass `{ module: './ui/myPart.js' }` instead.
- `save-initial-required`: Every `saves.define(...)` registered after `engine.start()` must include `initial: () => ...`.
- Pre-ready message flood: `NativeUI` caps queued sends at `maxPending` (default `256`, drop-oldest) and clears handlers on `dispose()`.
