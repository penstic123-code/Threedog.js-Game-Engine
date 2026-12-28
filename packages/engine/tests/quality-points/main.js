// Quality points page (tests/specs/quality-points.mjs): one small scene in which every graphics effect of the engine is on screen, so a spec can walk every point
// of engine.gfx.quality and every switch and see the picture change. The scene lists no points: what exists is whatever the installed modules defined.
//   terrain (ground colour map)   sun shadow map (boxes)   point and spot light shadows   fog   rain   smoke particles   decals   a GI volume beside a red wall
//   a mirror ball inside a reflection probe zone   post effects: bloom (a glowing box), grain, vignette, dof, outline, ao (the engine's own)
// Pixels come from engine.gfx.renderOnce(target): the whole frame through the post chain, with no game time passing, so two frames of one state are the same picture.
import * as THREE from 'three/webgpu';
import { createEngine, particles, decals } from '../../index.js';
import { terrain, sky, weather, fog, settings } from '@threedog/kits/open-world';
import * as TSL from 'three/tsl';
import { gfxRows } from '../../modules/settings/apply.js';
import { bloom, grain, vignette, dof, outline } from '@threedog/post-effects';

const W = 320, H = 240;
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), ...(location.search.includes('device') ? {} : { pixelRatio: 1, adaptiveResolution: false }), ui: { loading: false }, saveKey: 'test-quality-points', urlState: false });
// terrain: the colour map (shading 'texture') of a fine two-grey checker, so the map's resolution (gfx.terrain) shows as how sharp the checker edges are
const checker = (x, z) => ((Math.floor(x / 0.8) + Math.floor(z / 0.8)) & 1) ? 'a' : 'b';
engine.use(settings(), terrain({ seed: 3, shading: 'texture', groundType: checker, colors: { dk: 0x3c3c3c, lt: 0x606060 }, biomeColors: { a: ['dk'], b: ['lt'] } }), sky({ time: '07:30' }), fog({ density: 0.02 }), weather({ types: { rain: { rain: 1, cloud: 0.5 } }, start: 'rain' }),
  particles({ effects: { smoke: { rate: 150, lifetime: [3, 4], size: [0.25, 0.35], color: [0xffffff, 0xeeeeee], opacity: [1, 1], area: 3, speed: [0.2, 0.6], spread: 1.5, gravity: 0 } } }), decals());
// particles: no max given, so the default follows gfx.particles (120, half of it on low); 150 a second living 3 to 4 s is some 500 live, more than the 120 of high; small and spread over 3 m, so each particle is its own spot and halving the count shows
await engine.start();
engine.dev.halt();
engine.gfx.quality.rebase({ preset: 'ultra' });   // every point at its top: the headless GPU reads as 'low', where the lowest level would be the level it already runs at

const ground = (x, z) => engine.ground.height(x, z);
const h0 = ground(0, 0);
const mat = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.9, ...o });
const box = (x, z, sx, sy, sz, m, y = ground(x, z)) => { const b = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), m); b.position.set(x, y + sy / 2, z); b.castShadow = b.receiveShadow = true; engine.scene.add(b); return b; };

// sun shadow: a tall box in the middle back
box(-1.2, -2.5, 1, 3, 1, mat(0xcccccc));
// GI: a bright red wall on the left with grey floor slab in front of it, a volume over both
box(-5, 0, 0.3, 3, 4, mat(0xcc1111)); box(-3.2, 0, 3, 0.1, 4, mat(0xbbbbbb));
// reflections: a mirror ball with a glowing coloured box behind it, inside a probe zone
const ball = new THREE.Mesh(new THREE.SphereGeometry(0.7, 32, 16), mat(0xffffff, { metalness: 1, roughness: 0.05 })); ball.position.set(-0.5, ground(-0.5, 1.5) + 0.8, 1.5); ball.castShadow = true; engine.scene.add(ball);
const glow = box(0.8, -1.5, 0.8, 0.8, 0.8, new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffaa22, emissiveIntensity: 80 }));
box(-2, -2, 1, 1, 1, mat(0x2266ff, { emissive: 0x2266ff, emissiveIntensity: 1 }));
// light shadows: a roof on the right keeps the sun off the ground under it; a point lamp and a spot stand behind slim posts, and the posts' shadows fall toward the camera on the dark ground
const roof = box(4.5, 2, 4.5, 0.2, 5, mat(0x444444), h0 + 4.6);
const lamp = new THREE.PointLight(0xffe0a0, 500, 14); lamp.position.set(3.2, h0 + 1.5, -0.3); lamp.castShadow = true; lamp.shadow.mapSize.set(128, 128);   // 128, which the low level halves to 64, its floor (core/scene/gameLights.js): a visibly coarser edge
 engine.scene.add(lamp);
for (let i = 0; i < 4; i++) box(2.4 + i * 0.55, 3.0, 0.25, 1.4, 0.25, mat(0xdddddd));   // slim posts: many shadow edges for the half-size map to move
const spot = new THREE.SpotLight(0xa0c0ff, 800, 14, 0.6, 0.4); spot.position.set(5.6, h0 + 2.0, -0.3); spot.target.position.set(5.6, h0, 4); spot.castShadow = true; spot.shadow.mapSize.set(128, 128); engine.scene.add(spot, spot.target);
for (let i = 0; i < 4; i++) box(5.0 + i * 0.5, 3.0, 0.25, 1.4, 0.25, mat(0xdddddd));
const decalGrid = [];
const placeDecals = () => { for (const h of decalGrid) h.remove?.(); decalGrid.length = 0; for (let i = 0; i < 120; i++) decalGrid.push(engine.gfx.decals.add([-3.5 + (i % 12) * 0.55, ground(0, 0), 2.5 + Math.floor(i / 12) * 0.5], { size: 0.5, color: 0x111111, lifetime: Infinity })); };
// emitters, decals
const smokeAt = new THREE.Object3D(); smokeAt.position.set(0.8, ground(0.8, 3.8), 3.8); engine.scene.add(smokeAt);
engine.gfx.particles.attach('smoke', smokeAt);
placeDecals();
// fog: dark pillars far ahead, where the fog turns them into the fog colour
for (let i = 0; i < 6; i++) box(-12 + i * 5, -34 - (i % 2) * 14, 2, 10, 2, mat(0x202020));
// environment: a chrome ball outside the probe zone, so it shows the sky's own environment map (gfx.environment)
const chrome = new THREE.Mesh(new THREE.SphereGeometry(1.1, 48, 24), mat(0xffffff, { metalness: 1, roughness: 0.02 })); chrome.position.set(-3, ground(-3, 5.5) + 1.2, 5.5); engine.scene.add(chrome);
// The overcast sky is smooth, and the sun disc is not part of the environment map, so a lower map size would change a few pixels at most. The dome gets a fine black and white
// stripe texture (an equirect canvas; the environment key holds the material's uuid, so the map is rebuilt for it): the chrome ball then reflects thin stripes, which the map's face size (gfx.environment) sharpens or blurs.
{
  const c = document.createElement('canvas'); c.width = 2048; c.height = 64; const g = c.getContext('2d');
  for (let i = 0; i < 512; i++) { g.fillStyle = i & 1 ? '#fff' : '#222'; g.fillRect(i * 4, 0, 4, 64); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.mapping = THREE.EquirectangularReflectionMapping;
  const dm = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false }); dm.colorNode = TSL.texture(t, TSL.equirectUV(TSL.positionLocal.normalize())).rgb.mul(2);
  engine.gfx.sky.dome.material = dm;
}
// probe detail: thin black and white stripes behind a flat mirror slab, both inside the probe zone: the slab shows the probe's capture of the stripes, which the face size (gfx.reflectionProbes) sharpens or blurs
const stripeTex = (() => { const c = document.createElement('canvas'); c.width = 512; c.height = 4; const g = c.getContext('2d'); for (let i = 0; i < 128; i++) { g.fillStyle = i & 1 ? '#fff' : '#000'; g.fillRect(i * 4, 0, 4, 4); } const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.magFilter = THREE.NearestFilter; return t; })();
const wall = new THREE.Mesh(new THREE.PlaneGeometry(4, 2.5), new THREE.MeshBasicMaterial({ map: stripeTex, color: new THREE.Color().setScalar(14), toneMapped: false })); wall.position.set(-0.5, h0 + 1.3, -0.4); engine.scene.add(wall);   // bright (the fixed exposure is low), so the slab's reflection of the stripes has contrast
const slab = new THREE.Mesh(new THREE.BoxGeometry(3, 0.04, 2), mat(0xffffff, { metalness: 1, roughness: 0.02 })); slab.position.set(-0.5, ground(-0.5, 2.2) + 0.1, 2.2); slab.receiveShadow = true; engine.scene.add(slab);
// GI volume and reflection probe last: they bake the scene as it is, so everything the page shows is already in what they baked
const giVolume = engine.gfx.gi.add({ kind: 'volume', box: { min: [-6, h0 - 1, -2.5], max: [-0.5, h0 + 3.5, 2.5] }, spacing: 0.5, bounce: 3 });
const refl = engine.gfx.probes.addReflection({ bounds: { min: [-2.5, h0 - 2, 0], max: [1.5, h0 + 3, 3.5] }, position: ball.position.toArray() });
// post effects: one of each the post-effects package ships, steady (the grain does not animate)
engine.gfx.post.add(bloom({ strength: 1, radius: 0.5, threshold: 1.5 })); engine.gfx.post.add(grain({ amount: 0.15, animated: false }));
engine.gfx.post.add(vignette({ strength: 0.6 })); engine.gfx.post.add(dof({ focus: 9, range: 3, falloff: 6, maxBlur: 12 }));
engine.gfx.post.add(outline());

const cam = engine.camera;
cam.fov = 60; cam.aspect = W / H; cam.near = 0.1; cam.far = 400; cam.updateProjectionMatrix();
cam.position.set(0.5, h0 + 3, 9); cam.lookAt(0, h0 + 0.8, 0); cam.updateMatrixWorld();
const rt = new THREE.RenderTarget(W, H);
const settle = async (n = 6) => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60, { describe: false }); await new Promise(requestAnimationFrame); } };
engine.gfx.post.get('autoExposure').set({ min: 0.06, max: 0.06 });   // a fixed exposure: the adapted one depends on the clock, and the switch still changes the picture (0.06 against 1)
const ae = engine.gfx.post.get('autoExposure'); ae.enabled = false; await settle(2); ae.enabled = true;   // a state that starts again starts at its goal, the pinned 0.06: the exposure that eased there from the unpinned start would still be on its way (a longer settle moves the weather on too, into thick fog)
await settle(40);
// the GI volume bakes for a while; the probe and the sky environment too
// A frame as the player sees it after a change: one frame-hook cycle with no time in it (dt 0: the rain, the smoke and the exposure stand still, so two pictures of one state are
// the same picture), where what readers apply per frame catch up (the light shadows' hold is the game-light pass of the real frame, loop.js _render, which renderOnce does not run, the GI bake, the sky's environment), then the draw through the post chain
const cycle = async () => { engine._frameHooks(0, true); engine._render(0, true); engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); };   // _render is the real frame's pre-draw work (the light shadows' hold, the sky's environment rebuild, ...), drawn to the canvas; renderOnce then draws the same state into rt, the picture that is read
// The volume's own state is the signal: 'ready' = every brick baked and no pass pending. A level change that re-lays the pool drops the bricks first (bricks 0 also reads 'ready'), so a bake is done only with bricks again
// refine 'k/K': the bounce passes are done ('ready') while the refine passes (K samples per probe, the level's precision) still run: the picture keeps changing until k = K
const giDone = () => { const i = giVolume.info(), [k, K] = i.refine.split('/'); return i.state === 'ready' && i.bricks > 0 && k === K; };
// GI switched off bakes nothing (its state stays as it was): nothing to wait for then
const giSettled = () => !engine.mod.get('gi.enabled').value() || giDone();
const bakeGi = async () => { for (let i = 0; i < 2 || i < 600 && !giDone(); i++) { engine._frameHooks(0, true); engine._render(0, true); await new Promise(requestAnimationFrame); } };   // the real frame's work with dt 0 (cycle without the readback), not dev.step: the bake needs frames, not game time (the sun, rain and smoke moving over ~450 software frames would change the picture the row compares)
await bakeGi(); await settle(20);
giVolume.refresh();   // the GI volume baked again with the scene as it stands (the first bake saw the smoke and the rain on their way)
await bakeGi();
await settle(6);
refl.bake();   // and the probe, last and with no time passing after it: a later bake (a level restore) sees the smoke where this one saw it

const read = async () => new Uint8Array(await engine.renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H));
// Work that finishes on its own after a change (the terrain's chunks built again in workers, a probe's bake, the GI's passes) is waited for: the frame is taken once a further cycle draws the same picture
// The GI is waited for by its own state, not by two equal frames: a bake pass on the software renderer takes seconds of frames and changes the picture only when it lands,
// so two equal frames say nothing about it. Without this a re-bake the light asked for (the settle after the first bake moves the sun; the weather row changes the sky)
// landed in whichever row was being read then: some 250 to 380 pixels in the GI volume, read as that row's restore failing (seen on lightShadows and autoExposure)
// The fog volume keeps e^(-dt / 0.16 s) of its history: with dt 0 a restart (a switch on, a level's grid) keeps its first single jittered sample for ever instead of settling
// to the average the base picture is. So the frame is taken after 60 draws of 1/60 s each (the volume's own history, no game time: the rain, smoke and exposure stand still)
const settleFog = async () => { for (let i = 0; i < 60; i++) { engine._render(1 / 60, true); await new Promise(requestAnimationFrame); } };
const frame = async () => {
  if (!giSettled()) await bakeGi();
  await settleFog();
  for (let i = 0; i < 3; i++) await cycle();
  let a = await read();
  for (let i = 0; i < 40; i++) { await cycle(); const b = await read(); if (changed(a, b) === 0) return b; a = b; }
  return a;
};
/** how many pixels differ by more than 6 / 255 in any channel */
const changed = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 6 || Math.abs(a[i + 1] - b[i + 1]) > 6 || Math.abs(a[i + 2] - b[i + 2]) > 6) n++; return n; };

/** a frame as a PNG data URL: what a spec writes out to look at */
const png = px => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'), im = g.createImageData(W, H); for (let y = 0; y < H; y++) im.data.set(px.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);   // rows come bottom-first on this backend: flipped only to look at
  g.putImageData(im, 0, 0); return c.toDataURL(); };
window.qualityLook = async (groups = [[]]) => {
  const shots = [];
  for (const off of groups) { for (const k of off) engine.settings.set(k, false); shots.push(png(await frame())); for (const k of off) engine.settings.reset(k); }
  return shots;
};

/** where the pixels that differ are: x0,y0..x1,y1 (to see what a restore left behind) */
const where = (a, b) => { let x0 = W, y0 = H, x1 = -1, y1 = -1; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 6 || Math.abs(a[i + 1] - b[i + 1]) > 6 || Math.abs(a[i + 2] - b[i + 2]) > 6) { const p = i >> 2, x = p % W, y = (p / W) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } return x1 < 0 ? null : [x0, y0, x1, y1]; };
// What a restore cannot bring back by itself: the decals ring buffer drops its oldest decal for good when the cap halves (gfx.decals low), so the row puts the grid again
// before it looks at the restored picture (it checks that the level is back: a cap of 128 holds the whole grid)
const refill = { decals: placeDecals };
// Rows whose level is checked by the state it sets, where the picture cannot show it. particles: what dies at the lower cap is not alive again at the higher one with no time
// passing (the picture is compared at the lower level, not at the restore). reflectionProbes: the probe's bake size 256 against 128 is no difference of 6/255 anywhere on this
// picture (measured 0 pixels even with 128 stripes in the slab's reflection: the PMREM's own filtering is wider than a face texel), so the reader is checked at the bake size it sets
// environment: the sky map's face 256 against 512 is no difference of 6/255 anywhere either (measured at most 3/255): three clamps a material's roughness at 0.0525, where the
// map's sharpest level it reads is already the 256 face's own (cubeUV mip 8.04 of 8 against 9), so 512 holds detail no surface can ask for; the reader is checked at the face size it sets
const state = { particles: { read: () => engine.gfx.particles.effects.get('smoke')?.max, pixelsLow: true }, reflectionProbes: { read: () => refl._bakedSize, pixelsLow: false },
  environment: { read: () => engine.gfx.sky._env.target.width, pixelsLow: false } };

/**
 * Walk every point: its switch off, then its lowest level, each against the picture taken just before it and then put back (the player's own path: settings.set / reset).
 * Each row has its own base, so a drift one restore leaves is named at that row and does not repeat in every row after it.
 * The rows come from the engine (the same list the settings menu draws), so an effect added later is walked without a line here.
 */
window.qualityRun = async only => {   // only: a dev aid, the names of the rows to walk (QP_ROWS in the spec)
  // each row starts from a probe baked now: the rows before it moved the scene (decals put again, terrain and sky rebuilt), which a probe baked earlier has not seen
  const fresh = async () => { refl.bake(); return frame(); };
  const S = engine.settings, q = engine.gfx.quality, out = { rows: [], points: q.list(), backend: engine.renderer.backend?.isWebGPUBackend ? 'webgpu' : 'webgl2' };
  const first = await frame(), again = await frame();
  out.noise = changed(first, again); out.pixels = W * H;
  const fog = engine.describe().fog; out.fogVolume = !!fog.volumetric; out.fogWhy = fog.why ?? [];
  out.png = png(first);
  for (const r of gfxRows(engine)) {
    if (only && !only.includes(r.name)) continue;
    const row = { name: r.name, key: r.key, switchKey: r.switchKey };
    const put = refill[r.name] ?? (() => {});
    // The rainy dawn is lit mostly by the sky. With 6/255 quantization it hides even a
    // 4x change of cascade resolution. Give this row a strong key, then release it.
    const keyLight = r.name === 'shadows' ? engine.gfx.lights.sun : null;
    const intensity = keyLight?.intensity;
    const maps = () => (keyLight.shadow.shadowNode?.lights ?? [keyLight]).map(l => l.shadow.map?.width);
    if (keyLight) { engine.view.manual('sunLight'); keyLight.intensity = 18; await frame(); }
    if (r.switchKey) {
      const base = await fresh();
      S.set(r.switchKey, false); const off = await frame(); S.reset(r.switchKey); const back = await frame();
      row.switchOff = changed(base, off); row.switchBack = changed(base, back); if (row.switchBack) row.switchBackAt = where(base, back);
    }
    if (r.key) {
      const lowest = r.levels[0], now = q.get(r.key);
      row.level = { lowest, now };
      if (lowest !== now) {
        if (r.key === 'gfx.gi') { giVolume.refresh(); await bakeGi(); }   // a bake of the scene as the earlier rows left it: the level's restore bakes it that way too
        if (r.key === 'gfx.reflectionProbes') refl.bake();
        put();   // the base is of the same placing the restore ends with: a decal put again is a new mesh, and its own picture differs a little from the first one's
        const base = await frame();
        const st = state[r.name], was = st?.read();
        if (keyLight) row.mapsWas = maps();
        const bakedAgain = async () => { if (r.key === 'gfx.gi') await bakeGi(); };   // a level that changes the probe spacing lays the pool again and bakes it from cold: a frame taken before that bake is done is of no GI at all, not of the level
        S.set(r.key, lowest); await bakedAgain(); const low = await frame();
        if (st) row.stateLow = st.read();
        if (keyLight) row.mapsLow = maps();
        S.reset(r.key); put(); await bakedAgain(); const back = await frame();
        if (keyLight) row.mapsBack = maps();
        if (st) { row.stateWas = was; row.stateBack = st.read(); row.pixelsLow = st.pixelsLow; }
        row.levelLow = changed(base, low); row.levelBack = changed(base, back); if (row.levelBack) row.levelBackAt = where(base, back);
      }
    }
    if (keyLight) { keyLight.intensity = intensity; engine.view.manual('sunLight', false); await frame(); }
    out.rows.push(row);
  }
  out.shot = engine.renderer.domElement.toDataURL?.().length;
  return out;
};
/**
 * The player's menu path at run time: every preset of the table in turn, then 'auto', then the first again (the round always ends in one state), `rounds` times, a frame drawn after each pick.
 * Returns what a leak or a fault would show: the renderer's geometry / texture counts at the end of each round (a round the same as the one before it is steady),
 * the errors the page raised, and the backend. The counts of round 0 are not compared: the first pass builds the passes each level needs once.
 */
window.presetCycle = async (rounds = 3) => {
  const errors = [], onErr = e => errors.push(String(e.message ?? e.reason ?? e)), ce = console.error;
  addEventListener('error', onErr); addEventListener('unhandledrejection', onErr); console.error = (...a) => { errors.push(a.map(String).join(' ')); ce.apply(console, a); };
  const names = [...Object.keys(engine.settings.presets), 'auto', Object.keys(engine.settings.presets)[0]], mem = () => { const m = engine.renderer.info.memory; return { geometries: m.geometries, textures: m.textures }; }, rounds_ = [];
  // the live textures by object (three's info keeps them in a WeakMap, which cannot be listed): the ones the last round holds beyond the round before
  // (a texture let go and one of the same name and size made again is a rebuild, not a leak) are named in the result, the leak's own name and size
  const info = engine.renderer.info, live = new Set(), cT = info.createTexture, dT = info.destroyTexture;
  // Preserve the allocation descriptor (including size) and the renderer's own return value.
  info.createTexture = function (...args) { const result = cT.apply(this, args); live.add(args[0]); return result; };
  info.destroyTexture = function (...args) { const result = dT.apply(this, args); live.delete(args[0]); return result; };
  const label = t => { const i = t.image ?? {}; return `${t.name || t.constructor.name} ${i.width}x${i.height}${i.depth > 1 ? 'x' + i.depth : ''}`; };
  let held = new Set(), extra = [], fewer = [];
  try {
    for (let r = 0; r < rounds; r++) {
      for (const n of names) { engine.settings.applyPreset(n); await cycle(); await cycle(); }
      await settle(30);   // what a pick builds on its own (terrain chunks, a probe's bake, the GI's pool) has finished before the count
      if (!giSettled()) await bakeGi();   // the GI's bake by its own state: a visibility pass in flight holds two scratch targets (render/probeVisibility.js, 25x5 and 75x5 here) it frees when done, which a count taken mid-pass would hold against the round
      rounds_.push(mem());
      const freed = [...held].filter(t => !live.has(t)).map(label);
      extra = [];
      for (const t of live) if (!held.has(t)) { const k = freed.indexOf(label(t)); if (k >= 0) freed.splice(k, 1); else extra.push(label(t)); }
      fewer = freed; held = new Set(live);
    }
  } finally { info.createTexture = cT; info.destroyTexture = dT; removeEventListener('error', onErr); removeEventListener('unhandledrejection', onErr); console.error = ce; engine.settings.applyPreset('auto'); }
  return { names, rounds: rounds_, extra, fewer, errors, backend: engine.renderer.backend?.isWebGPUBackend ? 'webgpu' : 'webgl2' };
};
// ?device: the engine keeps the device's own pixel ratio (a preset's renderScale share applies), so the canvas is what a player on that screen sees. lookShots picks each
// preset and copies the drawn canvas into a 2D canvas at its CSS size (the browser's own upscale), the picture the player sees, with a few sharpness readings of it
window.lookShots = async names => {
  const out = {};
  for (const n of names) {
    engine.settings.applyPreset(n); await settle(6); await cycle(); await cycle();
    engine._render(0, true);
    const src = engine.renderer.domElement, c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d'); g.drawImage(src, 0, 0, W, H);   // same task as the draw: the buffer is not cleared yet
    const d = g.getImageData(0, 0, W, H).data, L = i => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const grads = [];
    for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) { const i = (y * W + x) * 4; grads.push(Math.max(Math.abs(L(i) - L(i + 4)), Math.abs(L(i) - L(i + W * 4)))); }
    grads.sort((a, b) => a - b);
    out[n] = { buffer: [src.width, src.height], ratio: engine.renderer.getPixelRatio(), antialias: engine.settings.get('antialias'), renderScale: engine.settings.get('renderScale'),
      gradMean: +(grads.reduce((a, b) => a + b, 0) / grads.length).toFixed(2), gradP99: +grads[Math.floor(grads.length * 0.99)].toFixed(1), hardEdges: grads.filter(v => v > 40).length, png: c.toDataURL('image/png') };
  }
  return out;
};
window.qp = { bakeGi, refl, giVolume, rt, settle, frame, changed, where, png, refill };   // for the spec's QP_JS dev aid
window.ready = true;
