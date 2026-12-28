// Check the actual merged walls, not a second copy of the room dimensions.
import { Raycaster, Vector3 } from 'three';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

export const name = 'styletest room: closed shell, glazed window and open door';

export async function run({ check }) {
  const { room } = await import(pathToFileURL(join(ENGINE, 'examples/styletest/models.js')).href);
  const model = room();
  model.updateMatrixWorld(true);
  const hits = (x, y) => new Raycaster(new Vector3(x, y, 5), new Vector3(0, 0, -1), 0, 3).intersectObject(model).map(hit => hit.object);
  try {
    check('window base, lintel and eaves block incoming light', [[-1.5, 0.35], [-1.5, 2.3], [0, 3.14]].every(([x, y]) => hits(x, y).some(m => m.castShadow)));
    const panes = hits(-1.5, 1.1);
    check('only glass occupies the window', panes.length > 0 && panes.every(m => !m.castShadow && m.material.transparent));
    check('doorway stays open up to its header', !hits(1.9, 2.3).length && hits(1.9, 2.45).some(m => m.castShadow));
  } finally {
    model.traverse(m => m.geometry?.dispose());
  }
}
