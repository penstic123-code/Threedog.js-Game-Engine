// The sun's visibility at a point of air, read from its shadow maps: the one test the fog's two paths share. The volume's inject pass (render/fx/froxel.tsl.js)
// asks it per cell on WebGPU, the analytic fog (render/fx/fog.tsl.js) per sample along the view ray where there is no volume (WebGL2, the WARP adapter).
// Why the fog has its own test and not three's ShadowNode: that node is a surface's, with the surface's bias (acne on lit faces, up to 8x on cascades) and the
// filter the game picked; air has no faces, only the map's depth quantisation, so its bias is one texel's depth (render/shadows.js texelDepthBias).
import * as THREE from 'three/webgpu';
import { If, float, vec2, vec4, ivec2, select, min, max, mix, dot, texture } from 'three/tsl';
import { texelDepthBias } from '../shadowBias.js';
import { backendName } from '../backend.js';
import { boxFade, fadesAtEdge } from '../shadowFade.tsl.js';

/** uv inside the open unit square */
export const inUnit = uv => uv.x.greaterThan(0).and(uv.x.lessThan(1)).and(uv.y.greaterThan(0)).and(uv.y.lessThan(1));

/**
 * The sun's visibility at world point p: 0 shadowed, 1 lit or outside every map, for a source of one map or of cascades.
 * Cascades: three's CSMShadowNode picks the cascade by the point's linear depth along the main camera, (viewDepth - near) / (min(maxFar, far) - near) against
 * the node's `_cascades` ranges (normalised, not metres), and with `fade` blends across each border over a margin of 0.25 * edge^2; the same selection here, so
 * the fog's shadow edges are the ones the ground shows. Past the last cascade the point is lit (three's node leaves it unshadowed too). The caller's camera must
 * be the cascades' camera, so the depth is the same number.
 * The map read follows how three made the map's depth texture, not the backend alone: a texture with a compare function (three's PCF types) is a comparison
 * texture, which GLSL ES 3.0 reads only through a comparison sampler (a sampler2D read of a texture in compare mode is undefined), so WebGL2 takes that
 * sampler: hardware 2x2 compare, the same filtering three's PCF taps get. WebGPU loads one texel of it and compares by hand instead: the same code in a fragment shader and in the volume's compute pass (whether three binds a
 * comparison sampler in a compute pass was not tried), at the cost of the nearest texel where WebGL2 gets the hardware's 2x2 filter (compareLevel.tsl.js makes a
 * comparison sampler legal inside a loop now, so the two could be unified). A texture with no compare function (VSM keeps its depth plain and filters moments elsewhere)
 * binds as a plain sampler2D, so both backends load one texel and compare by hand. One test, one depth per tap.
 * The program depends only on the source's shape (sunShape: one map or n cascades, the fade, the compare mode); the shadows themselves sit in fixed slots:
 * matrices, sizes and ranges are read from the slot's current shadow at each update, and each map's depth texture is one TextureNode whose value bind() writes.
 * So a new map of the same shape (engine.gfx.shadows.setMapSize makes a new render target; three's own resize keeps the object) or another light swaps in
 * with no recompile; only a new shape needs a new build.
 * @param {any} engine
 * @param {{ shadows: any[], cascades?: any }} src the sun's shadows: [light.shadow], or the cascade shadows with their CSM node (the slots' first contents)
 * @param {{ camPos: any, camForward: any, uniformOf: (read: () => any) => any }} o the main camera's position and unit forward (nodes), and how the caller makes a
 *   uniform that reads read() at each update (compute passes and fragment draws upload theirs in different groups: render/fx/uniforms.tsl.js says why)
 * @returns {((p: any) => any) & { bind(src: { shadows: any[], cascades?: any }): void, unbind(): void, dispose(): void }} the visibility at world point p (float
 *   node); bind(src) puts a source of the same sunShape in the slots, unbind() takes every slot off its map (a 1x1 texel in its place), dispose() frees those
 */
export function sunVisibility(engine, src, { camPos, camForward, uniformOf }) {
  // the maps' 0-1 depth as the plain convention (0 at near): a reversed depth buffer (core/engine/browserHost.js) stores and projects 1 - z, for maps too (three's
  // ShadowNode reverses the shadow camera). Read at build: the backend never changes after init
  const reversed = !!engine.renderer?.reversedDepthBuffer, fwd = z => (reversed ? z.oneMinus() : z);
  const webgpu = backendName(engine.renderer) === 'webgpu';

  // the slots: the current source, read by every uniform at its update, and one texture node per map
  const cur = { shadows: src.shadows.slice(), cascades: src.cascades ?? null };
  const maps = src.shadows.map(s => texture(s.map.depthTexture));

  /** One map's test at p, slot i. Coordinates as three's ShadowNode (y flipped on both backends) */
  const mapTest = (_, i) => {
    const m = uniformOf(() => cur.shadows[i].matrix), size = uniformOf(() => cur.shadows[i].mapSize);
    const bias = uniformOf(() => texelDepthBias(cur.shadows[i]));
    const depth = maps[i], compareSampler = !!depth.value.compareFunction && !webgpu;
    // one map that fades at its box edge on the ground fades here too (cascades fade between themselves): else the air lights up at a hard line where the ground does not
    const fades = !src.cascades && fadesAtEdge(src.shadows[i]);
    const edge = (v, uv) => (fades ? mix(v, float(1), boxFade(uv)) : v);
    return p => {
      const s = m.mul(vec4(p, 1)), c = s.xyz.div(s.w), uv = vec2(c.x, c.y.oneMinus()), z = fwd(c.z);
      const inside = inUnit(uv).and(z.lessThan(1));
      // the comparison sampler passes (1) where the reference is on the lit side of the stored depth: the bias moves the reference toward the light as three's
      // ShadowNode does (its sign flips with the reversed buffer, whose compare function three flips too)
      if (compareSampler) return edge(select(inside, depth.sample(uv).compare(reversed ? c.z.sub(bias) : c.z.add(bias)), float(1)), uv);
      // setUpdateMatrix(false): three's load() is a clone of a node made without a uv, which applies the texture's uv matrix (an object-group uniform) even to
      // integer texel coordinates; a texel address has no uv transform
      const d = fwd(depth.load(ivec2(uv.mul(size).floor().clamp(vec2(0), size.sub(1)))).setUpdateMatrix(false).x);
      return edge(select(inside.and(z.add(bias).greaterThan(d)), float(0), float(1)), uv);
    };
  };

  const bind = next => {
    next.shadows.forEach((s, i) => { cur.shadows[i] = s; maps[i].value = s.map.depthTexture; });
    cur.cascades = next.cascades ?? null;
  };
  // 1x1 stand-ins, one per slot with the slot's compare mode (so the program's sampler kind stays), made when a slot first lets go of a map
  const holders = [];
  /** Take every slot off its map. A map three freed stays named by the slot's texture node, and three then uploads it again for the next material build and
   *  nothing frees that copy; a texel of our own in the slot has nothing to leak */
  const unbind = () => {
    maps.forEach((node, i) => {
      if (!holders[i]) {
        const t = new THREE.DepthTexture(1, 1);
        t.compareFunction = node.value.compareFunction;
        holders[i] = t;
      }
      node.value = holders[i];
    });
  };
  const dispose = () => { holders.forEach(t => t.dispose()); holders.length = 0; };
  const tests = src.shadows.map(mapTest);
  const csm = src.cascades;
  if (!csm) return Object.assign(p => tests[0](p), { bind, unbind, dispose });
  const near = uniformOf(() => cur.cascades.camera.near), far = uniformOf(() => Math.min(cur.cascades.maxFar, cur.cascades.camera.far));
  const ranges = csm._cascades.map((_, i) => uniformOf(() => cur.cascades._cascades[i])), last = tests.length - 1;
  return Object.assign(p => {
    // clamped at 0: air nearer than the camera's near plane (the volume's first slice spans 0-0.2 m, its cells' view depth is under near = 0.1) belongs to the
    // first cascade. three's node never sees such a point (a surface there is clipped); unclamped, lin < 0 falls in no cascade and reads as lit, and that one thin
    // slice in front of every pixel added its full sunlit in-scatter to the whole picture when the camera stood in shadow
    const lin = max(dot(p.sub(camPos), camForward).sub(near).div(far.sub(near)), 0);
    const v = float(1).toVar();
    tests.forEach((test, i) => {
      const r = ranges[i];
      if (!csm.fade) { If(lin.greaterThanEqual(r.x).and(lin.lessThanEqual(r.y)), () => { v.assign(test(p)); }); return; }
      const centre = r.x.add(r.y).mul(0.5), margin = select(lin.lessThan(centre), r.x, r.y).pow(2).mul(0.25);
      const lo = r.x.sub(margin.mul(0.5)), hi = i === last ? r.y : r.y.add(margin.mul(0.5));
      If(lin.greaterThanEqual(lo).and(lin.lessThanEqual(hi)), () => {
        const ratio = min(lin.sub(lo), hi.sub(lin)).div(margin).clamp(0, 1);
        v.subAssign(float(1).sub(test(p)).mul(i === 0 ? select(lin.greaterThan(centre), ratio, float(1)) : ratio));   // the nearest cascade does not fade at its near edge
      });
    });
    return v.clamp(0, 1);
  }, { bind, unbind, dispose });
}

/** What a source's program is built for: one map or cascades (and how many), the fade, whether the maps are comparison textures (sunVisibility's read). Two
 *  sources with equal shapes share a program: bind() swaps one for the other @param {{ shadows: any[], cascades?: any }} src @returns {string} */
export function sunShape(src) {
  return [src.cascades ? `cascades ${src.shadows.length}` : 'map', src.cascades ? !!src.cascades.fade : fadesAtEdge(src.shadows[0]), src.shadows.map(s => !!s.map.depthTexture.compareFunction).join()].join('|');
}
