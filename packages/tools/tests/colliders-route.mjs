// engine.colliders.add routes by shape: upright shapes and fields to the grid (and nowhere else), a tilted box and a ball to the solids holder (rigid attaches itself as `solids`),
// a tilted shape without a holder is a named error, and the queries join the grid's answer with the holder's (nearest hit wins). Node, a fake holder: the real one is checked on Rapier in rigid-rules.mjs.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const load = f => import(pathToFileURL(join(ENGINE, f)).href);
const { Colliders } = await load('modules/collision/Collision.js');

export const name = 'colliders add shapes route';

const flat = () => ({ control: { movement: { radius: 0.4, height: 1.8, slopeRatio: 1 } }, ground: { height: () => 0, has: () => true, water: () => -Infinity, slope: () => 0 }, events: { traceSize: 0 } });
const code = fn => { try { fn(); return null; } catch (e) { return e.code ?? e.message; } };

export async function run({ check }) {
  const col = new Colliders(flat()), got = [];
  const v0 = col.version;
  const h = [
    col.add({ shape: 'circle', position: [5, 0, 0], radius: 1 }),
    col.add({ shape: 'box', position: [10, 0, 0], size: [2, 3, 4], rotation: 0.3 }),
    col.add({ shape: 'segment', position: [0, 0, 5], to: [4, 0, 5] }),
    col.add({ shape: 'field', fn: (x, z) => x > 20 && x < 22, bounds: { minX: 20, maxX: 22, minZ: -5, maxZ: 5 } }),
  ];
  check('circle, upright box, segment and field are grid records: each handle has remove()', h.every(x => typeof x.remove === 'function') && col._circles.size === 1 && col._boxes.size === 2 && col._blocked.length === 1 && col.version > v0);
  check('the box size is [x, y, z]: half sizes are kept', [...col._boxes].some(b => b.hw === 1 && b.hd === 2 && b.h === 3));
  check('the grid half answers walkable: the circle and the field stop', !col.walkable([5, 0, 0]) && !col.walkable([21, 0, 0]) && col.walkable([15, 0, 0]));

  check('a tilted box without a holder is a named error that says what to install', /rigid/.test(String(code(() => col.add({ shape: 'box', position: [0, 1, 0], size: [1, 1, 1], rotation: [0, 0, 0.4] })) ?? '')) || code(() => col.add({ shape: 'box', position: [0, 1, 0], size: [1, 1, 1], rotation: [0, 0, 0.4] })) === 'collision-misuse');
  check('a ball without a holder is the same error', code(() => col.add({ shape: 'ball', position: [0, 1, 0], radius: 1 })) === 'collision-misuse');
  col.solids = {
    addSolid(o) { got.push(o); return { remove() {} }; },
    solidOverlap: (p, r) => Math.hypot(p.x - 30, p.y - 1, p.z) < 1 + r,
    solidSweep: (a, b, r) => (a.x < 30 && b.x > 30 && Math.abs(a.z) < 1 ? { point: { x: 30 - 1 - r, y: a.y, z: a.z }, normal: { x: -1, y: 0, z: 0 }, distance: 30 - 1 - r - a.x } : null),
  };
  const before = [col._circles.size, col._boxes.size];
  col.add({ shape: 'box', position: [0, 1, 0], size: [1, 1, 1], rotation: [0, 0, 0.4] });
  col.add({ shape: 'ball', position: [3, 1, 0], radius: 0.5 });
  check('a tilted box and a ball go to the holder, and the grid gains nothing', got.length === 2 && got[0].rotation.length === 3 && got[1].radius === 0.5 && before[0] === col._circles.size && before[1] === col._boxes.size);
  check('a layer on a tilted shape is refused when it is not a name', code(() => col.add({ shape: 'box', position: [0, 1, 0], size: [1, 1, 1], rotation: [0, 0, 0.4], layer: 3 })) === 'collision-misuse');

  check('overlap joins both halves: the circle (grid) and the ball at x 30 (holder)', col.overlap([5, 0.5, 0]) && col.overlap([30, 1, 0]) && !col.overlap([15, 1, 0]));
  const hit = col.sweep([0, 1, 0], [40, 1, 0], { radius: 0.3 });
  check('sweep: the first of grid and holder along the way wins (circle at x 5, not the ball at x 30)', hit && Math.abs(hit.distance - (5 - 1 - 0.3)) < 0.05 && hit.normal.x < -0.99, JSON.stringify(hit));
  const far = col.sweep([12, 1, 8], [40, 1, 8], { radius: 0.3 });
  check('sweep: clear along a line nothing crosses', far === null);
  const onlyHolder = col.sweep([20, 1, 0], [40, 1, 0], { radius: 0.3 });
  check('sweep: beyond the grid things the holder answers', onlyHolder && onlyHolder.distance > 8 && onlyHolder.distance < 10, JSON.stringify(onlyHolder));

  check('a shape name that is not one, and a position as the only argument, are named errors', code(() => col.add({ shape: 'torus' })) === 'collision-misuse' && code(() => col.add(1, 2, 3)) === 'collision-misuse');
  for (const x of h) { x.remove(); x.remove(); }
  check('remove() twice is safe and empties the grid', col._circles.size === 0 && col._boxes.size === 0 && col._blocked.length === 0);
}
