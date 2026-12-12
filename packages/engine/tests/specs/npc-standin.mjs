// [guard] NPC mid-distance layer (modules/world/standIns.js, present({ standIn }) of modules/characters/NPC.js): an NPC beyond its full-model radius
// is still drawn as a cheap stand-in out to its picture radius, measured by viewDistance from the render camera (a zoom lens brings far ones in);
// at the edge where it appears its dither weight starts at "all discarded", so it fades in by distance instead of popping; near ones keep the full
// model and its near simulation, and the simulation radius does not grow with the picture radius.
export const specs = [
  {
    name: '[guard] NPC stand-ins: 100 m away has a stand-in, appears faded by distance, a zoom lens reaches farther, full model near, sim radius unchanged (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, cam = engine.camera;
        // a far plane past the NPC picture radius (720 m): this world's own view range is shorter, and the far plane caps stand-ins (it clips real metres)
        const farMine = engine.view.manual('far'); cam.far = 3000; cam.updateProjectionMatrix();
        engine.dev.step(1);   // let the follow camera settle on the still player
        const c = new T.Vector3().setFromMatrixPosition(cam.matrixWorld), y = P.position.y;
        const lens = () => Math.tan(cam.fov * Math.PI / 360) / (cam.zoom * Math.tan(25 * Math.PI / 180));
        const put = (id, d) => { const at = { x: c.x + d, y, z: c.z }; engine.characters.npcs.add({ id, name: id, position: at, schedule: [{ at: '00:00', position: at }] }); };
        const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
        const lodOf = obj => { let v = null; obj?.traverse(m => { if (m.isMesh && !v) v = m.userData.lod?.clone(); }); return v; };
        const out = {};
        // 1. open ground, 100 m from the camera: no full model (beyond the 60 m build radius), but a stand-in; still far-simulated
        put('sd-100', 100);
        engine.dev.step(0.6);
        out.mid = { full: W.view('sd-100') !== null, stand: W.standIn('sd-100') !== null, near: W._s.isNear('sd-100') };
        // 2. where it appears: just inside the creation distance its near-level dither weight is nearly 1 (almost every pixel discarded), well inside it is 0.
        // userData.lod is in real metres from the camera (the shader measures plain distance), the picture radius over the lens factor
        const sIn = W.standIn('sd-100');
        const R = sIn ? lodOf(sIn).x : NaN, band = sIn ? lodOf(sIn).y : NaN, s = lens();
        put('sd-edge', R + band / 2 - 1);
        engine.dev.step(0.6);
        const e1 = lodOf(W.standIn('sd-edge')), vd1 = R + band / 2 - 1;
        out.edge = { R, band, level: e1?.z, center: e1?.x, weight: e1 ? smooth(e1.x - e1.y / 2, e1.x + e1.y / 2, vd1) : null };
        W.move('sd-edge', { x: c.x + R - band, y, z: c.z });
        engine.dev.step(0.1);
        const e2 = lodOf(W.standIn('sd-edge'));
        out.edge.inside = e2 ? smooth(e2.x - e2.y / 2, e2.x + e2.y / 2, R - band) : null;
        // 3. lens: 1.4 × R away is past the picture radius on this lens, inside it through a 10° lens (viewDistance, not metres)
        const d3 = Math.min(R * 1.4, cam.far * 0.9);
        put('sd-zoom', d3);
        engine.dev.step(0.6);
        out.zoom = { wide: W.standIn('sd-zoom') !== null, far: cam.far, d3, s };
        const mine = engine.view.manual('fov');
        cam.fov = 10; cam.updateProjectionMatrix();
        engine.dev.step(0.6);
        out.zoom.narrow = W.standIn('sd-zoom') !== null;
        cam.fov = 50; cam.updateProjectionMatrix(); mine.remove();
        // 4. near: 8 m from the player keeps the full model (with its dither switch at the full radius) and no stand-in, near-simulated
        engine.characters.npcs.add({ id: 'sd-near', name: 'sd-near', position: { x: P.position.x + 8, y, z: P.position.z } });
        engine.dev.step(0.6);
        out.near = { full: W.view('sd-near') !== null, stand: W.standIn('sd-near') !== null, sim: W._s.isNear('sd-near'), lod: lodOf(W.view('sd-near'))?.toArray() };
        // 5. a short far plane caps the picture radius in real metres: the outer edge of the fade band (center + band / 2) lands on the far plane, so the fade
        // has ended where the far plane cuts. Not the band center: a center on the far plane would leave the outer half of the fade cut off mid-way
        cam.far = 200; cam.updateProjectionMatrix(); engine.dev.step(0.6);
        const l5 = lodOf(W.standIn('sd-100'));
        out.capped = { at100: W.standIn('sd-100') !== null, center: l5?.x, outer: l5 ? l5.x + l5.y / 2 : null };
        cam.far = 3000; cam.updateProjectionMatrix(); farMine.remove();
        // 6. the stand-in is picture only: a save holds no trace of it
        const snap = JSON.stringify(engine.saves.collect());
        out.saved = { stand: snap.includes('standIn') || snap.includes('capsule'), hasNpc: snap.includes('sd-100') };
        return out;
      });
      check('100 m on open ground: a stand-in, no full model, not near-simulated (sim radius stays small)', r.mid.stand && !r.mid.full && !r.mid.near, JSON.stringify(r.mid));
      check('appearing: the stand-in fades toward its picture radius (near level, center R) and starts almost all discarded', r.edge.level === 0 && r.edge.center === r.edge.R && r.edge.weight > 0.8, JSON.stringify(r.edge));
      check('well inside the picture radius the stand-in is fully kept', r.edge.inside === 0, JSON.stringify(r.edge));
      check('a 10° lens brings a stand-in past the reference picture radius (viewDistance)', !r.zoom.wide && r.zoom.narrow, JSON.stringify(r.zoom));
      check('near: full model with its dither switch, no stand-in, near-simulated', r.near.full && !r.near.stand && r.near.sim && r.near.lod?.[2] === 0, JSON.stringify(r.near));
      check('a 200 m far plane: the 100 m stand-in stays, the outer edge of its fade on the far plane (the center inside it)', r.capped.at100 && Math.abs(r.capped.outer - 200) < 1e-6 && r.capped.center < 200, JSON.stringify(r.capped));
      check('a save holds the NPC record but no stand-in', r.saved.hasNpc && !r.saved.stand, JSON.stringify(r.saved));
    },
  },
  {
    // split screen: renderCameras() holds a second camera; the record takes the tier of the camera nearest to it, and its dither measures from that camera
    name: '[guard] NPC stand-ins, split screen: a second render camera next to an NPC keeps its full model drawn while the main camera sees it far off',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, cam = engine.camera, y = P.position.y;
        const at = { x: P.position.x + 30, y, z: P.position.z };
        const npc = engine.characters.npcs.add({ id: 'sc-1', name: 'sc-1', position: at, schedule: [{ at: '00:00', position: at }] });
        // a 150° lens makes the main camera see the NPC about 8 times farther than it stands: past the full radius
        const mine = engine.view.manual('fov'); cam.fov = 150; cam.updateProjectionMatrix();
        engine.dev.step(0.6);
        const drawn = () => { const o = W.view('sc-1'); let d = false; o?.traverse(m => { if (m.isMesh && m.layers.test(cam.layers)) d = true; }); return d; };
        const lodCam = () => { let v = null; W.view('sc-1')?.traverse(m => { if (m.isMesh && !v) v = m.userData.lodCamera?.clone(); }); return v; };
        const out = { alone: { built: W.view('sc-1') !== null, drawn: drawn(), stand: W.standIn('sc-1') !== null } };
        const cam2 = new T.PerspectiveCamera(50, 1, 0.1, 3000);
        cam2.position.set(at.x, y + 1.6, at.z + 5); cam2.lookAt(at.x, y + 1, at.z); cam2.updateMatrixWorld();
        const real = engine.cameras.renderCameras;
        engine.cameras.renderCameras = () => [cam, cam2];
        engine.dev.step(0.3);
        out.split = { drawn: drawn(), stand: W.standIn('sc-1') !== null, refIsCam2: lodCam()?.distanceTo(cam2.position) < 1e-6 };
        engine.cameras.renderCameras = real;
        cam.fov = 50; cam.updateProjectionMatrix(); mine.remove(); npc.remove();
        return out;
      });
      check('main camera alone (150° lens): the built full model is hidden behind its stand-in', r.alone.built && !r.alone.drawn && r.alone.stand, JSON.stringify(r.alone));
      check('a second render camera 5 m away: the full model is drawn, no stand-in, its dither measured from that camera', r.split.drawn && !r.split.stand && r.split.refIsCam2, JSON.stringify(r.split));
    },
  },
  {
    // orthographic: no distance in the picture, so each level is kept whole or dropped by the view box size against the switch; never both, never neither
    name: '[guard] NPC stand-ins, orthographic: zooming across the full radius draws exactly one of the full model and the stand-in at every step',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, y = P.position.y;
        const at = new T.Vector3(P.position.x + 8, y, P.position.z);
        const npc = engine.characters.npcs.add({ id: 'so-1', name: 'so-1', position: { x: at.x, y, z: at.z } });
        engine.dev.step(0.6);
        const cam = new T.OrthographicCamera(-10, 10, 10, -10, 0.1, 3000);
        cam.position.set(at.x, y + 5, at.z + 20); cam.lookAt(at); cam.updateMatrixWorld();
        const real = engine.cameras.renderCameras;
        engine.cameras.renderCameras = () => [cam];
        // drawn: on a layer the view draws and kept by its dither (band 0: a hard edge at lod.x, level 0 keeps nearer pixels, level 1 farther)
        const drawn = obj => { let d = false; obj?.traverse(m => { if (!m.isMesh || d || !m.layers.test(engine.camera.layers)) return; const l = m.userData.lod, c = m.userData.lodCamera;
          const dist = m.getWorldPosition(new T.Vector3()).distanceTo(c); d = !l || (l.z < 0.5 ? dist < l.x : dist > l.x); }); return d; };
        const vds = [20, 40, 55, 60, 63, 66, 70, 80, 100, 140, 100, 70, 64, 58, 40, 20], steps = [];
        for (const vd of vds) {
          cam.zoom = 10 / Math.tan(25 * Math.PI / 180) / vd; cam.updateProjectionMatrix();
          engine.dev.step(0.1);
          steps.push({ vd, full: drawn(W.view('so-1')), stand: drawn(W.standIn('so-1')) });
        }
        engine.cameras.renderCameras = real; npc.remove();
        return { steps };
      });
      const bad = r.steps.filter(s => s.full === s.stand);
      check('every zoom step draws exactly one level (never both, never neither)', bad.length === 0, JSON.stringify(bad.length ? bad : r.steps));
      check('near zoom draws the full model, far zoom the stand-in', r.steps[0].full && r.steps[9].stand, JSON.stringify(r.steps));
    },
  },
  {
    // a stand-in whose build fails is reported once and not built again every frame; registering the kind again tries once more
    name: '[guard] world stand-ins: a build that throws or returns no object (a Promise) is called and reported once, not every frame',
    url: '/?cutscene=skip',
    expectErrors: /standIn build|sf boom/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, y = P.position.y, out = { thrown: 0, promised: 0 };
        const errs = []; const orig = console.error; console.error = (...a) => { errs.push(a.join(' ')); orig.apply(console, a); };
        W.define('sf-throw', { present: { build: () => new T.Group(), standIn: { build: () => { out.thrown++; throw new Error('sf boom'); } } } });
        W.define('sf-promise', { present: { build: () => new T.Group(), standIn: { build: () => { out.promised++; return Promise.resolve(new T.Group()); } } } });
        engine.ops.allow(() => { W.add({ id: 'sf-1', kind: 'sf-throw', position: [P.position.x + 100, y, P.position.z] }); W.add({ id: 'sf-2', kind: 'sf-promise', position: [P.position.x + 100, y, P.position.z + 3] }); });
        for (let i = 0; i < 4; i++) engine.dev.step(0.6);
        out.thrownFirst = out.thrown;
        out.promiseSaid = errs.some(e => /sf-promise/.test(e) && /standIn build/.test(e));
        W.define('sf-throw', { present: { build: () => new T.Group(), standIn: { build: () => { out.thrown++; throw new Error('sf boom'); } } } });
        for (let i = 0; i < 2; i++) engine.dev.step(0.6);
        out.afterRedefine = out.thrown;
        console.error = orig;
        engine.ops.allow(() => { W.remove('sf-1'); W.remove('sf-2'); });
        return out;
      });
      check('a throwing build ran once over many frames, and once more after the kind is registered again', r.thrownFirst === 1 && r.afterRedefine === 2, JSON.stringify(r));
      check('a build returning a Promise ran once and was reported (it must return a three.js object, sync)', r.promised === 1 && r.promiseSaid, JSON.stringify(r));
    },
  },
  {
    // 读档或回滚丢掉的记录，prune 拆替身时记录已不在世界里：dispose 仍要拿到建替身时的记录；dispose 抛错时引擎补一次移出场景
    name: '[guard] world stand-ins: pruning a stand-in whose record is gone gives dispose the record it was built for, and a throwing dispose still takes it out of the scene',
    url: '/?cutscene=skip',
    expectErrors: /sd boom|standIn dispose/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, y = P.position.y, kinds = [];
        W.define('sd-ok', { present: { build: () => new T.Group(), standIn: { build: () => new T.Group(), dispose: (rec, obj) => { kinds.push(rec?.kind); obj.removeFromParent(); } } } });
        W.define('sd-throw', { present: { build: () => new T.Group(), standIn: { build: () => new T.Group(), dispose: () => { throw new Error('sd boom'); } } } });
        engine.ops.allow(() => { W.add({ id: 'sd-1', kind: 'sd-ok', position: [P.position.x + 100, y, P.position.z] }); W.add({ id: 'sd-2', kind: 'sd-throw', position: [P.position.x + 100, y, P.position.z + 3] }); });
        for (let i = 0; i < 4; i++) engine.dev.step(0.6);
        const o1 = W.standIn('sd-1'), o2 = W.standIn('sd-2');
        W.records.delete('sd-1'); W.records.delete('sd-2');   // what a load or rollback leaves: the world no longer holds them
        W._v.stand.prune();
        return { had: !!o1 && !!o2, kinds, o1Parent: !!o1?.parent, o2Parent: !!o2?.parent, left: !!W.standIn('sd-1') || !!W.standIn('sd-2') };
      });
      check('both records had a stand-in before the prune', r.had, JSON.stringify(r));
      check('dispose got the record it was built for (its kind), not undefined', r.kinds.length === 1 && r.kinds[0] === 'sd-ok', JSON.stringify(r));
      check('the stand-in whose dispose threw is out of the scene, and no entry is left', !r.o2Parent && !r.o1Parent && !r.left, JSON.stringify(r));
    },
  },
  {
    // an orthographic camera far back (isometric) shows ground far from where it stands: the scan follows the view box, not a square around the camera
    name: '[guard] world stand-ins, orthographic: the scan follows the view box (a record in view far from the camera gets one, one off to the side none)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, y = P.position.y;
        const target = new T.Vector3(P.position.x + 150, y, P.position.z);
        const a = engine.characters.npcs.add({ id: 'sk-1', name: 'sk-1', position: { x: target.x, y, z: target.z } });
        const b = engine.characters.npcs.add({ id: 'sk-2', name: 'sk-2', position: { x: target.x + 424, y, z: target.z - 424 } });
        const cam = new T.OrthographicCamera(-20, 20, 20, -20, 0.1, 3000);
        cam.position.copy(target).add(new T.Vector3(1, 0.8, 1).normalize().multiplyScalar(1500)); cam.lookAt(target); cam.updateMatrixWorld();
        const real = engine.cameras.renderCameras;
        engine.cameras.renderCameras = () => [cam];
        engine.dev.step(1.2);
        const out = { inView: W.standIn('sk-1') !== null, aside: W.standIn('sk-2') !== null, full: W.view('sk-1') !== null };
        engine.cameras.renderCameras = real; a.remove(); b.remove();
        return out;
      });
      check('a record in the view box 1.3 km from the camera has a stand-in', r.inView && !r.full, JSON.stringify(r));
      check('a record 600 m to the side of the view box has none', !r.aside, JSON.stringify(r));
    },
  },
  {
    // the dither goes into copies: a material the NPC shares with the player, other characters or a loaded asset is never patched in place
    name: '[guard] NPC stand-ins: the dither is patched into copies, the player capsule and the shared capsule material stay unpatched; teardown gives materials and layers back',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, P = engine.players.local.character, cam = engine.camera, y = P.position.y, shared = engine.characters.material;
        const meshes = o => { const out = []; o?.traverse(m => { if (m.isMesh) out.push(m); }); return out; };
        // a patch in place sets needsUpdate (a new program): the version of a material nobody gave the stand-in layer must not move
        const pm = meshes(P.root)[0]?.material, before = { player: pm?.version, shared: shared?.version };
        const at = { x: P.position.x + 30, y, z: P.position.z };
        const npc = engine.characters.npcs.add({ id: 'sm-1', name: 'sm-1', position: at, schedule: [{ at: '00:00', position: at }] });
        const mine = engine.view.manual('fov'); cam.fov = 150; cam.updateProjectionMatrix();   // past the full radius: hidden full model, stand-in drawn
        engine.dev.step(0.6);
        const full = W.view('sm-1'), fm = meshes(full);
        const out = {
          stand: W.standIn('sm-1') !== null, playerIsShared: pm === shared,
          player: pm?.version === before.player, shared: shared?.version === before.shared,
          fullCopy: fm.length > 0 && fm.every(m => m.material !== shared && m.material !== pm),
          hiddenMasks: fm.map(m => m.layers.mask),
        };
        npc.remove();
        engine.dev.step(0.1);
        out.after = { masks: fm.map(m => m.layers.mask), back: fm.every(m => m.material === shared) };
        cam.fov = 50; cam.updateProjectionMatrix(); mine.remove();
        return out;
      });
      check('the player capsule and the shared capsule material are not patched (same program version)', r.player && r.shared, JSON.stringify(r));
      check('the full model draws through a copy of the shared material while it fades, the stand-in exists', r.stand && r.fullCopy, JSON.stringify(r));
      check('the full model torn down while hidden: its layers back to the plain mask, its meshes back on the shared material', r.hiddenMasks.every(m => m !== 1) && r.after.masks.every(m => m === 1) && r.after.back, JSON.stringify(r));
    },
  },
  {
    // far simulation moves the record in steps (farEvery); the stand-in, picture only, walks between them so a far figure glides instead of hopping
    name: '[guard] NPC stand-ins: a far NPC walking moves its stand-in a little every frame, not one jump per far step',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, cam = engine.camera, y = P.position.y;
        const farMine = engine.view.manual('far'); cam.far = 3000; cam.updateProjectionMatrix();
        engine.dev.step(1);
        const c = new T.Vector3().setFromMatrixPosition(cam.matrixWorld);
        const from = { x: c.x + 100, y, z: c.z }, to = { x: c.x + 100, y, z: c.z + 80 };
        const npc = engine.characters.npcs.add({ id: 'sw-1', name: 'sw-1', position: from, schedule: [{ at: '00:00', position: to }] });
        engine.dev.step(0.6);
        const pos = [], recs = [];
        for (let i = 0; i < 300; i++) {
          engine.dev.step(1 / 60);
          const s = W.standIn('sw-1'); if (s) pos.push(s.position.clone());
          const rec = W.records.get('sw-1'); recs.push({ ...rec.position });
        }
        let maxStep = 0, recJump = 0;
        for (let i = 1; i < pos.length; i++) maxStep = Math.max(maxStep, pos[i].distanceTo(pos[i - 1]));
        for (let i = 1; i < recs.length; i++) recJump = Math.max(recJump, Math.hypot(recs[i].x - recs[i - 1].x, recs[i].z - recs[i - 1].z));
        const moved = pos.length ? pos[pos.length - 1].distanceTo(pos[0]) : 0;
        cam.far = 3000; farMine.remove(); npc.remove();
        return { frames: pos.length, moved, maxStep, recJump, near: W._s.isNear('sw-1') };
      });
      check('the record moves in far steps (the case this guards)', r.recJump > 0.3, JSON.stringify(r));
      check('the stand-in is there every frame and walks with the record', r.frames === 300 && r.moved > 1, JSON.stringify(r));
      check('no frame moves it more than a run step (about 12 m/s at 60 fps): no hop per far step', r.maxStep < 0.2, JSON.stringify(r));
    },
  },
  {
    // stand-ins are cheap: one geometry for all NPC capsules, one material per colour; describe().world says how many are drawn
    name: '[guard] NPC stand-ins are cheap: shared geometry, one material per colour, no shadow; describe().world counts them',
    url: '/?cutscene=skip',
    serial: true,   // judges by a measured time (R56)
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, P = engine.players.local.character, y = P.position.y;
        const put = (id, dz, body) => engine.characters.npcs.add({ id, name: id, position: { x: P.position.x + 100, y, z: P.position.z + dz }, ...(body && { colors: { body } }) });
        const hs = [put('sx-1', 0, '#c03030'), put('sx-2', 3, '#c03030'), put('sx-3', 6, '#3030c0')];
        engine.dev.step(0.6);
        const mesh = id => { let v = null; W.standIn(id)?.traverse(m => { if (m.isMesh && !v) v = m; }); return v; };
        const [a, b, c] = ['sx-1', 'sx-2', 'sx-3'].map(mesh);
        const out = { built: !!(a && b && c), geo: a?.geometry === b?.geometry && b?.geometry === c?.geometry, sameColour: a?.material === b?.material, otherColour: a?.material !== c?.material,
          shadow: [a, b, c].some(m => m?.castShadow), count: engine.describe().world?.standIns, scanMs: engine.describe().perf?.standInScanMs };
        hs.forEach(h => h.remove());
        engine.dev.step(0.6);
        out.geoKept = !!a?.geometry?.attributes?.position;
        return out;
      });
      check('three NPCs past the full radius: one capsule geometry, one material per colour', r.built && r.geo && r.sameColour && r.otherColour, JSON.stringify(r));
      check('stand-ins cast no shadow (a few pixels far off; a shadow map of them is cost for nothing)', r.built && !r.shadow, JSON.stringify(r));
      check('describe().world.standIns counts the drawn stand-ins', r.count >= 3, JSON.stringify(r));
      check('describe().perf.standInScanMs is the last scan\'s duration in ms (a number, scan ran)', typeof r.scanMs === 'number' && r.scanMs >= 0 && r.scanMs < 50, JSON.stringify(r));
    },
  },
  {
    // 着色副本的 GPU 资源不归 GC 管：换掉 characters.material 或销毁引擎时释放（同一个 releaseStandMaterials）
    name: '[guard] NPC stand-ins: swapping characters.material frees the old per-colour copies, and the stand-in draws with a copy of the new one',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, T = __threedogThree, P = engine.players.local.character, y = P.position.y;
        const h = engine.characters.npcs.add({ id: 'sr-1', name: 'sr-1', position: { x: P.position.x + 100, y, z: P.position.z }, colors: { body: '#c03030' } });
        engine.dev.step(0.6);
        const mesh = () => { let v = null; W.standIn('sr-1')?.traverse(m => { if (m.isMesh && !v) v = m; }); return v; };
        const own = () => { const m = mesh(); return m && (W._v.stand.map.get('sr-1')?.mats.get(m) ?? m.material); };   // the colour copy itself, under the dither copy the scan draws
        const before = own();
        let freed = 0;
        before?.addEventListener('dispose', () => freed++);
        const next = new T.MeshLambertMaterial({ color: 0x808080 });
        engine.characters.material = next;
        engine.dev.step(0.6);
        const after = own();
        const out = { built: !!before, freed, moved: !!after && after !== before && after !== next };
        h.remove();
        return out;
      });
      check('the old copy was freed once, and the stand-in moved to a copy of the new material', r.built && r.freed === 1 && r.moved, JSON.stringify(r));
    },
  },
];
