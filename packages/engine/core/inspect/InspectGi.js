// engine.dev.inspect.gi() / npx threedog inspect gi: how good the GI is at the current camera, said in numbers rather than guessed from a picture.
// From one camera it draws two clay lighting frames: one with the current settings, one with every engine.gfx.gi volume hidden (= the baseline: sky
// environment map + sun, three alone); then a world-normal frame and a world-position frame, and compares them pixel by pixel (linear, before tone mapping
// and post, AO on neither side):
//   Indoor contrast: floor and wall pixels with something overhead, luminance p90 / p10. Reported, not judged: the baseline's contrast comes from the
//   direction changes of an environment map no wall blocks, so neither more nor less says right or wrong.
//   Ceiling blotches: the mean relative residual of a quadric fit over the ceiling pixels within 0.3 m (world, on the same plane) of each ceiling pixel, on the indirect-only
//   frames (ceilingBlotch.js: the curvature of the light's own falloff is not a blotch, the roughness of a probe read is; pixels too coarse or too grazing to resolve 0.3 m are
//   rejected and counted, so the same ceiling reads alike from below and from the side); ✗ when worse than 1.25 x the baseline (unroofed skylight, flat) + 0.01.
//   The line sits between correct light (baseline 0.000, a baked box room 0.001, the inn lobby with beams 0.005) and probe-cell faults (a trilinear kink over the ceiling 0.016, a
//   visibility step 0.052); a mean dilutes one small patch by its share of the view (a 0.4 m patch reads 0.003-0.010), so this finds faults spread over the ceiling.
//   Wall foot against the same wall: each wall-foot sample (a wall pixel less than 0.2 m above the floor) is paired with the points 0.5, 1.0 and 1.5 m straight above it on
//   that same wall (wallFoot.js: same plane to 2 cm, same facing, else the pair is void: furniture, a doorway or another wall in the way); the line reports the median and p90 of
//   foot / above indirect luminance and the number of pairs, a `!` line (report only, not a ✗) when the median is more than 1.1 x the baseline's. It is a pointer to look at, not a verdict: light leaking under
//   a wall brightens its foot, but so does correct bounced light from a lit floor; a path-traced reference (native gi-room-check) says which. Only indirect light is measured
//   (both frames hide the direct lights: sun, point, spot): with direct light on, one or two sun patches on a wall foot would measure where the sun falls, not the light under test
//   (in an inn hall 2 sun patches among 28 wall-foot samples made 70% of the mean).
//   Uncovered room: the share of indoor pixels that have something overhead but lie in no resident brick (auto-laid or from a volume); ✗ above a quarter,
//   with a suggestion: the room object (fit) and a box.
// "Something overhead" is one ray per pixel from the surface upwards (CPU, a few thousand, a one-off tool cost, not per frame).
import * as THREE from 'three/webgpu';
import { vec4, normalWorld, positionWorld } from 'three/tsl';
import { borrowRenderer, readPixels } from '../../render/backend.js';
import { ceilingBlotch, lum } from './ceilingBlotch.js';
import { pixelProjector, wallFootPairs, wallFootRatio } from './wallFoot.js';

// The pixel grid read back, and one ray every STRIDE pixels (48 x 27 samples: the rays are the cost, the pixels are not). The grid is fine because the ceiling blotch fits over a
// fixed 0.3 m on the ceiling (ceilingBlotch.js): at 96 x 54 the pixels of a hall's ceiling are 0.3 m and more apart, and 98% of them were too coarse to measure.
const W = 384, H = 216, STRIDE = 8;
const UNCOVERED = 0.25;             // this share of indoor surface in no volume: looks like a room without one
const pct = (xs, p) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const r2 = x => Number.isFinite(x) ? Math.round(x * 100) / 100 : null;
const foot = f => f ? { median: r2(f.median), p90: r2(f.p90), pairs: f.pairs } : null;
const r3 = x => Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null;

/** @param {any} e @returns {Promise<{ ok: boolean, text: string, data: any }>} */
export async function inspectGi(e) {
  const r = e.renderer, scene = e.scene, cam = e.camera;
  if (!r) return { ok: false, text: '✗ gi: no renderer (headless without a canvas)', data: null };
  // The GI window follows the camera in the frame hook; a camera moved since then would be measured against the old ring indices (a 6x wrong reading in one diagnosis).
  // Not stepped here: advancing time is the caller's (engine.dev.step), a check that moves the world by itself is not a check.
  const sync = e.gfx.gi.windowSync();
  if (sync.unavailable) return { ok: false, text: `gi: not measured. ${sync.unavailable}`, data: { unavailable: sync.unavailable } };
  if (!sync.synced) return { ok: false, text: `✗ gi: not measured, ${sync.why}`, data: { notSynced: sync.why } };
  const rt = new THREE.RenderTarget(W, H, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
  const clay = new THREE.MeshStandardMaterial({ color: 0xb3b3b3, roughness: 1, metalness: 0 });
  const nrm = new THREE.NodeMaterial(); nrm.outputNode = vec4(normalWorld, 1);
  const pos = new THREE.NodeMaterial(); pos.outputNode = vec4(positionWorld, 1);
  const lights = e.gfx.gi?.lights() ?? [];
  const shot = async (mat, hide) => {
    for (const l of hide) l.visible = false;
    try {
      borrowRenderer(r, () => {
        scene.background = null; scene.backgroundNode = null; scene.fog = null; scene.fogNode = null; scene.overrideMaterial = mat;
        r.toneMapping = THREE.NoToneMapping; r.setMRT(null); r.setClearColor(0x000000, 0); r.autoClear = true;
        r.setRenderTarget(rt); r.render(scene, cam);
      }, { scene, camera: cam });
    } finally { for (const l of hide) l.visible = true; }
    return (await readPixels(r, rt)).data;   // top row first, rows packed, on every backend (the four pictures index alike)
  };
  // direct lights (the ceiling blotch and the wall foot measure indirect light only, see the top of the file): ambient, hemisphere, light probes and the GI's own lights are not
  const direct = [];
  scene.traverseVisible(o => { const l = /** @type {any} */ (o); if (l.isLight && !l.isAmbientLight && !l.isHemisphereLight && !l.isLightProbe && !lights.includes(l)) direct.push(l); });
  let A, B, N, P, IA, IB;
  try {
    cam.updateMatrixWorld();
    A = await shot(clay, []); B = lights.length ? await shot(clay, lights) : A; N = await shot(nrm, []); P = await shot(pos, []);
    IA = direct.length ? await shot(clay, direct) : A; IB = direct.length ? (lights.length ? await shot(clay, [...direct, ...lights]) : IA) : B;
  } finally { rt.dispose(); clay.dispose(); nrm.dispose(); pos.dispose(); }

  const meshes = [];
  scene.traverseVisible(o => { const m = /** @type {any} */ (o); if (m.isMesh && !m.isSkinnedMesh && ![].concat(m.material).some(x => x?.transparent || x?.transmission > 0)) meshes.push(m); });
  const rc = new THREE.Raycaster(), o = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0), down = new THREE.Vector3(0, -1, 0);
  // what covers a point is a resident brick (from a volume or auto-laid, grid aligned), not the box the game gave
  const vols = (e.gfx.gi?.covers?.() ?? []).map(box => ({ box }));
  const roofed = [], roofObj = [];
  const S = { A: { in: [] }, B: { in: [] } }, feet = [];
  let uncovered = 0;
  const free = [];
  for (let y = 0; y < H; y += STRIDE) for (let x = 0; x < W; x += STRIDE) {
    const i = (y * W + x) * 4;
    if (N[i + 3] < 0.5) continue;   // nothing drawn (sky)
    const ny = N[i + 1];
    o.set(P[i], P[i + 1], P[i + 2]).addScaledVector(new THREE.Vector3(N[i], N[i + 1], N[i + 2]), 0.03);
    rc.set(o, up); rc.far = 100;
    const roof = rc.intersectObjects(meshes, false)[0];
    if (!roof) continue;
    const p = new THREE.Vector3(P[i], P[i + 1], P[i + 2]);
    roofed.push(p);
    const covered = vols.some(v => v.box.containsPoint(p));
    if (!covered) { uncovered++; free.push(p); roofObj.push(roof.object); }
    if (ny > 0.7 || Math.abs(ny) < 0.3) { S.A.in.push(lum(A, i)); S.B.in.push(lum(B, i)); }
    if (Math.abs(ny) < 0.3) {
      rc.set(o, down); rc.far = 3;
      const floor = rc.intersectObjects(meshes, false)[0];
      if (floor && floor.distance < 0.2) feet.push(i);   // a wall-foot sample, paired with the same wall above it below (wallFoot.js)
    }
  }
  // ceiling blotches on the indirect-only frames (a sun patch on the ceiling is direct light, not a probe fault), world scale (ceilingBlotch.js, the same number native
  // gi-room-check measures on a path-traced reference); one fit per side
  const blotchNow = ceilingBlotch(IA, N, P, W, H, 2), blotchBase = ceilingBlotch(IB, N, P, W, H, 2);
  // wall foot against the same wall 0.5 / 1 / 1.5 m above it, on the indirect-only frames; the same pairs for both sides
  cam.updateMatrixWorld();
  const pairs = wallFootPairs(N, P, feet, pixelProjector(cam, W, H), W);
  const m = (k, blotch, img) => ({ contrast: pct(S[k].in, 0.9) / Math.max(pct(S[k].in, 0.1), 1e-6), ceiling: blotch.value, foot: wallFootRatio(img, pairs) });
  const now = m('A', blotchNow, IA), base = m('B', blotchBase, IB), share = roofed.length ? uncovered / roofed.length : 0, ceilPx = blotchNow.pixels;
  const coveredAny = roofed.length > uncovered;
  const rows = [], bad = [];
  const row = (fail, s) => { rows.push(`${fail ? '✗' : '✓'} ${s}`); if (fail) bad.push(s); };
  let suggest = null;
  if (roofed.length && share > UNCOVERED) {
    const box = { min: [0, 1, 2].map(a => r2(pct(free.map(p => p.getComponent(a)), 0.03))), max: [0, 1, 2].map(a => r2(pct(free.map(p => p.getComponent(a)), 0.97))) };
    suggest = { box, fit: roomOf(roofObj, free, scene) };
    const fit = suggest.fit ? `fit: engine.scene.getObjectByName('${suggest.fit}')` : null;
    row(true, `${Math.round(share * 100)}% of the roofed surface in view is in no GI brick (automatic or volume; describe().render.gi.pool.auto says why: off, pending, pool full): lit without the bounce. Add engine.gfx.gi.add({ kind: 'volume', ${fit ? fit + ' ' : ''}}) ` +
      `${fit ? 'or ' : ''}box: { min: [${box.min}], max: [${box.max}] } (the surface seen; widen to the walls)`);
  } else rows.push(`  roofed surface in view: ${roofed.length ? `${Math.round((1 - share) * 100)}% inside a GI brick` : 'none (outdoors: no probes needed)'}`);
  if (coveredAny) {
    rows.push(`  indoor light ratio p90/p10: ${r2(now.contrast)} (baseline ${r2(base.contrast)}; reported, not judged)`);
    if (ceilPx) row(now.ceiling > base.ceiling * 1.25 + 0.01, `ceiling blotch: ${r3(now.ceiling)} (baseline ${r3(base.ceiling)}; measured on ${Math.round(blotchNow.coverage * 100)}% of the ceiling pixels in view, ${blotchNow.rejected} too coarse or too grazing to resolve)`);
    if (now.foot && base.foot) rows.push(`${now.foot.median > base.foot.median * 1.1 ? '!' : ' '} wall foot against the same wall above (! = brighter than 1.1 x the baseline, to look at; never fails the check): indirect light foot / 0.5-1.5 m above, median ${r2(now.foot.median)} p90 ${r2(now.foot.p90)} over ${now.foot.pairs} pairs (baseline ${r2(base.foot.median)}); a pointer, not a verdict: bounced light from a lit floor also brightens a wall foot, a path-traced reference says which`);
    else rows.push(`  wall foot: ${pairs.length} same-wall pair(s), too few to say`);
  }
  const text = [`gi at the camera: ${lights.length} volume(s) drawn, ${roofed.length} roofed sample(s) of ${(W / STRIDE) * (H / STRIDE)}`, ...rows,
    bad.length ? `Fix: ${suggest ? 'add the volume above' : 'see the ✗ lines'}; describe().render.gi.volumes for the state of each (baking, stale, ready, failed)` : ''].filter(Boolean).join('\n');
  return { ok: !bad.length, text, data: { volumes: lights.length, ceilingCoverage: r2(blotchNow.coverage), ceilingRejected: blotchNow.rejected, roofed: roofed.length, uncoveredShare: r2(share), now: { contrast: r2(now.contrast), ceiling: r3(now.ceiling), wallFoot: foot(now.foot) },
    baseline: { contrast: r2(base.contrast), ceiling: r3(base.ceiling), wallFoot: foot(base.foot) }, suggest } };
}

/** The room object to suggest for fit: from the most common roof object upwards, the first ancestor whose world bounding box holds 80% of these points (named ones only, never the scene itself) */
function roomOf(roofs, points, scene) {
  const count = new Map();
  for (const o of roofs) count.set(o, (count.get(o) ?? 0) + 1);
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const box = new THREE.Box3();
  for (let a = top; a && a !== scene; a = a.parent) {
    box.setFromObject(a).expandByScalar(0.3);
    if (points.filter(p => box.containsPoint(p)).length >= 0.8 * points.length) return a.name || null;
  }
  return null;
}
