import { Loading } from '../core/engine/Loading.js';
import * as T from 'three/webgpu';
import { Assets } from '../core/assets/Assets.js';
import { holdProtos } from '../core/assets/namedModel.js';
import { buildModel } from '../modules/content/models.js';

const firstMesh = root => root.getObjectByProperty('isMesh', true);
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(bare) {
  const e = { _hookErrors: new Set(), scene: new T.Scene(),
    time: { now: () => 0 }, gfx: { quality: { shareOf: () => 1 } },
    host: { reportSoft() {}, memoryGB: () => 4, fetch: async () => ({ status: 404 }) }, world: { rest: () => false } };
  e.loading = new Loading(e);
  const a = e.assets = new Assets(e), holder = {}, handle = holdProtos(e, holder);
  const pack = create => ({ name: 'generated', models: { block: create } });
  a.manifest(pack(bare ? () => new T.BoxGeometry() : () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial())));
  const make = () => buildModel(e, holder, { ground: false, position: new T.Vector3() }, 'block', {});
  return { e, a, holder, handle, pack, make };
}

export { fixture, firstMesh, tick };
