// @ts-check
// Smoke and dust (engine particles, `lit: true`: the scene's lights, the sun included, colour each particle): the chimney's smoke, a thin wisp over the two lobby oil lamps,
// and dust floating in the lobby, which is what makes the sunbeam visible. Rates are per second and lifetimes in seconds, so the look does not depend on the frame rate.
import { THREE } from 'threedog';
import { LAMPS } from './lamp-table.js';

/** @param {any} engine @param {THREE.Object3D} root */
export function addSmokeAndDust(engine, root) {
  const fx = engine.gfx.particles;
  fx.define('smoke', { max: 160, lifetime: [4, 7], speed: [0.4, 0.8], direction: [0, 1, 0], spread: 0.3, area: 0.5, gravity: 0.08, drag: 0.25, wind: 0.6,
    size: [[0, 0.3], [1, 1.6]], color: 0x8a8580, opacity: [[0, 0], [0.12, 0.3], [1, 0]], lit: true });
  fx.define('lampSmoke', { max: 40, lifetime: [2, 3.5], speed: [0.05, 0.1], direction: [0, 1, 0], spread: 0.2, area: 0.004, gravity: 0.02, drag: 0.3, wind: 0.3,
    size: [[0, 0.015], [1, 0.12]], color: 0x77726e, opacity: [[0, 0], [0.2, 0.18], [1, 0]], lit: true });
  fx.define('dust', { max: 260, lifetime: [14, 22], speed: [0.005, 0.03], direction: [0.2, 0.05, 0.1], spread: Math.PI, area: [4, 1.3, 3], gravity: 0, drag: 0.2,
    size: 0.012, color: 0xd8d0c0, opacity: [[0, 0], [0.1, 0.5], [0.9, 0.5], [1, 0]], blending: 'additive', lit: true });
  const at = (/** @type {string} */ name, /** @type {number[]} */ p) => { const o = new THREE.Object3D(); o.name = name; o.position.set(p[0], p[1], p[2]); root.add(o); return o; };
  const handles = [
    fx.attach('smoke', at('emitter.chimney', [6.2, 9.6, -8.05]), { rate: 10 }),
    // the lobby's two oil lamps (a wick lamp smokes a little at its chimney top)
    ...LAMPS.filter(l => l.kind === 'oil' && l.at[2] < 0).map(l => fx.attach('lampSmoke', at(`emitter.${l.name}`, [l.at[0], l.at[1] + 0.2, l.at[2]]), { rate: 3 })),
    // dust over the lobby floor, spread through the room (x 1-9, y 0.7-3.3, z -6 to 0)
    fx.attach('dust', at('emitter.lobby_dust', [5, 2.0, -3]), { rate: 14 }),
  ];
  return { remove() { for (const h of handles) h.remove(); } };
}
