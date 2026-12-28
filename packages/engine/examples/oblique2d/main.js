// @ts-check
// oblique2d: an oblique 2D example (--example oblique2d): a tile map from Tiled seen at an angle, houses and trees you walk behind, a pixel hero, a camera that follows, pixel art.
// game/style.js picks the look in one line: 'rpg' (a town at 45 degrees) or 'brawler' (a street at 20 degrees, sideways camera, parallax backdrop, Space jumps).
// Wired: start screen (Continue / Start), autosave, Esc = pause + settings. Keep, replace (engine.ui.set) or delete each.
// Look at: game/style.js, picture/tileArt.mjs (the gray placeholder art: restyle or replace it), public/levels/town.tmj and street.tmj (open them in Tiled).
// Recipes: npx threedog how "2d tile map" (recipe 01 section 14); tile maps and Tiled: recipe 16 section 13.
import { createEngine, world, grids, colliders, followRig, toast, THREE } from 'threedog';
import { characters, interactions, hud } from '@threedog/kits/rpg';
import { settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { paintTiles } from './picture/tiles.js';
import { createHero } from './picture/hero.js';
import { PRESET, STYLE } from './game/style.js';

// Keep the legacy save namespace for the original town. The street has a different level and spawn.
// 32 px tiles, one art pixel is 2 screen pixels. No lights: the tiles are drawn exactly as the atlas is (autoExposure would brighten and darken them)
const engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, lights: false, pixelSize: 2, autoExposure: false, ui: { loading: { title: 'oblique2d' }, title: { title: 'oblique2d' } }, saveKey: STYLE === 'rpg' ? 'threedog-oblique2d' : 'threedog-brawler-oblique2d' });
engine.use(world(), grids(), colliders(), characters(), hud(), interactions(presets.interactions.nearest),
  settings({ freezeWorld: true, sections: [{ id: 'graphics', omit: ['antialias'] }, 'audio', 'controls', 'language', 'saves'] }));   // pixelSize turns antialiasing off
engine.saves.autosave(0.5);   // minutes of play; the game's own state joins with engine.saves.define('game', { version: 1, save, load }), recipe 04
engine.scene.background = new THREE.Color(0x9aa2a6);

// Rows `1 / sin(pitch)` deep: a square 32 px tile then looks square on the screen. Houses, trees and shop fronts (layers with `upright`) stand up; solid ones block at their foot.
const map = await engine.grids.loadTiled('level', `/levels/${PRESET.level}`, { cell: [1, 1 / Math.sin(PRESET.pitch)] });
paintTiles(map);
// The camera comes after the map: it is given the map's extent, so the view never shows past it. The same pitch as the row depth above; lockPitch: it is a fixed angle,
// the art is drawn for it. yaw 0: looking toward -z, so the top of the screen is the far side
// Only sideways (no followDepth): the camera follows the hero's x and keeps the height and depth it started with, so the screen does not bob when you walk toward the back (a brawler's habit)
engine.cameras.add(followRig({ ...(PRESET.followDepth ? {} : { follow: { y: false, z: false } }), yaw: 0, pitch: PRESET.pitch, lockPitch: true, ground: 'none', mouseLook: false, distance: 40, pixelSnap: { pixelsPerMeter: 32, bounds: map.bounds } }));
const spawn = map.objects.find(o => o.type === 'spawn') ?? { x: 2, y: 2 };

const hero = await createHero(engine);
// The speed along the depth is `zInput` times the one across (game/style.js): the keys give a direction of at most length 1 and the mover takes a world speed, so the
// compensation is a bigger `speed` and a smaller sideways input. A drive of its own also decides about jump (the walking drive's job otherwise): Space in the brawler
const SPEED = 4.5, zIn = PRESET.zInput;
const drive = (p, input) => {
  if (p.canJump && input.pressed('jump')) p.jump();
  if (input.released('jump')) p.releaseJump();
  const m = engine.characters.moveInput(input);
  return { x: m.x / zIn, z: m.z, run: false };
};
const player = engine.players.add({ drive, body: { ...presets.player.thirdPerson, speed: SPEED * zIn, runSpeed: SPEED * zIn, radius: 0.35, canJump: PRESET.jump, model: hero.sprite, spawn: [spawn.x, 0, spawn.y] } }).character;
player.onPose(hero.pose);

// A Tiled object of type 'sign' becomes something to press E at (its text is a property of the object): a world record whose kind has the interact part
engine.world.define('sign', { parts: { interact: { label: 'Read', radius: 1.5, onUse: rec => toast(engine, String(rec.text ?? '')) } } });
map.objects.filter(o => o.type === 'sign').forEach((o, i) => engine.world.add({ id: `sign-${i}`, kind: 'sign', position: { x: o.x, y: 0, z: o.y }, text: String(o.props.text ?? '') }, { save: false }));

Object.assign(globalThis, { engine, map });   // tests, shots and the console rely on it (before start, so the dev bridge can wait)
await engine.start();      // when start returns the modules are ready
