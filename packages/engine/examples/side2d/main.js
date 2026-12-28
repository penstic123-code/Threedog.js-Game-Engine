// @ts-check
// side2d: a side-scroller example (--example side2d): a tile map made in Tiled (public/levels/level1.tmj), a platformer hero, parallax hills, a camera that follows sideways, pixel art.
// Wired: start screen (Continue / Start), autosave, Esc = pause + settings. Keep, replace (engine.ui.set) or delete each.
// Look at: game/platformer.js (the feel), picture/tileArt.mjs (the gray placeholder art: restyle or replace it), public/levels/level1.tmj (open it in Tiled).
// Recipes: npx threedog how "2d tile map" (recipe 01 section 14); tile maps and Tiled: recipe 16 section 13.
import { createEngine, world, grids, followRig } from 'threedog';
import { characters } from '@threedog/kits/rpg';
import { settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { THREE } from 'threedog';
import { paintTiles } from './picture/tiles.js';
import { createHero } from './picture/hero.js';
import { createPlatformer, Z } from './game/platformer.js';

// 32 px tiles, one art pixel is 2 screen pixels. No lights: the tiles are drawn exactly as the atlas is (autoExposure would brighten and darken them)
const engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact }, canvas: typeof document !== 'undefined' ? typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined : undefined, lights: false, pixelSize: 2, autoExposure: false, ui: { loading: { title: 'side2d' }, title: { title: 'side2d' } }, saveKey: 'threedog-side2d' });
engine.use(world(), grids(), characters(),
  settings({ freezeWorld: true, sections: [{ id: 'graphics', omit: ['antialias'] }, 'audio', 'controls', 'language', 'saves'] }));   // pixelSize turns antialiasing off
engine.saves.autosave(0.5);   // minutes of play; the game's own state joins with engine.saves.define('game', { version: 1, save, load }), recipe 04
engine.scene.background = new THREE.Color(0x9aa2a6);

// plane 'xy': a side view, every row of the map is a height; cell 1 = one meter. The sprite's feet are the y of the hero.
const map = await engine.grids.loadTiled('level', '/levels/level1.tmj', { plane: 'xy' });
paintTiles(map);
// The camera comes after the map: it is given the map's extent, so the view never shows past it. From the side (yaw 0, pitch 0), straight on: +X is screen right.
// pixelSnap rounds the view to art pixels and decides how much of the world is shown
engine.cameras.add(followRig({ yaw: 0, pitch: 0, minPitch: 0, lockPitch: true, ground: 'none', mouseLook: false, distance: 40, pixelSnap: { pixelsPerMeter: 32, bounds: map.bounds } }));
const mark = map.objects.find(o => o.type === 'spawn') ?? { x: 2, y: 2 };

const hero = await createHero(engine);
const platformer = createPlatformer(map, mark);
// mover 'manual': the game writes the position (game/platformer.js); the engine keeps saving it and the camera follows
const player = engine.players.add({ drive: platformer.control, body: { mover: 'manual', faceMode: 'manual', model: hero.sprite, spawn: [mark.x, mark.y, Z] } }).character;
player.onPose(() => hero.pose(platformer.state));

Object.assign(globalThis, { engine, map, platformer });   // tests, shots and the console rely on it (before start, so the dev bridge can wait)
await engine.start();      // when start returns the modules are ready
