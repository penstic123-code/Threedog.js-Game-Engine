// Where a shadow box goes and how far it reaches: the casters' bounds, the margin toward the light that follows them, the slack of a reach, and the box's center
// (the followed thing, snapped to a texel). Used by engine.gfx.shadows (shadows.js: the cascades' margin and a one-map box).
import * as THREE from 'three/webgpu';
import { shadowTexel } from './shadowBias.js';
import { leftQuarter } from './backend.js';

// A registered original hierarchy may supply contiguous runs of leaves
// that cannot cast. Raster proxies and camera culling do not qualify.
export const shadowBoundsIndex = Symbol('shadowBoundsIndex');

/**
 * A walk over the scene's visible shadow-casting meshes, any number of objects per call, gathering their bounds (zero-thickness quads left out). The one definition
 * of "where the casters are": one pass initially and a slice per frame thereafter
 * @param {((box:THREE.Box3, size:THREE.Vector3) => void) | null} [visit] optional visitor for each caster
 * @param {any} engine the scene and active pipeline can change between walks
 */
function casterWalk(engine, visit = null) {
  const stack = [], all = new THREE.Box3(), one = new THREE.Box3(), size = new THREE.Vector3();
  let ranges = 0;
  return {
    /** Visit up to n objects; the bounds once the walk is through (the next call starts a new walk), else null @param {number} n @returns {THREE.Box3 | null} */
    step(n) {
      const scene = engine.scene, index = engine.renderer?.drawingPipeline?.[shadowBoundsIndex]?.(scene);
      if (!stack.length) { all.makeEmpty(); stack.push(scene); }
      for (let i = 0; i < n && stack.length; i++) {
        let o = stack.pop();
        if (ranges && o[shadowBoundsIndex]) {
          const source = o[shadowBoundsIndex];
          if (source === index) {
            const count = Math.min(n - i, o.end - o.start);
            o.end -= count;
            if (o.end > o.start) stack.push(o);
            else { source.pending--; ranges--; }
            i += count - 1;
            continue;
          }
          // The tree changed between slices. Resume the original stack in
          // order, including a leaf that now casts or gained children.
          const leaf = source.nodes[--o.end];
          if (o.end > o.start) stack.push(o);
          else { source.pending--; ranges--; }
          o = leaf;
        }
        if (!o.visible) continue;   // as traverseVisible: a hidden group hides what is under it
        const slot = index?.slots.get(o);
        if (slot === undefined) {
          for (const c of o.children) stack.push(c);
        } else {
          const first = index.links[3*slot], end = first + index.links[3*slot+1];
          for (let k = first; k < end;) {
            const run = index.runs[k];
            if (!run) stack.push(index.nodes[k++]);
            else {
              stack.push({ [shadowBoundsIndex]: index, start: k, end: k + run });
              index.pending++;
              ranges++;
              k += run;
            }
          }
        }
        if (!o.isMesh || !o.castShadow) continue;
        // the mesh alone (its children are visited on their own), with three's own boxes: an InstancedMesh's covers its instances, a SkinnedMesh's its pose
        const b = o.isInstancedMesh || o.isSkinnedMesh ? o : o.geometry;
        if (!b.boundingBox) b.computeBoundingBox();
        one.copy(b.boundingBox).applyMatrix4(o.matrixWorld).getSize(size);
        // a flat quad (a backdrop ground that happens to cast) does not spread the shadow: the test is zero thickness only, so a thick slab ground still counts
        if (Math.min(size.x, size.y, size.z) >= 0.01) { all.union(one); visit?.(one, size); }
      }
      return stack.length ? null : all;
    },
  };
}

/** Meters past the highest caster bound a margin still reaches: what came between two walks of the scene (a streamed house, a caster switched on) and things
 *  above the world's casters (a bird). A larger margin costs no shadow detail: the depth range grows, and the bias is meters (writeBias) */
const MARGIN_PAD = 50;
/** Frames between two walks of the scene for the margin: casters stream in over seconds */
const MARGIN_EVERY = 60;
/** Objects the margin's walk visits per frame: a whole walk of a big world costs about a millisecond, so it is spread (a 20 000-object scene takes ten frames) */
const MARGIN_SLICE = 2000;
/**
 * The lightMargin left out: how far toward the light a box must reach so the highest caster still casts on the lowest ground, i.e. the casters' height spread
 * over the light's elevation (a 600 m peak under a 30° sun is 1200 m up the ray), plus MARGIN_PAD. A low sun is capped at 0.1 elevation (about 6°), so dawn
 * does not stretch the depth range without end.
 * @param {any} e the engine @param {any} light @param {boolean} adaptive
 */
export function marginFollower(e, light, adaptive = false) {
  // Use the existing sliced caster walk. Snapshot the view for a whole walk,
  // ignoring offscreen objects, subpixel details and meshes beyond the budget.
  const view = new THREE.Matrix4(), clip = new THREE.Matrix4(), frustum = new THREE.Frustum();
  const center = new THREE.Vector3(), casters = new THREE.Sphere();
  let far = 0, demand = 0, walking = false, perspective = false, budget = 0, fovScale = 0;
  const visit = (box, size) => {
    if (!perspective || !frustum.intersectsBox(box)) return;
    box.getCenter(center).applyMatrix4(view);
    const radius = size.length() * .5, depth = -center.z;
    if (depth + radius <= 0 || depth - radius > budget || radius < depth * fovScale / 256) return;
    demand = Math.max(demand, Math.min(budget, depth + radius));
  };
  const walk = casterWalk(e, adaptive ? visit : null), at = new THREE.Vector3(), dir = new THREE.Vector3();
  const heightOf = b => (b.isEmpty() ? 0 : b.max.y - b.min.y);
  // the first answer in one go (the margin a new set of cascades starts with); afterwards a slice a frame, a new walk MARGIN_EVERY frames after the last ended.
  // Matrices as the last frame drew them: the renderer keeps them current, and a walk spread over frames must not refresh the whole scene's each frame.
  // Asked before there is a scene there is nothing to measure: the height is null, the margin is the pad alone, and the first call that finds a scene measures it in one go
  let height = null, wait = MARGIN_EVERY;
  function follow() {
    if (e.scene && (height === null || wait <= 0)) {
      const initial = height === null;
      if (initial) e.scene.updateMatrixWorld(true);
      if (adaptive && !walking) {
        const cam = e.camera;
        perspective = !!cam?.isPerspectiveCamera;
        demand = 0;
        if (perspective) {
          cam.updateWorldMatrix(true, false);
          view.copy(cam.matrixWorldInverse);
          clip.multiplyMatrices(cam.projectionMatrix, view);
          frustum.setFromProjectionMatrix(clip, cam.coordinateSystem, cam.reversedDepth);
          fovScale = 1 / cam.projectionMatrix.elements[5];
          // Upper bound on the diagonal of a projected frustum slice. Limit
          // distant texels to about half a metre at 2048 or higher.
          budget = Math.min(cam.far, light.shadow.mapSize.x * .5 / (2 * fovScale * Math.hypot(1, cam.aspect)));
        }
      }
      const b = walk.step(initial ? Infinity : MARGIN_SLICE);
      walking = !b;
      if (b) {
        height = heightOf(b);
        b.getBoundingSphere(casters);
        far = demand;
        wait = adaptive ? 12 : MARGIN_EVERY;
      }
    } else wait--;
    light.target.updateWorldMatrix(true, false);
    dir.copy(light.position).sub(at.setFromMatrixPosition(light.target.matrixWorld)).normalize();
    return (height ?? 0) / Math.max(dir.y, 0.1) + MARGIN_PAD;
  }
  // A completed walk bounds even off-screen casters. Never fit to a partial slice.
  // Keep the entire casting scene in the first map, with slack as the camera moves.
  follow.compactEnd = (base, current) => {
    const cam = e.camera;
    if (!cam?.isPerspectiveCamera || casters.isEmpty()) return 0;
    const distance = cam.getWorldPosition(at).distanceTo(casters.center) + casters.radius;
    const end = slackReach(current, distance);
    // The practical two-map split is always beyond one quarter of the range.
    return end > cam.near && end < base / 4 ? end : 0;
  };
  follow.reach = (base, current) => {
    if (far <= base * .85) return base;
    // Discrete levels, with hysteresis on withdrawal. Do not continually
    // resize the projection as a vehicle moves past individual casters.
    let next = base;
    while (next < Math.min(far * 1.1, budget)) next *= 1.5;
    next = Math.max(base, Math.min(next, budget));
    return next < current && far > current * .55 ? Math.min(current, Math.max(base, budget)) : next;
  };
  return follow;
}

/** A reach moves to this many times what is needed when it moves, and stays until the need falls below SLACK_LOW of it */
const SLACK_HIGH = 1.1, SLACK_LOW = 0.8;
/**
 * @internal A reach toward the light (the cascades' lightMargin, one map's distance behind its box) with room to spare: it grows at once to a tenth more than needed and
 * shrinks only when the need falls below 0.8 of it. A sun that sinks a little each frame would otherwise re-project and redraw every shadow map every frame
 * @param {number} cur the reach in use @param {number} want what is needed now @returns {number} the reach to use (cur: nothing to move)
 */
export function slackReach(cur, want) { return want > cur || want < SLACK_LOW * cur ? want * SLACK_HIGH : cur; }

/** Where a light's box goes: the followed thing (and `ahead`), snapped. The one copy: every one-map box (a game's light, the cascades' count: 1) */
export function boxCenter(e, light) {
  const f = new THREE.Vector3(), r = new THREE.Vector3(), u = new THREE.Vector3(), ahead = new THREE.Vector3(), last = new THREE.Vector3();
  let ka = NaN, kb = NaN, km = -1, seen = false;
  /** @param {THREE.Vector3} at written with the center @param {THREE.Vector3} dir unit vector toward the light @param {any} o the box options */
  return (at, dir, o) => {
    const cam = e.camera, s = light.shadow;
    if (o.follow === 'camera') cam.getWorldPosition(at);   // world: a camera can hang on a rig or a player
    else if (o.follow?.isObject3D) o.follow.getWorldPosition(at);
    else if (typeof o.follow === 'function') at.copy(o.follow());
    else at.copy(e.view.focus);
    // ahead along the level part of the view, scaled by it (not normalized): a view tilting toward straight down slides the shift to 0 smoothly. Normalized
    // with a cut-off, a near-vertical camera jumped the whole shift for a tiny turn and a straight-down one got none
    if (o.ahead) { cam.getWorldDirection(ahead); ahead.y = 0; at.addScaledVector(ahead, o.ahead); }
    let na, nb, nm;
    if (o.snap === 'texel') {
      // the light-space right and up axes (matching the shadow camera lookAt), rounded to one shadow pixel along each
      const sc = s.camera, texX = shadowTexel(s, 'x'), texY = shadowTexel(s, 'y');
      f.copy(dir).negate();
      r.crossVectors(f, sc.up); if (r.lengthSq() < 1e-8) r.set(1, 0, 0); r.normalize();
      u.crossVectors(r, f);
      const a = Math.round(at.dot(r) / texX), b = Math.round(at.dot(u) / texY), c = at.dot(f);
      at.copy(r).multiplyScalar(a * texX).addScaledVector(u, b * texY).addScaledVector(f, c);
      na = a; nb = b; nm = 1;
    } else {
      const g = o.snap || 1e-3;
      at.x = Math.round(at.x / g) * g; at.z = Math.round(at.z / g) * g;
      na = at.x; nb = at.z; nm = 0;
    }
    // under a budget: redraw early only when the center left a quarter of the box (teleport, fast travel); otherwise the budget's own rhythm
    if (!seen) { last.copy(at); seen = true; }
    // a kept map is only good while the light stands still, so the box holds until the center left a quarter of it; moving things stay inside it meanwhile
    if (s.shadowNode?.isCachedShadowNode) { if (leftQuarter(last, at, s.camera.right)) last.copy(at); else at.copy(last); ka = na; kb = nb; km = nm; return; }
    if (!s.autoUpdate && (na !== ka || nb !== kb || nm !== km) && leftQuarter(last, at, s.camera.right)) s.needsUpdate = true;
    if (s.needsUpdate) last.copy(at);
    ka = na; kb = nb; km = nm;
  };
}
