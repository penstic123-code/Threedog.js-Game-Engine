// Runner page for recipe 01's sections (tests/specs/recipe-01.mjs sends each game block here as text, imports already turned into __mod calls).
// Each block runs on a fresh #view canvas and builds its own engine, as a game's main.js does; the section's check block then runs through the bridge's own script path.
import * as THREE from 'three';
import * as TD from '../../index.js';
import * as KITS from '@threedog/kits';
import * as KITS_RPG from '@threedog/kits/rpg';
import * as KITS_OW from '@threedog/kits/open-world';
import * as KITS_PHOTO from '@threedog/kits/photo';
import * as KITS_PRESETS from '@threedog/kits/presets';

const base = { ui: { loading: false }, urlState: false, pixelRatio: 1, adaptiveResolution: false };
let n = 0, made = null;
// createEngine as the blocks see it: same function, but the runner keeps the engine and gives each block its own save space
const createEngine = (o = {}) => (made = TD.createEngine({ ...base, saveKey: `test-recipe-01-${++n}`, ...o }));
const MODS = { three: THREE, threedog: { ...TD, createEngine }, 'threedog/core': { ...TD, createEngine }, '@threedog/kits': KITS, '@threedog/kits/rpg': KITS_RPG, '@threedog/kits/open-world': KITS_OW, '@threedog/kits/photo': KITS_PHOTO, '@threedog/kits/presets': KITS_PRESETS };
const mod = name => { if (!(name in MODS)) throw new Error(`recipe 01 block imports '${name}', which the runner does not provide (add it to MODS)`); return MODS[name]; };
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const host = window.engine = TD.createEngine({ canvas: document.getElementById('host'), ...base, saveKey: 'test-recipe-01' });
await host.start();
host.dev.halt();

/** Run one game block; window.engine is then that block's engine. Returns { ok, error } */
window.runGame = async code => {
  made?.dispose();
  document.getElementById('view')?.remove();
  document.body.appendChild(Object.assign(document.createElement('canvas'), { id: 'view', width: 160, height: 120 }));
  try {
    await new AsyncFunction('__mod', `{\n${code}\n}`)(mod);
    if (!made?.ready) throw new Error('the block did not start an engine');
    if (window.engine !== made) throw new Error('the block did not put its engine on window: threedog js could not reach it');
    made.dev.halt();
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err?.stack ?? err) }; }
};
