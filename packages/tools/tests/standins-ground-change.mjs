// stream.standIns.groundChanged: a terrain edit marks stale the cells whose members read the ground in place(), and only those. Why a test: a far proxy merged before
// a dig keeps drawing buildings at the old ground height until something else changes the cell.
// 不许绕开: the real StandInTable on a stub stream; the ground:change wiring is one line in hlod/index.js and rides the same call.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

export const name = 'standIns.groundChanged: cells with a ground-reading member go stale, others stay';

export async function run({ check }) {
  const { THREE } = await import('threedog');
  const { StandInTable } = await import(pathToFileURL(join(ENGINE, 'core', 'stream', 'standInTable.js')).href);
  const stream = { cellSize: 100, _dirty: false };
  const T = new StandInTable(stream);
  const at = (x, z) => new THREE.Matrix4().makeTranslation(x, 0, z);
  const base = { model: 'rock', resident: () => 'built' };
  T.add({ ...base, matrix: at(50, 50), place: m => m });          // cell 0,0 reads the ground
  T.add({ ...base, matrix: at(250, 50) });                        // cell 2,0 stands where its matrix says
  T.add({ ...base, matrix: at(450, 50), place: m => m });         // cell 4,0 reads the ground, far from the edit
  const v = k => T.cells.get(k).version;
  const before = [v('0,0'), v('2,0'), v('4,0')];
  stream._dirty = false;
  T.groundChanged({ x0: 10, z0: 10, x1: 290, z1: 90 });
  check('cell with place() inside the box is stale', v('0,0') > before[0]);
  check('cell without place() inside the box is left alone', v('2,0') === before[1]);
  check('cell with place() outside the box is left alone', v('4,0') === before[2]);
  check('the stream is told to look again', stream._dirty === true);
}
