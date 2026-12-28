// CPU ownership checks. D2 in c.mjs covers actual GPU proxies.
import * as T from 'three/webgpu';
import { StandInTable } from '../../core/stream/standInTable.js';
import { isHeldFar } from '../../render/occlusion.js';
import { hlod } from '../../modules/hlod/index.js';

export const specs = [{
  name: '[guard] HLOD: only represented members yield to the installed proxy, removed handles stay retired',
  url: '/tests/threads/',
  notRealWebGPU: 'Deterministic CPU merge queue',
  async run({ check }) {
    const stream = { cellSize: 32, unloadFactor: 1.25 }, table = stream.standIns = new StandInTable(stream);
    const scene = new T.Scene(), camera = new T.PerspectiveCamera(50);
    table.near = 10; camera.position.z = 100;
    const e = { camera, scene, stream, i18n: { set() {} }, add: o => scene.add(o),
      gfx: { occlusion: { watch: () => ({ remove() {} }) }, batching: { refresh() {} } },
      jobs: { add: fn => Promise.resolve().then(() => { const it = fn(); if (it?.next) for (const step of it) void step; }) },
      events: { on: () => ({ remove() {} }), emit() {} }, assets: { entries: new Map(), builder: () => false } };
    const mod = hlod({ level: false }), h = mod.install(e, { track: x => x });
    const mesh = () => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
    const a = mesh(), b = mesh();
    const member = (o, made) => table.add({ matrix: new T.Matrix4(), object: () => o, resident: () => 'built', made });
    const first = member(a, () => [mesh()]);
    const pass = async () => { table.mark([{ x: 1, z: 1, reach: r => r }], 500); h.update(); await new Promise(resolve => setImmediate(resolve)); };
    await pass(); await pass();
    let built = false;
    const next = member(b, () => built ? [mesh()] : []);
    h.update();
    check('while merging, the new member stays drawn', isHeldFar(a) && !isHeldFar(b));
    await pass(); await pass();
    check('empty proxy parts do not hide a member', isHeldFar(a) && !isHeldFar(b));
    first.remove(); await pass(); await pass();
    check('an empty cell has no far hold', !isHeldFar(a) && !isHeldFar(b) && !h.stand.stats().far);
    built = true; next.changed(); await pass(); await pass();
    check('the new proxy takes over when ready', isHeldFar(b));
    next.remove(); await pass(); await pass();
    const root = new T.Group(), lod = mesh();
    a.name = 'tree'; lod.name = 'tree_LOD1'; root.add(a, lod); scene.add(root);
    const old = h.add(root); await old.whenReady;
    let drops = 0; old.cells[0].proxy[0].geometry.addEventListener('dispose', () => drops++);
    old.remove();
    const current = h.add(root); await current.whenReady; old.remove();
    check('a retired handle cannot restore the LOD or dispose twice', a.userData.hlod && !lod.visible && drops === 1);
    current.remove(); mod.dispose();
  },
}];
