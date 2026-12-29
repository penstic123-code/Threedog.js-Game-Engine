// engine.dev.inspect.seen(target): picture facts about one object, read off three.js without pixels, so an AI can state "the hero is on screen",
// "nothing covers the chest", "the tree casts a shadow on the ground", "the torch lights it" and lock them with `threedog expect seen.<target>.<fact>`.
// Walks and casts on call only (nothing per frame, nothing registered). Pieces it reuses rather than copies: "drawn" is InspectScene's per-object check
// (drawChecks), "takes light" is render/lit.js, the view frustum is base/math.js, rays are three's Raycaster on the scene as it is.
// What it cannot see, by construction: what a shader moves or discards (TSL positionNode, alphaTest cut-outs read as solid), UI over the canvas,
// post effects, and the shadow map's own resolution and bias (a thin contact shadow can still vanish in the pixels). Those need a shot.
import * as THREE from 'three/webgpu';
import { batchDraws, drawChecks, usedMaterials as mats } from './InspectScene.js';
import { cameraFrustum, r1 } from '../base/math.js';
import { isShown, isUnder } from '../base/util.js';
import { lit as takesLight } from '../../render/lit.js';
import { findThing } from '../scene/thingOps.js';
import { nameOf } from './pictureChecks.js';

// camera rays per side over the target's screen rectangle: 100 rays, so `visible` moves in 1% steps of the target's samples and a part thinner than a
// tenth of its own screen box can fall between rays (it then reads as smaller, never as larger)
const GRID = 10;
// points per side of the target's box that each light aims at: 64 rays per light; same limit, in the light's view
const LIGHT_GRID = 4;
const CULLED = new Set(['outside-frustum', 'behind-camera', 'beyond-far', 'fogged-out']);
const DIRECT = o => o.isDirectionalLight || o.isPointLight || o.isSpotLight || o.isRectAreaLight;
const share = (n, of) => (of > 0 ? Math.round((n / of) * 100) / 100 : 0);
const pct = v => `${Math.round(v * 1000) / 10}%`;
const why = (code, text, fix) => ({ code, text, fix });
/** [fact, why][] -> [facts[], why][]: facts with the same code, text and fix grouped, in the order of their first fact */
const causes = entries => { const by = new Map(); for (const [k, w] of entries) { const id = `${w.code}\0${w.text}\0${w.fix}`; if (by.has(id)) by.get(id)[0].push(k); else by.set(id, [[k], w]); } return [...by.values()]; };

/** Drawn as three draws it (visible up the chain, a layer the camera sees, a material that is drawn): the only parts a ray may meet */
const paints = m => m && m.visible !== false && m.colorWrite !== false && !(m.transparent && m.opacity === 0);
const drawnPart = (o, cam, batches) => {
  const draw = batches.get(o) ?? o;
  return draw.layers.test(cam.layers) && isShown(draw) && isShown(o) && mats(o).some(paints);
};
/** A surface that hides what is behind it: a drawn mesh or sprite whose material writes opaque color (see-through glass, lines and points do not cover) */
const hitMaterial = h => Array.isArray(h.object.material) ? h.object.material[h.face?.materialIndex] : h.object.material;
const drawnHit = (h, cam, batches) => {
  const draw = batches.get(h.object) ?? h.object;
  return paints(hitMaterial(h)) && draw.layers.test(cam.layers) && isShown(draw) && isShown(h.object);
};
const covers = (h, cam, batches) => {
  const m = hitMaterial(h);
  return (h.object.isMesh || h.object.isSprite) && drawnHit(h, cam, batches) && !(m.transparent && m.opacity < 1);
};
/** Drawn into the shadow map: three draws castShadow meshes that are shown, whatever layer the main camera sees */
const caster = o => o.isMesh && o.castShadow && isShown(o) && mats(o).some(m => m && m.visible !== false);

/** Every hit along the ray on shown objects, nearest first: three's intersectObject minus the hidden ones, which can neither cover nor be met */
function hitsOf(rc, scene, batches) {
  const out = [];
  scene.traverseVisible(o => {
    const batch = batches.get(o);
    if ((batch ?? o).layers.test(rc.layers) && (!batch || isShown(batch))) o.raycast(rc, out);
  });
  return out.sort((a, b) => a.distance - b.distance);
}

/** The object a target names: an Object3D as is, else a thing id (engine.thing) or an object name in the scene */
function rootOf(e, target) {
  if (target?.isObject3D) return target;
  if (typeof target !== 'string') return null;
  // the object itself, never its registered ancestor (findThing answers with the ancestor: right for editing, wrong for "is this one seen")
  return e._things?.live(target) ?? e.scene.getObjectByName(target) ?? findThing(e, target)?.object ?? null;
}

/**
 * The target's box on the screen in NDC, clipped to the screen, or null when none of it is in front of the camera. A box that reaches behind the
 * camera plane cannot be projected as a rectangle: the whole screen is sampled then (the estimate stays right, only coarser)
 */
function screenRect(box, cam, frustum) {
  if (box.isEmpty() || !frustum.intersectsBox(box)) return null;
  const v = new THREE.Vector3(), r = { x0: 1, x1: -1, y0: 1, y1: -1 };
  for (let i = 0; i < 8; i++) {
    v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
    if (cam.isPerspectiveCamera && v.clone().applyMatrix4(cam.matrixWorldInverse).z > -cam.near) return { x0: -1, x1: 1, y0: -1, y1: 1 };
    v.project(cam);
    r.x0 = Math.min(r.x0, v.x); r.x1 = Math.max(r.x1, v.x); r.y0 = Math.min(r.y0, v.y); r.y1 = Math.max(r.y1, v.y);
  }
  r.x0 = Math.max(r.x0, -1); r.x1 = Math.min(r.x1, 1); r.y0 = Math.max(r.y0, -1); r.y1 = Math.min(r.y1, 1);
  return r.x1 > r.x0 && r.y1 > r.y0 ? r : null;
}

/** Camera rays over the target's screen rectangle: how much of the screen it covers and how much of it is the first opaque thing a ray meets */
function cameraSamples(e, root, box, cam, frustum, batches) {
  const rect = screenRect(box, cam, frustum), out = { onTarget: 0, first: 0, rectShare: 0, coveredBy: new Map() };
  if (!rect) return out;
  out.rectShare = ((rect.x1 - rect.x0) * (rect.y1 - rect.y0)) / 4;
  const rc = new THREE.Raycaster(), ndc = new THREE.Vector2(), forward = cam.getWorldDirection(new THREE.Vector3());
  rc.layers.mask = cam.layers.mask;   // what the camera draws, not three's default layer 0 only
  for (let i = 0; i < GRID; i++) for (let j = 0; j < GRID; j++) {
    rc.setFromCamera(ndc.set(rect.x0 + ((i + 0.5) / GRID) * (rect.x1 - rect.x0), rect.y0 + ((j + 0.5) / GRID) * (rect.y1 - rect.y0)), cam);
    // Clip planes measure depth along the optical axis. Off-axis rays travel farther.
    const depth = cam.isPerspectiveCamera ? rc.ray.direction.dot(forward) : 1;
    rc.near = cam.near / depth; rc.far = cam.far / depth;
    const hits = hitsOf(rc, e.scene, batches), mine = h => isUnder(h.object, root) && drawnHit(h, cam, batches);
    if (!hits.some(mine)) continue;
    out.onTarget++;
    const front = hits.find(h => mine(h) || covers(h, cam, batches));
    if (mine(front)) out.first++;
    else out.coveredBy.set(front.object, (out.coveredBy.get(front.object) ?? 0) + 1);
  }
  return out;
}

/** Where the light's shadow map reaches: a point test against its shadow camera. Cascades (a shadow node with cascade lights) fit their maps to the view each frame: no
 *  fixed range to test. Any other node (the engine's edge fade, a kept cache) still draws the one map of the light's own shadow camera, so that box is the range */
function shadowRange(e, light) {
  const original = light.shadow;
  // Ray-traced directional shadows on native trace across the whole TLAS rather than a fixed shadow-camera box.
  if (original.shadowNode?.lights || (light.isDirectionalLight && e.renderer?.backend?.isNativeBackend && e.quality?.levers?.rtShadow)) return () => true;
  const s = original.clone();
  if (light.isPointLight) { const at = light.getWorldPosition(new THREE.Vector3()); return p => { const d = p.distanceTo(at); return d >= s.camera.near && d <= s.camera.far; }; }
  const frozen = original.map && !original.needsUpdate && (original.autoUpdate === false || e.renderer?.shadowMap?.autoUpdate === false);
  if (!frozen) s.updateMatrices(light);
  const f = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(s.camera.projectionMatrix, s.camera.matrixWorldInverse), s.camera.coordinateSystem, s.camera.reversedDepth);
  return p => f.containsPoint(p);
}

/**
 * Rays from one light through points of the target's box. reach: rays where the target is the first shadow caster (or the target itself) on the way;
 * cast / landed: rays where the target casts, and where that shadow falls on a surface that shows it. blocked / misses: who stood in front, and why a
 * cast shadow did not land
 */
function lightRays(e, light, root, box, cam, shadows, batches) {
  const at = light.getWorldPosition(new THREE.Vector3()), out = { onTarget: 0, reach: 0, cast: 0, landed: 0, blocked: new Map(), misses: new Map() };
  const inRange = shadows ? shadowRange(e, light) : null, rc = new THREE.Raycaster(), size = box.getSize(new THREE.Vector3()), p = new THREE.Vector3();
  const sunDir = light.isDirectionalLight ? light.target.getWorldPosition(new THREE.Vector3()).sub(at).normalize() : null;
  // every layer: the shadow pass draws casters whatever layer the main camera sees; a sprite needs a camera to face, the main one stands in
  rc.layers.enableAll(); rc.camera = cam;
  const miss = (k, w) => out.misses.set(k, { n: (out.misses.get(k)?.n ?? 0) + 1, w });
  for (let i = 0; i < LIGHT_GRID ** 3; i++) {
    p.set((i % LIGHT_GRID + 0.5) / LIGHT_GRID, (Math.floor(i / LIGHT_GRID) % LIGHT_GRID + 0.5) / LIGHT_GRID, (Math.floor(i / LIGHT_GRID ** 2) + 0.5) / LIGHT_GRID).multiply(size).add(box.min);
    // a sun's rays are parallel and start on the plane of the light's position (its shadow camera starts there too); a point or spot light's start at the light
    if (sunDir) rc.set(p.clone().addScaledVector(sunDir, -p.clone().sub(at).dot(sunDir)), sunDir);
    else rc.set(at, p.clone().sub(at).normalize());
    const hits = hitsOf(rc, e.scene, batches), mine = h => isUnder(h.object, root) && drawnHit(h, cam, batches);
    const k = hits.findIndex(mine);
    if (k < 0) continue;
    out.onTarget++;
    if (!shadows) { out.reach++; continue; }   // without a shadow map three lights straight through walls
    const front = hits[k];
    const blocker = hits.slice(0, k).find(h => caster(h.object) && hitMaterial(h)?.visible && inRange(h.point));
    if (!blocker || !front.object.receiveShadow || !inRange(front.point)) out.reach++;
    else out.blocked.set(blocker.object, (out.blocked.get(blocker.object) ?? 0) + 1);
    if (blocker || !caster(front.object)) continue;
    out.cast++;
    const rec = hits.slice(k + 1).find(h => !isUnder(h.object, root) && h.object.isMesh && drawnHit(h, cam, batches));
    const on = rec && `"${nameOf(rec.object)}"`;
    if (!rec) miss('none', why('seen-shadow-no-receiver', 'it falls on nothing (no surface behind it, away from the light)', 'put a surface under it, or expect no shadow there'));
    else if (!rec.object.receiveShadow) miss('off:' + rec.object.id, why('seen-receiver-off', `it falls on ${on}, which has receiveShadow = false`, `${nameOf(rec.object)}.receiveShadow = true`));
    else if (!takesLight(hitMaterial(rec))) miss('unlit:' + rec.object.id, why('seen-receiver-unlit', `it falls on ${on}, whose material takes no light (an unlit material shows no shadow)`, `give ${on} a lit material (MeshStandardMaterial, MeshLambertMaterial)`));
    else if (!inRange(front.point) || !inRange(rec.point)) miss('range', why('seen-shadow-out-of-range', `it is outside the shadow camera of "${nameOf(light)}"`, `widen ${nameOf(light)}.shadow.camera (left / right / top / bottom / near / far), or use cascades (recipe 23)`));
    else out.landed++;
  }
  return out;
}

/** The most frequent entry of a count map: [key, n] */
const most = m => [...m].sort((a, b) => (b[1].n ?? b[1]) - (a[1].n ?? a[1]))[0];

/** lit, lights, shadow and their reasons */
function lightFacts(e, root, box, cam, parts, whyOf, batches) {
  const r = e.renderer, shadowsOn = !!r?.shadowMap?.enabled, litMat = parts.some(o => mats(o).some(takesLight));
  const casts = parts.some(caster), lights = /** @type {Record<string, number>} */ ({}), center = box.getCenter(new THREE.Vector3()), radius = box.getSize(new THREE.Vector3()).length() / 2;
  let lit = 0, best = null, outOfReach = null, blocker = null;
  const shadowLights = [];
  e.scene.traverse(o => {
    if (!o.isLight || o.isLightProbeGrid) return;
    const on = isShown(o) && o.layers.test(cam.layers) && o.intensity > 0 && !(o.color && o.color.r + o.color.g + o.color.b === 0);
    let reach = 0, note = null;
    if (!on) note = why('seen-light-off', `light "${nameOf(o)}" is off (hidden, on a layer the camera does not see, intensity 0 or black)`, `turn "${nameOf(o)}" on: visible = true, intensity > 0`);
    else if (!litMat) note = null;
    else if (!DIRECT(o)) reach = 1;   // ambient, hemisphere, probe: everywhere at once
    else {
      const at = o.getWorldPosition(new THREE.Vector3()), d = box.distanceToPoint(at);
      if ((o.isPointLight || o.isSpotLight) && o.distance > 0 && d >= o.distance) note = why('seen-light-out-of-range', `"${nameOf(o)}" reaches ${r1(o.distance)} m, the target is ${r1(d)} m away`, `raise ${nameOf(o)}.distance or move it closer`);
      else if (o.isSpotLight) {
        const axis = o.target.getWorldPosition(new THREE.Vector3()).sub(at).normalize(), to = center.clone().sub(at), dist = to.length();
        const off = Math.acos(Math.min(1, Math.max(-1, axis.dot(to.normalize())))) - (dist > radius ? Math.asin(radius / dist) : Math.PI);
        if (off > o.angle) note = why('seen-light-outside-cone', `the target is outside the cone of "${nameOf(o)}" (${r1(THREE.MathUtils.radToDeg(off))}° off its edge)`, `aim ${nameOf(o)}.target at it or widen ${nameOf(o)}.angle`);
      }
      if (!note) {
        const shadows = shadowsOn && o.castShadow && !o.isRectAreaLight && o.shadow?.intensity !== 0, rays = lightRays(e, o, root, box, cam, shadows, batches);
        reach = share(rays.reach, rays.onTarget);
        if (reach < 1 && rays.blocked.size) { const [b] = most(rays.blocked); note = why('seen-light-blocked', `"${nameOf(o)}" is blocked on ${pct(1 - reach)} of its rays by "${nameOf(b)}", which casts a shadow over the target`, `move "${nameOf(b)}" or the target, or set ${nameOf(b)}.castShadow = false`); blocker ??= note; }
        if (shadows) shadowLights.push({ o, rays });
      }
      if (note && note.code !== 'seen-light-blocked') outOfReach ??= note;
      if (reach > 0) lit++;
    }
    if (o.name) { lights[o.name] = Math.max(lights[o.name] ?? 0, reach); if (reach < 1 && note) whyOf['lights.' + o.name] = note; }
  });
  // lit: direct lights reaching it; the reason is the one that most likely explains a 0
  if (!litMat) whyOf.lit = why('seen-unlit-material', 'no drawn part of it has a material that takes light (MeshBasicMaterial, an unlit node material)', 'use a lit material (MeshStandardMaterial, MeshLambertMaterial) where light should show');
  else if (lit === 0) whyOf.lit = blocker ?? outOfReach ?? why('seen-no-light', 'no direct light (directional, point, spot, rect area) is on in the scene', 'add a light, or turn one on');
  // shadow: the best share over the lights that draw a shadow map; the reason is the first condition that fails
  for (const s of shadowLights) if (s.rays.cast && (!best || s.rays.landed / s.rays.cast > best.landed / best.cast)) best = s.rays;
  const shadow = best ? share(best.landed, best.cast) : 0;
  if (!shadowsOn) whyOf.shadow = why('seen-shadows-off', 'the renderer draws no shadows (renderer.shadowMap.enabled is false)', 'engine.gfx.shadows.enabled = true');
  else if (!casts) whyOf.shadow = why('seen-caster-off', 'no drawn mesh of it has castShadow = true', `target.traverse(o => { if (o.isMesh) o.castShadow = true })`);
  else if (!shadowLights.length) whyOf.shadow = why('seen-no-shadow-light', 'no light that reaches it draws a shadow map (castShadow on a visible light with intensity > 0 and shadow.intensity > 0)', 'light.castShadow = true on the sun or the lamp meant to cast it');
  else if (!best) whyOf.shadow = blocker ?? why('seen-shadow-no-ray', 'no light ray met a shadow-casting part of it', 'check castShadow on the parts that should cast');
  else if (shadow < 1) { const [, { w }] = most(best.misses); whyOf.shadow = { ...w, text: `${pct(1 - shadow)} of the shadow it casts does not show: ${w.text}` }; }
  return { lit, lights, shadow };
}

/**
 * Picture facts about one object, without pixels: whether three draws it, how much of the screen it covers, how much of it nothing covers,
 * which lights reach it, whether its shadow lands on a surface that shows it. Each fact under 1 / false carries why.<fact>: { code, text, fix }.
 * @param {any} e engine @param {string | THREE.Object3D} target a thing id, an object name or an Object3D in engine.scene
 */
export function inspectSeen(e, target) {
  const cam = e.camera, root = rootOf(e, target), label = typeof target === 'string' ? target : target?.name || target?.type || String(target);
  const whyOf = /** @type {Record<string, any>} */ ({});
  const facts = { target: label, found: false, drawn: false, inView: false, screen: 0, visible: 0, lit: 0, lights: {}, shadow: 0, why: whyOf, text: '' };
  if (!root || !isUnder(root, e.scene)) {
    const w = why('seen-not-found', `${label} is ${root ? 'not in engine.scene' : 'no thing id or object name in the scene'}`, 'pass a thing id, an object name (object.name) or an Object3D added to the scene; threedog inspect scene lists names');
    for (const k of ['found', 'drawn', 'inView', 'screen', 'visible', 'lit', 'shadow']) whyOf[k] = w;
    facts.text = `✗ ${label}: ${w.text} [${w.code}]`;
    return facts;
  }
  facts.found = true;
  const batches = batchDraws(e);
  const items = drawChecks(e, root, batches), drawnItems = items.filter(i => i.drawn);
  facts.drawn = drawnItems.length > 0;
  if (!facts.drawn) {
    // the surprising reasons (flags, layers, material, geometry) before plain view culling, as inspect scene sorts them
    const rs = items.flatMap(i => (i.reasons ?? []).filter(x => x.level === 'hidden').map(x => ({ ...x, on: i.name ?? i.type })));
    const r = rs.find(x => !CULLED.has(x.code)) ?? rs[0];
    whyOf.drawn = r ? why(r.code, `"${r.on}": ${r.text}`, r.fix) : why('seen-nothing-drawable', 'it holds no Mesh, Points, Line or Sprite', 'add a mesh under it');
  }
  const frustum = cameraFrustum(cam), box = new THREE.Box3().setFromObject(root);
  facts.inView = !box.isEmpty() && frustum.intersectsBox(box);
  const cs = cameraSamples(e, root, box, cam, frustum, batches), dist = r1(box.isEmpty() ? 0 : box.distanceToPoint(cam.getWorldPosition(new THREE.Vector3())));
  facts.screen = Math.round(cs.rectShare * (cs.onTarget / GRID ** 2) * 1000) / 1000;
  facts.visible = share(cs.first, cs.onTarget);
  const offView = items.flatMap(i => i.reasons ?? []).find(x => CULLED.has(x.code));
  if (!facts.inView) whyOf.inView = whyOf.screen = whyOf.visible = offView ? why(offView.code, offView.text, offView.fix) : why('seen-off-screen', 'its box is outside the camera view', 'move the camera to face it, or check its position');
  else if (!cs.onTarget) whyOf.screen = whyOf.visible = facts.drawn ? why('seen-not-hit', `in the view but no camera ray met a drawn surface of it (${dist} m away): too thin or too far for ${GRID}x${GRID} rays over its box`, 'move the camera closer; drawn says whether three draws it')
    : whyOf.drawn;
  else {
    whyOf.screen = why('seen-screen', `covers ${pct(facts.screen)} of the screen, ${dist} m from the camera`, 'move the camera closer, narrow camera.fov, or scale it');
    if (facts.visible < 1) { const [o, n] = most(cs.coveredBy); whyOf.visible = why('seen-covered', `covered on ${pct(1 - facts.visible)} of its on-screen samples, most by "${nameOf(o)}" (${n} of ${cs.onTarget})`, `move the camera or the target, or hide "${nameOf(o)}"; threedog explain thing ${o.name || o.id}`); }
  }
  const parts = []; root.traverse(o => { if (o.isMesh && drawnPart(o, cam, batches)) parts.push(o); });
  Object.assign(facts, parts.length && !box.isEmpty() ? lightFacts(e, root, box, cam, parts, whyOf, batches) : {});
  if (!parts.length) whyOf.lit = whyOf.shadow = whyOf.drawn ?? why('seen-nothing-drawable', 'it has no drawn mesh to light or to cast a shadow', 'add a mesh under it');
  const mark = (ok, s) => `${ok ? '✓' : '✗'} ${s}`;
  facts.text = [`${label}: ${mark(facts.drawn, 'drawn')} · ${mark(facts.inView, 'in view')} · screen ${pct(facts.screen)} · visible ${pct(facts.visible)} · lit by ${facts.lit} · shadow ${pct(facts.shadow)}`,
    // one line per cause: an object on a hidden layer gave the same reason for drawn, visible, lit and shadow, four lines saying one thing
    ...causes(Object.entries(whyOf).filter(([k]) => k !== 'screen')).map(([ks, w]) => `  ${ks.join(', ')}: ${w.text} [${w.code}] Fix: ${w.fix}`)].join('\n');
  return facts;
}
