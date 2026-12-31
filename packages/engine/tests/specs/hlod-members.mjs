// CPU ownership checks. D2 in c.mjs covers actual GPU proxies.
import * as T from 'three/webgpu';
import { StandInTable } from '../../core/stream/standInTable.js';
import { isHeldFar } from '../../render/occlusion.js';
import { hlod } from '../../modules/hlod/index.js';
import { patchMaterial } from '../../render/patches.js';
import { hasDrawNodes, sharedDraw } from '../../render/staticGeometry.js';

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
    const custom = new T.MeshBasicNodeMaterial();
    custom.positionNode = {};   // opaque to the merge, never compiled in this fixture
    const unit = new T.Matrix4(), authored = mesh(), stock = mesh();
    authored.material = custom;
    e.assets.farParts = async () => ({ parts: [authored, stock].map(p => ({
      geometry: p.geometry, material: p.material, matrix: unit })), release() {} });
    const placed = table.add({ matrix: new T.Matrix4().makeTranslation(3, 0, 0), model: 'two',
      object: () => b, resident: () => 'built' });
    await pass(); await pass(); await pass();
    const installed = [...h.stand.cells.values()].find(s => s.covered.includes(placed.member));
    const loose = installed.proxy.find(p => p.material === custom);
    check('an explicit far part keeps its local vertex space while its stock sibling merges',
      isHeldFar(b) && loose?.geometry === authored.geometry && loose.matrix.elements[12] === 3 &&
      installed.proxy.some(p => p.material === stock.material && p.geometry !== stock.geometry));
    placed.remove(); await pass(); await pass();
    scene.add(authored);
    const customHandle = h.add(authored); await customHandle.whenReady; h.update();
    check('a node shader is not baked to world space', !customHandle.cells.length && !isHeldFar(authored));
    customHandle.remove();
    const patched = patchMaterial(mesh().material, [{ name: 'tint', slot: 'color', tsl: ctx => ctx.color }]);
    check('engine-managed slots still allow batching but do not certify a retained image',
      sharedDraw(patched) && hasDrawNodes(patched));
    Object.defineProperty(patched, 'maskNode', { get() { throw Error('unexpected read'); } });
    check('a custom mask on a patched material still owns its draw', !sharedDraw(patched));
    const wavy = mesh();
    patchMaterial(wavy.material, [{ name: 'local', slot: 'position', tsl: ctx => ctx.position.mul(2) }]);
    scene.add(wavy);
    const moving = h.add(wavy); await moving.whenReady; h.update();
    check('local vertex patches stay on originals even without a shadow patch', !moving.cells.length && !isHeldFar(wavy));
    moving.remove();
    for (const family of ['Basic', 'Lambert', 'Phong', 'Standard', 'Physical']) {
      const classic = new T['Mesh' + family + 'Material']();
      const twin = new T['Mesh' + family + 'NodeMaterial']();
      check('ordinary ' + family + ' material can share a draw', sharedDraw(classic));
      const missing = Object.keys(twin).filter(k => k.endsWith('Node') && twin[k] === null).filter(k => {
        Object.defineProperty(classic, k, { configurable: true, get() { throw Error('unexpected read of ' + k); } });
        const allowed = sharedDraw(classic);
        delete classic[k];
        return allowed;
      });
      check('classic ' + family + ' node slots are guarded', !missing.length, missing.join(', '));
    }
    const root = new T.Group(), lod = mesh();
    a.name = 'tree'; lod.name = 'tree_LOD1'; root.add(a, lod); scene.add(root);
    const old = h.add(root); await old.whenReady;
    let drops = 0; old.cells[0].proxy[0].geometry.addEventListener('dispose', () => drops++);
    old.remove();
    const current = h.add(root); await current.whenReady; old.remove();
    check('a retired handle cannot restore the LOD or dispose twice', a.userData.hlod && !lod.visible && drops === 1);
    current.remove();
    const copies = new T.Group();
    const house = x => {
      const branch = new T.Group(), wall = mesh(), low = mesh();
      branch.position.x = x;
      wall.name = 'building'; low.name = 'building_LOD1';
      branch.add(wall, low); copies.add(branch);
      return { branch, wall, low };
    };
    const left = house(2), right = house(4);
    const manual = new T.LOD(), firstLevel = mesh();
    firstLevel.name = 'tower_LOD1'; manual.autoUpdate = false;
    manual.addLevel(firstLevel, 0); manual.addLevel(mesh(), 8);
    copies.add(manual); scene.add(copies);
    const pair = h.add(copies); await pair.whenReady; h.update();
    const cell = pair.cells[0];
    check('a manual LOD keeps all levels', firstLevel.visible && !firstLevel.userData.hlod);
    check('each repeated building has its own far geometry', cell.far && cell.proxy.length === 2 &&
      [left,right].every(x => !x.low.visible && cell.proxy.some(p => p.material === x.low.material)));
    const original = left.low.material;
    left.wall.material.visible = false; h.update();
    check('a disabled material cannot reappear in an authored substitute', !cell.far);
    left.wall.material.visible = true;
    left.low.material = new T.MeshBasicMaterial(); h.update();
    check('a replaced substitute cannot keep stale geometry on screen', !cell.far && !isHeldFar(right.wall));
    left.low.material = original; h.update();
    check('restoring the material re-enables the proxy', cell.far);
    const normal = left.low.geometry.attributes.normal;
    left.low.geometry.setAttribute('normal', normal.clone()); h.update();
    check('a replacement attribute on an authored low part releases the original', !cell.far && !isHeldFar(left.wall));
    left.low.geometry.setAttribute('normal', normal); h.update();
    check('restoring the low part resumes the existing proxy', cell.far);
    copies.remove(left.branch); h.update();
    check('detaching a branch releases the whole cell', !cell.far && !isHeldFar(left.wall));
    copies.add(left.branch); h.update();
    check('reattaching the same branch can resume', cell.far);
    const overlap = h.add(copies); await overlap.whenReady;
    pair.remove(); overlap.remove();
    check('unregister restores every authored copy', left.low.visible && right.low.visible && firstLevel.visible && !isHeldFar(left.wall));
    const ambiguous = new T.Group();
    ambiguous.add(left.wall, right.wall, left.low, right.low); scene.add(ambiguous);
    const fallback = h.add(ambiguous); await fallback.whenReady; h.update();
    check('ambiguous siblings retain both originals in the merge', fallback.cells[0].far &&
      [left, right].every(x => fallback.cells[0].proxy.some(p => p.material === x.wall.material)));
    fallback.remove();
    const explicit = h.add(firstLevel); await explicit.whenReady;
    check('passing a manual level directly does not take ownership', firstLevel.visible && !explicit.cells.length);
    explicit.remove();
    const single = mesh(); scene.add(single);
    const plain = h.add(single); await plain.whenReady; h.update();
    const mat = single.material, geo = single.geometry;
    single.material = new T.MeshBasicMaterial(); h.update();
    check('material replacement releases an ordinary mesh', !plain.cells[0].far && !isHeldFar(single));
    single.material = mat; h.update();
    check('an unchanged source can return to its proxy', plain.cells[0].far);
    single.geometry = new T.SphereGeometry(); h.update();
    check('geometry replacement releases an ordinary mesh', !plain.cells[0].far);
    single.geometry = geo; h.update();
    check('restoring geometry re-enables the proxy', plain.cells[0].far);
    single.layers.set(3); h.update();
    check('a manual layer edit exits the far proxy', !plain.cells[0].far && single.layers.mask === 8);
    single.layers.set(0); h.update();
    check('the default layer returns to the proxy', plain.cells[0].far);
    single.scale.x = -1; single.updateMatrixWorld(); h.update();
    check('a mirrored transform releases the original', !plain.cells[0].far);
    single.scale.x = 1; single.updateMatrixWorld(); h.update();
    check('the original transform can be reused', plain.cells[0].far);
    mat.map = new T.Texture(); mat.alphaTest = .5;
    const uv = geo.attributes.uv;
    uv.setX(0, 2); uv.needsUpdate = true; h.update();
    check('changed alpha cutout UVs release the baked copy', !plain.cells[0].far && !isHeldFar(single));
    plain.remove();
    const rebuilt = h.add(single); await rebuilt.whenReady; h.update();
    check('a rebuilt cutout is eligible with the current UVs', rebuilt.cells[0].far && rebuilt.cells[0].proxy[0].geometry.attributes.uv.getX(0) === 2);
    const pending = mesh(), before = pending.material; scene.add(pending);
    const queued = h.add(pending);
    pending.material = new T.MeshBasicMaterial();
    await queued.whenReady;
    pending.material = before; h.update();
    check('a merge job may not publish a different material under the initial identity',
      !queued.cells[0].far || queued.cells[0].proxy[0].material === before);
    geo.attributes.position.needsUpdate = true; h.update();
    check('in-place geometry edits invalidate the baked copy', !rebuilt.cells[0].far);
    mod.dispose();
    check('dispose releases every original', !isHeldFar(single) && !single.userData.hlod);
  },
}];
