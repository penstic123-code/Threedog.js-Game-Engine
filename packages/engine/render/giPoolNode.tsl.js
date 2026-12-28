// how the GI pool looks in a material: the scene holds just one GIPoolLight, and all lit materials bind 4 textures through it with a fixed set (index, SH pool, distance-moment pool, offset pool), independent of the brick / volume count,
// so 10 volumes and 1 volume compile the same shader with the same number of samplers (with one light per volume and 3 textures per light the sampler count would grow with the volume count and fail to compile past the shader's sampler limit).
// Only the distance-moment pool is linearly filtered (bilinear inside a block); SH, offsets and index are all Nearest: three's WGSL generator gives no sampler to a texture whose min / mag are both Nearest (WGSLNodeBuilder.isUnfilterable),
// and readers fetch them with textureLoad. At capture, render/gi.js swaps the .value of the SH and index texture nodes to the bake pool and bake index and swaps back after: same size and format, only the binding changes, no recompile (three does not refresh textures read only by a light automatically, see giPool.js writeIndex).
// Reading: the read point R (surface point δ0 off the face along the normal, probeGridRead.tsl.js readPoint, the same number as the face distance snapping places probes at) looks up the index (ring of world cells around the camera, cell edge = level-0 brick edge B); a cell with a brick is read as a 5x5x5 small grid by probeGridRead.tsl.js,
// with indoor / outdoor layering (giCover.js): this point (pushed one texel along the normal, layerPoint) is judged covered or open air by the height maps and reads only same-layer probes; c = c_vis (share of same-layer probes that can see this point),
// indirect diffuse = c x brick light x bounce + (1 - c) x fallback. The open-air fallback is L0 x the openness (A channel of the layering map: what the ground beside a wall keeps of the sky); the covered fallback goes darker, L0 x sky-visibility ratio (the B channel of the layering map, precomputed on the CPU when CoverRing lands, design §10-5):
// a point inside a room that no same-layer probe sees would, falling back to the roofless sky light, be about 3 times too bright, and falling back to open-air probes outside the wall is exactly the light leak to prevent. The brick light is written into three's lightProbeIrradiance, and
// the fallback share ((1 - c), times the sky-visibility ratio when covered) is written into the context giKeep, which the "indirect-owner" patch of patchNodes.tsl.js uses to scale the environment-map diffuse, hemisphere light and ambient light (the roofless sky light, which the bake already saw on the walls), so the same light is not counted twice.
// Outside the window nothing is read (the ring modulo would alias to a brick at the other end of the window), c = 0. A cell in the window without a brick gives only the layered fallback: with auto placement running, L0 x sky-visibility ratio when covered, L0 x openness when open air;
// with auto placement off (only the game's volumes) outside the volumes it is three's own light (the roofless sky light), the same look as when no volume was placed, see GIPoolLight.dark.
// Binding: the pool's 4; the layering maps (height from above / below, sky-visibility ratio) are the ring block after the offset pool slots (giPool.js writeCover, giCover.js coverNode) and take no extra binding; independent of the brick / volume count (budget in design §10-7, the test counts these 4).
import { Light, AnalyticLightNode, NodeUpdateType, Vector2, Vector3 } from 'three/webgpu';
import { If, INFINITY, float, vec3, ivec2, ivec3, int, floor, exp2, mix, reflect, positionWorld, normalWorld, cameraPosition, normalize, texture, texture3D, uniform, renderGroup, all, greaterThanEqual, lessThan } from 'three/tsl';
import { probeGridIrradiance, biasedPoint, readPoint, BRICK_N } from './probeGridRead.tsl.js';
import { RELOCATE_MIN_FRONTFACE } from './probeVisibility.js';
import { coverShare, layerPoint } from './giCoverRead.js';

/** index texel: R = slot % SLOT_SPLIT, G = floor(slot / SLOT_SPLIT) (integers up to 2048 are exact in RGBA16F), B = bounce, A = 1 + level (0 = no brick in this cell) */
export const SLOT_SPLIT = 2048;

export class GIPoolLight extends Light {
  /** @param {any} pool GIPool of render/giPool.js: textures, layout and layering maps all come from it */
  constructor(pool) {
    super(0xffffff, 1);
    this.isGIPool = true;
    this.pool = pool;
    /** whether a covered point in a cell without a brick goes darker (1, auto placement running: a brick should be there, and it is not baked yet or was dropped because the pool is full, design §10-5) or stays as is (0, auto placement off: the game wants only its volumes,
     *  outside them is three's own light). Why not always darker: with auto placement off, the same "no volume" state would get darker after "a volume was placed then removed" (the pool still exists), so the picture would follow history;
     *  a wall tight against a game volume (the suggested box reaches only the visible faces, the wall is often half a cell outside the box) would also turn wholly into L0 x sky-visibility ratio, and probes in the volume would lose this wall's bounce. gi.js _frame writes it every frame */
    this.dark = 0;
    // the 4 texture nodes shared by all materials: swap .value in one place and the bindings of all materials change together (with each material building its own nodes the swap would not reach them)
    this.nodes = {
      index: texture3D(pool.index.show), sh: texture3D(pool.sh.show.texture),
      depth: texture(pool.depth.texture), offsets: texture(pool.offset.texture),
    };
  }
  /** capture reads the bake pool and bake index (true), otherwise the display set */
  useBake(on) {
    this.nodes.index.value = on ? this.pool.index.bake : this.pool.index.show;
    this.nodes.sh.value = (on ? this.pool.sh.bake : this.pool.sh.show).texture;
  }
}

class GIPoolNode extends AnalyticLightNode {
  static get type() { return 'GIPoolNode'; }
  constructor(light = null) {
    super(light);
    const g = renderGroup;
    this._origin = uniform(new Vector3()).setGroup(g); this._size = uniform(new Vector3(1, 1, 1)).setGroup(g);
    this._spacing = uniform(1).setGroup(g); this._shSlots = uniform(new Vector2(1, 1)).setGroup(g); this._zSub = uniform(5).setGroup(g);
    this._cols = uniform(1).setGroup(g); this._depthSize = uniform(new Vector2(1, 1)).setGroup(g);
    this._ocols = uniform(1).setGroup(g); this._coverOrigin = uniform(new Vector2(1e7, 1e7)).setGroup(g); this._coverMod = uniform(new Vector2()).setGroup(g);
    this._dark = uniform(0).setGroup(g);
    this.updateType = NodeUpdateType.RENDER;
  }
  update() {
    const p = this.light.pool;
    this._origin.value.copy(p.window.origin); this._size.value.copy(p.window.size); this._spacing.value = p.spacing;
    this._shSlots.value.set(p.layout.sx, p.layout.sy); this._zSub.value = BRICK_N * p.layout.sz;
    this._cols.value = p.layout.cols; this._depthSize.value.set(p.depth.width, p.depth.height);
    this._ocols.value = p.layout.ocols; this._coverOrigin.value.set(p.cover.x0, p.cover.z0); this._coverMod.value.set(p.cover.ox, p.cover.oz);
    this._dark.value = this.light.dark;
  }
  setup(builder) {
    const n = this.light.nodes, ctx = builder.context;
    ctx.lightProbeIrradiance ||= vec3().toVar('lightProbeIrradiance');
    ctx.lightProbePriority ||= INFINITY.negate().toVar('lightProbePriority');
    ctx.giKeep ||= float(1).toVar('giKeep');
    ctx.giCovKeep ||= float(0).toVar('giCovKeep');
    ctx.giCovCap ||= vec3(0).toVar('giCovCap');
    ctx.giCovHasCap ||= float(0).toVar('giCovHasCap');
    ctx.giSpecRad ||= vec3(0).toVar('giSpecRad');
    ctx.giCoverF ||= float(0).toVar('giCoverF');
    const V = normalize(cameraPosition.sub(positionWorld));
    // R selects the brick, the cell and the trilinear (the same point as inside the reader; the two sides of a wall on a brick face each look up their own block); P is for Chebyshev only
    const R = readPoint(positionWorld, normalWorld, this._spacing.mul(RELOCATE_MIN_FRONTFACE)).toConst();
    const P = biasedPoint(positionWorld, normalWorld, V, this._spacing).toConst();
    const B = this._spacing.mul(BRICK_N - 1);
    const Q = R.sub(this._spacing.mul(0.5)).toConst();   // the cell origin is offset by half a level-0 spacing (giPool.js GIPool.shift)
    const cell = floor(Q.div(B)).toConst(), rel = cell.sub(this._origin);
    If(all(greaterThanEqual(rel, vec3(0))).and(all(lessThan(rel, this._size))), () => {
      const wrap = cell.sub(this._size.mul(floor(cell.div(this._size))));   // ring modulo (negative cells also land in 0..size-1)
      const e = n.index.load(ivec3(wrap)).toConst();
      // a brick not yet baked in the bake index (giPool.js BAKE_DARK, bounce < 0): 0 indirect light, 0 fallback, its pool is not read (offsets and distance moments are not its own yet)
      If(e.a.greaterThan(0.5).and(e.b.lessThan(0)), () => {
        ctx.lightProbeIrradiance.assign(vec3(0));
        ctx.giKeep.assign(0);
        ctx.giCovKeep.assign(0);
        ctx.giCovHasCap.assign(0);
        ctx.giSpecRad.assign(vec3(0));
        ctx.giCoverF.assign(float(1));
        ctx.lightProbePriority.assign(INFINITY);
      }).ElseIf(e.a.greaterThan(0.5), () => {
        const slot = int(e.r.add(e.g.mul(SLOT_SPLIT)).add(0.5)).toConst();
        const s = this._spacing.mul(exp2(e.a.sub(1).round())).toConst(), Bl = s.mul(BRICK_N - 1);
        const sx = int(this._shSlots.x), sy = int(this._shSlots.y), cols = int(this._cols), ocols = int(this._ocols);
        const g = {
          sh: n.sh, depth: n.depth, offsets: n.offsets, spacing: s, depthSize: this._depthSize, zSub: int(this._zSub),
          origin: floor(Q.div(Bl)).mul(Bl).add(this._spacing.mul(0.5)),   // the origin of a level-l brick is computed from the point and not stored (a level-1 brick is written into the 8 cells it covers)
          shBase: ivec3(slot.mod(sx), slot.div(sx).mod(sy), slot.div(sx.mul(sy))).mul(BRICK_N),
          tile: ivec2(slot.mod(cols).mul(BRICK_N * BRICK_N), slot.div(cols).mul(BRICK_N)), otile: ivec2(slot.mod(ocols).mul(BRICK_N * BRICK_N), slot.div(ocols).mul(BRICK_N)),
        };
        // the layer is decided by the point pushed one texel along the normal (giCoverRead.js layerPoint), not by P with the view term: the layer of an outer wall face does not flip with the view angle
        const pool = this.light.pool, pc = { size: pool.cover.size, texel: pool.cover.texel, base: pool.coverBase }, L = layerPoint(positionWorld, normalWorld, pc.texel).toConst();
        // a sky probe stands for what a cell without a brick reads (below): L0 x openness under auto placement, plain L0 without it (GIPoolLight.dark)
        const cs = coverShare(n.offsets, L, normalWorld, this._coverOrigin, this._coverMod, pc), share = { ...cs, openSky: mix(float(1), cs.open, this._dark) };
        const hasBent = !!(builder.material?.transparent !== true && ctx.aoBentNormalWorld && ctx.aoScalarNode);
        const dirRatio = hasBent ? float(1).toVar() : null;
        const shDir = hasBent ? normalize(mix(normalWorld, ctx.aoBentNormalWorld, 0.5)).toConst() : normalWorld;
        const reflDir = reflect(V.negate(), normalWorld).toConst();
        const outAmb = { covMiss: float(0).toVar(), covKeep: float(0).toVar(), amb: vec3(0).toVar(), hasAmb: float(0).toVar(),
          reflDir, specIrr: vec3(0).toVar(),
          ...(hasBent && { bentNormal: ctx.aoBentNormalWorld, aoScalar: ctx.aoScalarNode, dirRatio }) };
        const r = probeGridIrradiance(g, R, P, positionWorld, normalWorld, shDir, share, outAmb).toConst();
        ctx.lightProbeIrradiance.assign(hasBent ? r.xyz.mul(e.b).mul(dirRatio) : r.xyz.mul(e.b));
        ctx.giKeep.assign(r.w);   // share no same-layer probe can see; the covered fallback is multiplied by the sky-visibility ratio (B channel of the layering map), and the two layers blend by f
        ctx.giCovKeep.assign(outAmb.covKeep);
        ctx.giCovCap.assign(outAmb.amb.mul(e.b).mul(outAmb.covMiss).mul(0.35));
        ctx.giCovHasCap.assign(outAmb.hasAmb);
        ctx.giSpecRad.assign(outAmb.specIrr.mul(e.b).div(Math.PI));
        ctx.giCoverF.assign(cs.f);
        // a fragment with a brick belongs to the pool: three's own meshes (the game's, and helper meshes bake adds to the scene at capture) no longer overlay it, regardless of light order
        ctx.lightProbePriority.assign(INFINITY);
      }).Else(() => {
        // a cell in the window without a brick (with auto placement running: first pass not done yet, or dropped because the pool is full): a covered point goes darker, fallback = L0 x sky-visibility ratio (design §10-5), and does not fall back to the roofless sky light (about 3 times brighter inside);
        // an open-air point keeps L0 x its openness (the ground at a wall foot loses the sky the wall hides). The same share f, sky and open as the fallback with a brick (giCoverRead.js coverShare). With auto placement off dark = 0 and the fallback stays 1 (GIPoolLight.dark)
        const pool = this.light.pool, pc = { size: pool.cover.size, texel: pool.cover.texel, base: pool.coverBase };
        const share = coverShare(n.offsets, layerPoint(positionWorld, normalWorld, pc.texel).toConst(), normalWorld, this._coverOrigin, this._coverMod, pc);
        ctx.giKeep.assign(float(1).sub(this._dark.mul(float(1).sub(share.f.mul(share.sky).add(share.f.oneMinus().mul(share.open))))));   // = f·sky + (1 − f)·open, 1 when dark = 0
        ctx.giCovKeep.assign(0);
        ctx.giCovHasCap.assign(0);
        ctx.giSpecRad.assign(vec3(0));
        ctx.giCoverF.assign(float(0));
      });
    });
  }
}

GIPoolLight.registerNode(GIPoolNode);
