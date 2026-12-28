// @ts-check
// __NAME__: zero-L3 blank start (--blank) on threedog/core with an unlit flat render profile.
// No starter picture/, no content/, and no L3 gameplay presets: build custom rules and visuals directly.
// Engine choices and active modules: GAMEMAP.md
// Check one capability: npx threedog how --card input
import { createEngine, fixedRig } from 'threedog/core';

const engine = createEngine({
  canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined,
  renderProfile: 'unlit-flat',
  ui: { loading: { title: '__NAME__' }, title: false },
  saveKey: '__NAME__',
});

engine.cameras.add(fixedRig({ position: [0, 8, 14], lookAt: [0, 0, 0] }));
engine.saves.autosave(0.5);

Object.assign(globalThis, { engine });
await engine.start();
