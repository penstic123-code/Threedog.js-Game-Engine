// Page for tests/specs/asset-lod.mjs: a model with levels as a plain THREE.LOD, switched by the renderer itself, and what must stay on the full model.
// The fixture box stands in for its own levels; each level has its own url, so the page can see whether a level was downloaded at all.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { createEngine, world, hlod, colliders, threePatches } from '../../index.js';
import { content } from '@threedog/kits/rpg';

const gpu = location.search.includes('r=gpu'), canvas = document.getElementById('view');
const renderer = gpu ? new TG.WebGPURenderer({ canvas, antialias: false, forceWebGL: true }) : new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
const engine = window.engine = createEngine({ renderer, pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, saveKey: 'test-lod' });
engine.use(world(), content(), hlod({ level: false }), colliders());
engine.scene.add(new THREE.AmbientLight(0xffffff, 2));
// vite inlines the small fixture as a data: url, so each role gets its own blob url of the same bytes, and fetch is watched to see which were asked for
const bytes = await (await fetch(new URL('../fixtures/box-meshopt.glb', import.meta.url).href)).blob();
const [full, level1, level2, plain] = [0, 1, 2, 3].map(() => URL.createObjectURL(bytes));
const fetched = new Set(), realFetch = window.fetch;
window.fetch = (u, o) => { fetched.add(String(u?.url ?? u)); return realFetch(u, o); };
engine.assets.manifest({ name: 'lod-test', models: { tower: { url: full, lods: [level1, level2] }, plain } });
await engine.start();

const frames = async n => { for (let i = 0; i < n; i++) await new Promise(r => requestAnimationFrame(r)); };
const levelsSeen = () => [level1, level2].filter(u => fetched.has(u)).length;
const lowOf = l => { const out = []; for (const v of l.levels.slice(1)) v.object.traverse(m => { if (m.isMesh) out.push(m); }); return out; };
const fullOf = l => { const out = []; l.levels[0].object.traverse(m => { if (m.isMesh) out.push(m); }); return out; };
// this ray meets the box on the diagonal of a face, so two triangles of one mesh answer at one distance: that is plain three.js. Answered twice means the same triangle of the same mesh again
const ownHits = l => { const h = new THREE.Raycaster(new THREE.Vector3(0, 0, 50), new THREE.Vector3(0, 0, -1)).intersectObject(l, true); return { hits: h.length, faces: h.map(x => x.faceIndex), twice: h.length - new Set(h.map(x => x.object.uuid + ':' + x.faceIndex)).size, low: h.filter(x => x.object.userData.lodLevel).length, objects: h.map(x => x.object) }; };
const lookFrom = async (l, d) => { engine.camera.position.set(0, 0, d); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld(); await frames(3); return l.getCurrentLevel(); };

// D2 5b specs (c.mjs): a model whose files really differ in size: the full one 12500 triangles, its two levels 2420 and 320 (what `assets optimize --lod` writes), as .glb blobs
window.d2Heavy = async () => {
  const glb = geo => new Promise((res, rej) => new GLTFExporter().parse(new THREE.Mesh(geo, new THREE.MeshStandardMaterial()), r => res(URL.createObjectURL(new Blob([r]))), rej, { binary: true }));
  const [hi, mid, lo] = await Promise.all([24, 10, 3].map(d => glb(new THREE.IcosahedronGeometry(0.5, d))));
  engine.assets.manifest({ name: 'd2-heavy', models: { d2heavy: { url: hi, lods: [mid, lo] } } });
};

window.lodRun = async () => {
  const r = {};
  await engine.assets.model('tower');
  r.levelsAfterModel = levelsSeen();

  const t = await engine.assets.lod('tower');
  engine.add(t);
  r.isLod = t.isLOD; r.levels = t.levels.length; r.defaults = t.levels.map(l => l.distance); r.levelsAfterLod = levelsSeen();
  // D2 test 8: the merged far stand-in takes the level the default table picks at its distance (assetLod.farParts), same table as the LOD object above
  {
    const tris = g => (g.index?.count ?? g.attributes.position.count) / 3, of = o => { let n = 0; o.traverse(m => { if (m.isMesh) n += tris(m.geometry); }); return n; };
    const [, d1, d2] = r.defaults, got = {};
    for (const [k, at] of Object.entries({ near: d1 * 0.9, mid: d1 * 1.1, far: d2 * 1.1 })) {
      const f = await engine.assets.farParts('tower', at);
      got[k] = { level: f.level, tris: f.parts.reduce((n, p) => n + tris(p.geometry), 0), mat: f.parts.every(p => p.material === fullOf(t)[0].material) };
      f.release();
    }
    r.farParts = { got, expect: t.levels.map(l => of(l.object)) };
  }
  r.sameMaterial = lowOf(t).every(m => m.material === fullOf(t)[0].material);
  r.near = await lookFrom(t, 2);
  // WebGPU's shadow pass calls update with the shadow camera: a far camera that is not the view must not move the level
  const shadowCam = new THREE.OrthographicCamera(); shadowCam.position.set(0, 0, 2000); shadowCam.updateMatrixWorld();
  t.update(shadowCam); r.afterShadowCamera = t.getCurrentLevel();
  r.far = await lookFrom(t, 500);

  // far away level 0 is not drawn, and rays must still answer with it. Hidden by layer, not visible and not a field, the same way hlod does it
  const own = await engine.assets.lod('tower', { distances: [5, 9], hysteresis: 0 });
  r.own = own.levels.map(l => l.distance);
  // the level follows the size on screen, not metres: the same spot through a 10° lens shows the model about five times larger, so it takes a finer level
  {
    const cam = engine.camera, fov = cam.fov;
    own.position.set(0, 0, 0); own.updateMatrixWorld();
    cam.position.set(0, 0, 7); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
    const at = f => { cam.fov = f; cam.updateProjectionMatrix(); own.update(cam); return own.getCurrentLevel(); };
    r.lens = { wide: at(60), narrow: at(10) };
    cam.fov = fov; cam.updateProjectionMatrix();
  }
  // split screen: the level goes by the nearest render camera, so a second camera beside the model gives it the finest level though the main one is far
  {
    const cam = engine.camera, real = engine.cameras.renderCameras, second = new THREE.PerspectiveCamera(cam.fov, 1, 0.1, 2000);
    cam.position.set(0, 0, 500); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
    second.position.set(0, 0, 2); second.lookAt(0, 0, 0); second.updateMatrixWorld();
    own.update(cam); const alone = own.getCurrentLevel();
    engine.cameras.renderCameras = () => [cam, second];
    own.update(cam); r.split = { alone, both: own.getCurrentLevel() };
    engine.cameras.renderCameras = real;
  }
  r.statics = engine.rays.addStatic(t) && { full: fullOf(t).every(m => engine.rays.statics.has(m)), low: lowOf(t).some(m => engine.rays.statics.has(m)) };
  r.far0 = { drawn: fullOf(t).some(m => m.layers.test(engine.camera.layers)), visible: t.levels[0].object.visible, field: 'rayVisible' in t.levels[0].object.userData };
  const hit = engine.rays.cast({ x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: -1 });
  r.rayHitsFull = !!hit && fullOf(t).includes(hit.object);
  const { objects: mine, ...ownRay } = ownHits(t);
  r.ownRay = { ...ownRay, full: mine.every(o => fullOf(t).includes(o)) };

  // a copy taken far off keeps all of it: a far mask carried over with nobody to restore it would draw nothing when near
  const builds = t.levels.map(({ object }) => engine.assets._instances.get(object).load);
  const counts = builds.map(load => load.users);
  const copy = t.clone();
  engine.remove(t);
  r.cloneHeld = copy.levels.every(({ object }, i) =>
    engine.assets._instances.get(object)?.load === builds[i] && builds[i].users === counts[i]);
  engine.add(copy); engine.rays.addStatic(copy);
  await lookFrom(copy, 500);
  const copyRay = engine.rays.cast({ x: 0, y: 0, z: 50 }, { x: 0, y: 0, z: -1 });
  const copyOwn = ownHits(copy);
  r.clone = { far: copy.getCurrentLevel(), farDrawn: fullOf(copy).some(m => m.layers.test(engine.camera.layers)), rayFull: fullOf(copy).includes(copyRay?.object), ownFull: copyOwn.hits > 0 && !copyOwn.twice && copyOwn.objects.every(o => fullOf(copy).includes(o)) };

  // a layer the game enables while far stands, and near the model is drawn with its old mask back
  fullOf(copy)[0].layers.enable(4);
  r.nearAgain = await lookFrom(copy, 2);
  r.backMask = fullOf(copy)[0].layers.mask;
  fullOf(copy)[0].layers.disable(4);
  const { objects: _, ...nearOwn } = ownHits(copy);
  r.nearOwn = nearOwn;
  engine.remove(copy);
  r.cloneReleased = builds.every((load, i) => load.users === counts[i] - 1);

  // batching: the same model many times under an engine content owner. Plain copies must batch (or this check proves nothing), LOD copies must not
  const copies = [], lods = [];
  for (let i = 0; i < 40; i++) {
    const p = await engine.assets.model('plain'), l = await engine.assets.lod('tower');
    p.position.set(i * 3, 0, -30); l.position.set(i * 3, 0, -60);
    engine.add(p, { owner: 'world' }); engine.add(l, { owner: 'world' }); copies.push(p); lods.push(l);
  }
  await frames(30);
  r.plainBatched = copies.filter(p => engine.gfx.batching.of(p).length).length;
  r.lodBatched = lods.filter(l => engine.gfx.batching.of(l).length).length;
  // the batch layer here can only be the far full model, never batching's doing: a level stays put, and the full model sits there exactly while a lower level shows
  r.lodLayers = lods.every(l => lowOf(l).every(m => m.layers.mask === 1) && fullOf(l).every(m => m.layers.mask === (l.getCurrentLevel() ? (1 << 31) >>> 0 : 1)));
  for (const o of [...copies, ...lods]) engine.remove(o);

  // hlod leaves a LOD object alone
  const g = new THREE.Group(), l = await engine.assets.lod('tower'), m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  g.add(l, m); engine.add(g);
  const h = engine.gfx.hlod.add(g);
  r.hlodOriginals = h.cells.flatMap(c => c.originals).map(o => o === m ? 'mesh' : 'lod');
  h.remove(); engine.remove(g);

  // one line in content: `lod` on a prop; the record stays plain data
  engine.content.load({ props: [{ id: 'lod-prop', model: 'tower', x: 0, y: 0, z: 0, lod: [5, 9], collide: 'box' }, { id: 'no-lod', model: 'tower', x: 4, y: 0, z: 0 }] });
  await frames(60);
  const rec = engine.world.records.get('lod-prop'), built = [];
  engine.scene.traverse(o => { if (o.isLOD && o.userData.name === 'tower') built.push(o); });
  r.prop = { built: built.length, distances: built[0]?.levels.map(l => l.distance), batch: built[0]?.userData.batch, record: JSON.stringify(rec) };

  // A world record with a stand-in whose full model is also hidden far off by another owner: assets.lod hides its level 0, hlod its originals, the stand-in layer
  // the whole model past the full radius. Each mesh then has two holders on the batch layer (render/occlusion.js holdFar): near -> far (stand-in) -> mid (full
  // model again, the other owner still far) must not draw the full mesh beside the far level or the proxy. The lens moves viewDistance while the camera stays
  // put, and a stream source on the records keeps both full models built the whole time
  {
    const cam = engine.camera, fov = cam.fov, ld = await engine.assets.lod('tower', { distances: [5, 9], hysteresis: 0 });
    const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()), grp = new THREE.Group(); grp.add(box);
    const standIn = { build: () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()), dispose: (rec, o) => o.removeFromParent(), radius: 1000 };
    cam.position.set(0, 0, 40); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
    engine.world.define('lod-stand', { present: { build: () => ld, dispose: () => {}, distance: 20, standIn } });
    engine.world.define('hlod-stand', { present: { build: () => grp, dispose: () => {}, distance: 20, standIn } });
    const src = engine.stream.addSource(new THREE.Vector3(0, 0, 28), { physics: false });
    engine.ops.allow(() => { engine.world.add({ id: 'lod-stand-1', kind: 'lod-stand', position: [0, 0, 28] }); engine.world.add({ id: 'hlod-stand-1', kind: 'hlod-stand', position: [0.5, 0, 28] }); });
    await frames(20);
    const h = engine.gfx.hlod.add(grp, { near: 10 }); await h.whenReady;
    const lens = async f => { cam.fov = f; cam.updateProjectionMatrix(); await frames(30); };   // hlod looks every 0.25 s
    const at = () => ({ level: ld.getCurrentLevel(), drawn: fullOf(ld).some(m => m.layers.test(cam.layers)), stand: engine.world.standIn('lod-stand-1') !== null,
      cellFar: h.cells[0]?.far, box: box.layers.test(cam.layers), boxStand: engine.world.standIn('hlod-stand-1') !== null });
    await lens(10);   // viewDistance about 2 m: level 0, full models, hlod near
    r.lodStand = { near: at() };
    await lens(150);  // about 96 m: past the full radius, stand-ins drawn, whole models hidden; the LOD freezes (its root is hidden), hlod goes far
    r.lodStand.far = at();
    await lens(50);   // 12 m: full models again, the LOD takes level 2 and hlod stays far (past 90% of its 10 m)
    r.lodStand.mid = at();
    await lens(10);
    r.lodStand.back = { ...at(), mask: fullOf(ld)[0].layers.mask, boxMask: box.layers.mask };
    cam.fov = fov; cam.updateProjectionMatrix();
    h.remove(); engine.ops.allow(() => { engine.world.remove('lod-stand-1'); engine.world.remove('hlod-stand-1'); }); src.remove();
  }

  r.noLevels = (await engine.assets.lod('plain')).levels.length;
  r.bad = await engine.assets.lod('tower', { distances: [9, 5] }).then(() => null, e => e.message);
  // last: threePatches.off is page-wide and has no way back
  threePatches.off('lod-view-camera');
  const plain = await engine.assets.lod('tower');
  r.offPlain = plain.update === THREE.LOD.prototype.update && plain.clone === THREE.LOD.prototype.clone;
  return r;
};
window.ready = true;
