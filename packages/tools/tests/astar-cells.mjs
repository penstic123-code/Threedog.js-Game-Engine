// Grid A* (astar.js) judges a cell by "is there a point in it a walker can stand on", not by its centre: a doorway narrower than a cell is
// found wherever the cell grid happens to fall on it. A wall across z = 0 with a 1.2 m door (a walker of radius 0.4 fits through the middle 0.4 m of it),
// the door moved in steps of 0.2 m over a whole cell: every position has a path, and the path goes through the door.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const { findPath, findPathSteps, defaultStep } = await import(pathToFileURL(join(ENGINE, 'modules/characters/astar.js')).href);

export const name = 'astar cells: a door narrower than a cell is found at every position of the cell grid';

export async function run({ check }) {
  const radius = 0.4, step = defaultStep(radius);
  const wall = door => (x, z) => !(Math.abs(z) < 0.5 && Math.abs(x - door) > 0.2 + 1e-6);   // standable: not inside the wall, except through the door's free middle
  const lost = [], missed = [];
  for (let k = 0; k <= 8; k++) {
    const door = k * 0.2, p = findPath(wall(door), 0.3, -6, 0.3, 6, { radius, maxNodes: 4000 });
    if (!p) { lost.push(door.toFixed(1)); continue; }
    // the path may only cross the wall line inside the door: sample each leg where it cuts z = 0
    for (let i = 1; i < p.length; i++) {
      const a = p[i - 1], b = p[i];
      if ((a.z < 0) === (b.z < 0)) continue;
      const x = a.x + (b.x - a.x) * (0 - a.z) / (b.z - a.z);
      if (Math.abs(x - door) > 0.2 + 1e-5) missed.push(`${door.toFixed(1)}:${x.toFixed(2)}`);
    }
  }
  check(`a 1.2 m door (cell ${step} m) at 9 positions across one cell: a path every time`, lost.length === 0, `no path with the door at ${lost.join(', ')}`);
  check('... and each path crosses the wall line inside the door', missed.length === 0, missed.join(', '));
  check('open ground still answers the straight line', (() => { const p = findPath(() => true, 0, 0, 10, 0, { radius, maxNodes: 1000 }); return p?.length === 2; })());

  // a slice stays within its budget where thin fences cut the cells: every improved edge retries the line check from each standable point of the next cell
  {
    // fences along x every 3 m, 60 m long, each with a gap at one end, alternating: standable on both sides of every fence, a long way round
    const fenced = (x, z) => { const row = Math.round(z / 3); return !(Math.abs(z - row * 3) < 0.05 && row % 2 !== 0 && Math.abs(x - (row % 4 === 1 ? 29 : -29)) > 1.5 && row > -10 && row < 10); };
    let calls = 0, worst = 0, slices = 0;
    const g = findPathSteps((x, z) => { calls++; return fenced(x, z); }, -25, -28, 25, 28, { radius, maxNodes: 200000 });
    for (let r; !(r = g.next()).done; slices++) { worst = Math.max(worst, calls); calls = 0; }
    check(`a fence-heavy field: no slice makes more than 700 walkable() calls (worst of ${slices + 1}: ${worst})`, worst <= 700, `worst slice ${worst} calls`);
  }
}
