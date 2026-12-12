// @ts-check
// The picture of the interior-light demo: wiring only. Each part writes plain three.js; the room's exposure and ambient are one engine area.
import { AMBIENT, EXPOSURE, TONE_MAPPING } from './palette.js';
import { createLights } from './lights.js';
import { createMaterials } from './materials.js';
import { createSky } from './sky.js';

/**
 * Returns { mat, sun, hemi, addLamp, area }. area: the engine area that is the room (engine.gfx.areas.add), its `weight` is how far the camera is inside it.
 * @param {any} engine
 * @param {Parameters<typeof createLights>[1] & { room: { min: number[], max: number[] }, leak: boolean }} o
 */
export function createPicture(engine, { room, leak, ...o }) {
  engine.renderer.toneMapping = TONE_MAPPING;
  const sky = createSky(engine), lights = createLights(engine, o), { mat } = createMaterials();
  // the outdoor ambient is the base: the game's own values on the scene's environment and on its hemisphere light. Walls stop neither, so inside the room the area turns the
  // ambient down (one factor on both) and the bounce does the fill; the exposure compensation lifts the room the way an eye adapting to it does (on top of the auto exposure's own meter)
  engine.scene.environmentIntensity = AMBIENT.outside.env;
  lights.hemi.intensity = AMBIENT.outside.hemi;
  engine.gfx.areas.scale(lights.hemi);
  const area = engine.gfx.areas.add({ name: 'room', box: room, blend: EXPOSURE.blend, exposure: { compensation: EXPOSURE[o.night ? 'night' : 'day'].inside }, ambient: leak ? 1 : AMBIENT.inside });
  // onRender, not onFrame: onFrame runs before the sky module, so it would read last frame's signals
  engine.onRender(() => { sky.update(engine.gfx.uniforms); lights.update(engine.gfx.uniforms); });
  return { mat, sun: lights.sun, hemi: lights.hemi, addLamp: lights.addLamp, area };
}
