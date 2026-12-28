// The fog's volume (modules/fog owns it and the numbers): a grid of cells over the main camera's view, x and y one cell per 16 pixels, z 64 slices spread
// exponentially out to `distance` metres. Compute passes fill it every frame and the scene's fogNode reads it (render/fx/fog.tsl.js):
//   inject     one thread per cell: the medium at the cell (density thinning with height, the weather in it) and the light it scatters toward the camera
//              (the sun along the Henyey-Greenstein phase times its visibility, the point and spot lights the module picked along their own phase and
//              falloff, a shadowed spot times its own map's visibility, plus the isotropic sky light), at a point that moves inside the cell every
//              frame, blended into the cell's history: the cell's centre projected with last frame's camera, read from last frame's cells (UE's history 0.9);
//              also, per tail column (4 per cell edge), the sun's visibility past `distance`, blended into its own history the same way
//   integrate  one thread per column, front to back: Hillaire 2015's energy-conserving step, so texel i holds (scattered light, transmittance) up to the
//              far side of slice i; it also copies each injected cell into the history texture the next frame's inject reads
//   tailCopy   one thread per tail column: the tail's visibility into its history texture
//   sample     per fragment: read the slice in front of the surface and fill the rest of the way to the surface in closed form from that slice's own medium
// Sources: Wronski 2014 (Assassin's Creed IV volumetric fog), Hillaire 2015 (Frostbite physically based volumetric rendering), UE's volumetric fog defaults.
// Why the temporal blend: one sample per cell makes each cell a point sample of a shadow edge that runs through it, so a column's border lands a whole cell
// either way (16 px steps). The moving point with the history averages the cell over some 10 frames, so a cell holds the share of it that is lit.
// Why the history is a third texture the integrate pass copies into, not two inject textures taking turns: the fragment side reads the inject texture (the
// fill) and a material does not follow a texture rebound later (the next paragraph), so the texture it reads must stay the same object.
// Why the textures are allocated at the largest grid (160 x 90 x 64) and the grid in use is a uniform: a material that has no node of its own does not pick up a
// texture rebound later (three 0.187 refreshes only its shared groups), so a window resize that made new textures would leave the scene reading the old ones.
// Why the main camera's matrix and positionWorld instead of screenUV: a reflection, a CubeCamera or a second viewport lands on the right cell or, outside the
// main camera's view, falls back to the analytic fog of the same medium.
import { HalfFloatType, NearestFilter, RedFormat, RGBAFormat, Storage3DTexture, StorageTexture, UnsignedByteType } from 'three/webgpu';
import { Fn, If, Loop, float, int, vec2, vec3, vec4, ivec2, ivec3, uniform, uniformArray, globalId, smoothstep, storageTexture3D, texture3D, texture3DLoad, textureLoad, textureStore, texture, screenSize,
  screenCoordinate, interleavedGradientNoise, hash, select, exp, exp2, log2, max, min, mix, dot, atan, tan } from 'three/tsl';
import { bandInterval, phase, WEATHER_FLOOR } from './fog.tsl.js';
import { sunVisibility, inUnit } from './sunVisibility.tsl.js';

/** Slices along the view, the cell size in pixels and the largest grid (UE's and Wronski's numbers; the cap keeps 1440p and 4K at the 1080p-ish cost) */
export const Z = 64, CELL = 16, MAX_W = 160, MAX_H = 90;
/** The 3D textures the volume keeps (inject, integrated, history), for the memory it reports */
export const VOLUMES = 3;
/** Point and spot lights the inject pass reads a frame, and how many of them may be shadowed spots reading their own map (§4.6 spotVisibility) */
export const LAMPS = 16, SPOT_MAPS = 4;
/** Lamps whose ray-traced visibility the volume stores: lampVis is one RGBA8 texel per cell, one channel per lamp, so 4 is a hard limit */
export const RAY_LAMP_SLOTS = 4;
const radical = (i, b) => { let f = 1, r = 0; for (; i > 0; i = Math.floor(i / b)) { f /= b; r += f * (i % b); } return r; };
// z: the 8 slice offsets in bit-reversed order, so any 2, 4 or 8 frames in a row spread over the slice
const Z8 = [0, 4, 2, 6, 1, 5, 3, 7].map(k => (k + 0.5) / 8);
/** Where frame n samples inside a cell, each axis in [0, 1): x and y Halton(2, 3) over 16 frames, z 8 stratified offsets. Every cell turns the set by its own
 *  random shift, so neighbouring cells do not sample the same corner in the same frame (one frame's error would line up across the picture)
 *  @param {number} n @param {{ set: (x: number, y: number, z: number) => any }} out */
export function jitterOf(n, out) { const i = (n % 16) + 1; return out.set(radical(i, 2), radical(i, 3), Z8[n % 8]); }
// sun visibility samples per column past `distance`, out to the end of the shadow maps: the analytic tail is shadowed by their mean. Sample i lies in the i-th
// quarter of that span at an offset that moves every frame (seq.z turned by the column's own shift) and each quarter keeps the history weight of the cells:
// at one fixed depth per quarter the mean could only take the values 0, 1/4 ... 1, and over a sky where a far ridge's shadow thins out with height it
// changed by a whole quarter between two rows, a ladder of 5-16/255 steps across the sky (the shift per column keeps the rungs from lining up while the
// history fills)
const TAIL = 4;
// the tail's columns are SUB x SUB per cell (4 px at 16 px cells): its samples are read bilinearly, and where a neighbouring column's ray clears an edge the
// fragment's ray hits (a ridge top), the lit sample bleeds over the face for as far as one column reaches; at one per cell that was a 16 px bright band
const SUB = 4;
// lamps: a cell whose stretch of its jittered ray passes within NEAR cell widths of a lamp averages NEAR_RAYS rays over its face for that lamp (lampLight).
// NEAR 5: with one ray beyond 1.5 widths the cells down a spot's cone, where its edge crosses them, still differed by up to 16/255 between two settled
// frames; 4 rays instead of 16 there were noisier and no cheaper
const NEAR = 5, NEAR_RAYS = 16;
export const KNEE = 4;   // metres: the depth spread d(t) = KNEE * (2^(t log2(1 + distance / KNEE)) - 1) is near linear inside it and near logarithmic beyond

/** World point p through a view-projection matrix: its uv (0-1 across the view) and whether it is in front of that camera and inside its view */
const project = (viewProj, p) => { const h = viewProj.mul(vec4(p, 1)), uv = h.xy.div(h.w).mul(0.5).add(0.5); return { uv, seen: h.w.greaterThan(0).and(inUnit(uv)) }; };
/** A compute thread's id inside a w x h grid (the dispatch rounds up to whole workgroups) */
const within = (g, w, h) => float(g.x).lessThan(w).and(float(g.y).lessThan(h));

/**
 * The volume over the module's value bags. Compute passes read their own uniforms (three's default group: a dispatch uploads it each time); the fragment side
 * reads render-group ones (uniforms.tsl.js says why), so each value has one node per side.
 * @param {any} engine
 * @param {Record<string, { value: any }>} S the medium and light (render/fx/fog.tsl.js fogNodes)
 * @param {{ distance: { value: number }, grid: { value: any }, camPos: { value: any }, projInv: { value: any }, camWorld: { value: any }, viewProj: { value: any },
 *   on: { value: number }, jitter: { value: number }, shadowed: { value: number }, tailFar: { value: number }, seq: { value: any }, prevViewProj: { value: any },
 *   prevCamPos: { value: any }, history: { value: number } }} P the volume's own values, kept current by the module: seq is this frame's jitterOf(); history the
 *   weight last frame's cells keep (0 = none: the camera cut or jumped, the grid or `distance` changed, the volume was off)
 * @param {{ count: { value: number }, pos: any[], col: any[], dir: any[], cone: any[] }} L the lamps (LAMPS Vector4s per array, the first count in use), filled by the module
 * @param {(o: { value: any }) => any} renderNode a render-group node over a { value } object
 * @param {((p: any, turn: any) => any) | null} [skyShare] the share of the sky the air at world point p sees (modules/fog/skyCover.js), scaling the sky light per cell; null = all of it
 */
export function froxelVolume(engine, S, P, L, renderNode, skyShare = null) {
  const make = () => { const t = new Storage3DTexture(MAX_W, MAX_H, Z); t.type = HalfFloatType; t.generateMipmaps = false; return t; };
  // mipmaps off: Storage3DTexture allocates a whole mip chain and never fills it, and a grazing view's large derivatives then read the empty mip 1 (a black line on the ground)
  const injTex = make(), intTex = make(), histTex = make();
  // per column, the sun's visibility in TAIL quarters of the span from `distance` to `tailFar` (the shadow maps' reach): the analytic fog past the volume is shadowed with it;
  // and the copy of it the next frame's inject pass reads as its history (the same reason as histTex: the fragment side keeps reading tailTex)
  const make2 = () => { const t = new StorageTexture(MAX_W * SUB, MAX_H * SUB); t.type = HalfFloatType; t.generateMipmaps = false; return t; };
  const tailTex = make2(), tailHist = make2();
  const cu = o => uniform(o.value).onRenderUpdate(() => o.value);
  // native rayQuery visibility (packages/native/src/quality.js): 4-frame interleaved sun (R8) and ultra local-light (RGBA8) volumes; null on 3.x / non-RT GPUs
  const ray = engine.renderer?.fogRayVisibility ?? null;
  const makeVis = format => { const t = new Storage3DTexture(MAX_W, MAX_H, Z); t.format = format; t.type = UnsignedByteType; t.minFilter = t.magFilter = NearestFilter; t.generateMipmaps = false; return t; };
  const sunVisTex = ray ? makeVis(RedFormat) : null, sunVisHist = ray ? makeVis(RedFormat) : null;
  const lampVisTex = ray ? makeVis(RGBAFormat) : null, lampVisHist = ray ? makeVis(RGBAFormat) : null;
  const K = Object.fromEntries(Object.entries({ ...S, ...P }).map(([k, o]) => [k, cu(o)]));
  const weather = cu(engine.gfx.uniforms.uWeatherFog);
  // the shadow maps' 0-1 depth as the plain convention (0 at near): a reversed depth buffer (core/engine/browserHost.js) stores and projects 1 - z, for maps
  // too (three's ShadowNode reverses the shadow camera), and the spot test below is written for near = 0 (the sun's: sunVisibility.tsl.js). Read at build: the backend never changes after init
  const reversed = !!engine.renderer?.reversedDepthBuffer, fwd = z => (reversed ? z.oneMinus() : z);
  const logD = d => log2(d.div(KNEE).add(1));
  const dOfT = (t, ld) => exp2(t.mul(ld)).sub(1).mul(KNEE);

  /** A spot light's map test at world point p: 0 shadowed, 1 lit or outside its view (the cone's own falloff darkens there). The same one-depth read as
   *  the sun's (sunVisibility.tsl.js) through the spot's perspective matrix, compared as distances along the spot's view: both depths linearised (WebGPU's 0-1 depth,
   *  z = far (d - near) / (d (far - near))), with a bias of one and a half texels' width at that distance. A bias in the stored 0-1 depth would be metres
   *  near the far plane and nothing near the spot, because perspective depth crowds toward far */
  const spotTest = shadow => {
    const m = uniform(shadow.matrix), size = uniform(shadow.mapSize);
    const near = uniform(0).onRenderUpdate(() => shadow.camera.near), far = uniform(0).onRenderUpdate(() => shadow.camera.far);
    const texel = uniform(0).onRenderUpdate(() => 2 * Math.tan(shadow.camera.fov * Math.PI / 360) / shadow.mapSize.x);
    const depth = shadow.map.depthTexture;
    return p => {
      const s = m.mul(vec4(p, 1)), c = s.xyz.div(s.w), uv = vec2(c.x, c.y.oneMinus());
      const inside = inUnit(uv).and(s.w.greaterThan(0)).and(fwd(c.z).lessThan(1));
      const d = fwd(textureLoad(depth, ivec2(uv.mul(size).floor().clamp(vec2(0), size.sub(1)))).x);
      const stored = near.mul(far).div(far.sub(d.mul(far.sub(near))));   // s.w is the point's own distance along the spot's view (perspective w = -viewZ)
      return select(inside.and(s.w.sub(s.w.mul(texel).mul(1.5)).greaterThan(stored)), float(0), float(1));
    };
  };

  // the lamps (the module fills them every frame, LAMPS at most): position and cutoff distance, colour x intensity and decay, the spot's axis, and
  // (cos of the cone's edge, cos of where the penumbra starts, the spot map's index or -1); a point light's cone is (-2, -1): every direction is inside
  const lamp = { count: cu(L.count), pos: uniformArray(L.pos, 'vec4'), col: uniformArray(L.col, 'vec4'), dir: uniformArray(L.dir, 'vec4'), cone: uniformArray(L.cone, 'vec4') };

  /** The stretch ta..tb of the ray from the volume camera along dir, cut to the inside of a spot's cone (apex at rel from the camera, axis ax, cos of the
   *  edge c; c < -1 is a point light: the stretch whole). [lo, hi], hi <= lo when the stretch misses the cone. Where the cone is narrower than the cell, a
   *  sample drawn along the whole stretch fell outside it more often than not, and the 1/d^2 weight of the ones inside made the apex flicker.
   *  On the line x = t dir - rel (from the apex) the double cone is (ax.x)^2 >= c^2 |x|^2, a quadratic A t^2 + 2 B t + C >= 0; the spot's half is ax.x >= 0.
   *  A > 0 (the line runs within the cone's angle of the axis): it leaves one half and enters the other, the spot's half is past the far root when the line
   *  runs along the axis (ax.dir > 0), before the near root when against it, and with no root the line is inside the double cone throughout, the half split
   *  where ax.x = 0. A < 0: the chord between the roots, when it lies in the spot's half */
  const coneSpan = (rel, dir, ax, c, ta, tb) => {
    const ad = dot(ax, dir), aw = dot(ax, rel).negate(), c2 = c.mul(c);
    const A0 = ad.mul(ad).sub(c2), A = select(A0.abs().lessThan(1e-6), select(A0.lessThan(0), float(-1e-6), float(1e-6)), A0);
    const B = ad.mul(aw).add(c2.mul(dot(dir, rel))), C = aw.mul(aw).sub(c2.mul(dot(rel, rel)));
    const disc = B.mul(B).sub(A.mul(C)), sq = max(disc, 0).sqrt();
    // the roots without cancellation: q = -(B + sign(B) sqrt(disc)) adds two terms of one sign, the roots are q / A and C / q (a small |A| makes -B + sqrt(disc) a difference of
    // nearly equal numbers); B = 0 takes the + sign, and q = 0 (then C = 0 too, both roots 0) is kept off 0 for the division
    const q = B.add(select(B.lessThan(0), sq.negate(), sq)).negate(), qs = select(q.abs().lessThan(1e-12), float(-1e-12), q), r1 = qs.div(A), r2 = C.div(qs);
    const tlo = min(r1, r2), thi = max(r1, r2), split = aw.negate().div(select(ad.abs().lessThan(1e-6), float(1e-6), ad)), far = float(1e9), has = disc.greaterThanEqual(0);
    const wideLo = select(ad.greaterThan(0), select(has, thi, split), far.negate()), wideHi = select(ad.greaterThan(0), far, select(has, tlo, split));
    const inHalf = aw.add(ad.mul(tlo.add(thi).mul(0.5))).greaterThanEqual(0).and(has);
    const lo = select(c.lessThan(-1), ta, select(A.greaterThan(0), wideLo, select(inHalf, tlo, far)));
    const hi = select(c.lessThan(-1), tb, select(A.greaterThan(0), wideHi, select(inHalf, thi, far.negate())));
    return [max(lo, ta), min(hi, tb)];
  };

  /** The light the lamps scatter toward the camera, averaged over one cell: per lamp three's own falloff (1 / max(d^decay, 0.01), the cutoff window when
   *  distance > 0), its spot cone (smoothstep from the edge to the penumbra), its map's visibility for a shadowed spot, and the HG phase of the angle between
   *  the light's travel and the way to the camera. cell: the cell's corner in grid units; j: this frame's place in the cell, each axis in [0, 1); p0: that
   *  place in the world and dir0 the ray through it; ta, tb: the slice's distances from the volume camera; rayAt: the unit ray through a grid position; spots: the spot map tests, index = cone.z.
   *  Why not the cell's one point, as for the sun: near a lamp the falloff changes by orders of magnitude inside one cell (at 15 m a cell is 0.4 x 0.4 x
   *  1 m and may hold the lamp itself), and a spot's cone is narrower than the cell at its apex, so a point that moves through the cell every frame landed
   *  near the lamp, or inside the cone, now and then, and the history never settled there: the cells round the point light and the spot's apex stayed
   *  26-40/255 noisy after the blend. The remedies:
   *  - along each ray the point is drawn with density proportional to 1/d^2 to the lamp (equiangular sampling, Kulla and Fajardo 2012: u through the
   *    angle the stretch spans as seen from the lamp), so the falloff over that density is a constant of the stretch, its exact 1/d^2 mean;
   *  - a spot's samples are drawn only on the part of the ray inside its cone (coneSpan), so the cone's edge along the ray costs no variance either;
   *  - several rays spread over the cell's face (a 4 x 4 grid turned by j) instead of one, so what is left, how much of
   *    the cone each ray meets and how close it passes, is averaged inside the frame instead of over the history */
  const lampLight = (cell, j, p0, dir0, ta, tb, rayAt, spots, myTurn, prevLampVis, nextLampVis) => {
    const sum = vec3(0).toVar();
    const width = rayAt(cell.add(vec2(1.5, 0.5))).sub(rayAt(cell.add(0.5))).length();   // the cell's width per metre of distance
    const pickSlot = (v, s) => select(s.lessThan(0.5), v.x, select(s.lessThan(1.5), v.y, select(s.lessThan(2.5), v.z, v.w)));
    const applySpots = (att, cn, p) => spots.forEach((test, m) => { If(cn.z.equal(m), () => { att.mulAssign(mix(float(1), test(p), K.shadowed)); }); });
    // the loop runs to the count in use (0 lamps: no iteration): with a fixed 16-iteration loop and every map read, a frame with no lamp cost twice the
    // inject pass it had before lamps
    Loop({ start: int(0), end: int(lamp.count), type: 'int', condition: '<' }, ({ i }) => {
      const pr = lamp.pos.element(i), cd = lamp.col.element(i), ax = lamp.dir.element(i), cn = lamp.cone.element(i);
      const rel = pr.xyz.sub(K.camPos), tc0 = dot(rel, dir0);
      // only the cells near the lamp take the rays: farther, the falloff and the cone's edge hardly change across a cell and the one point the sun uses
      // is enough (equiangular sampling and the cone cut for every lamp in every cell cost 2.6 times the lamps' part of the inject pass).
      // shortcut: the test and the inner loop alone make 16 lamps cost 0.27 -> 0.43 ms at 1080p even where no cell is near; move the near cells' rays to a
      // pass of their own dispatched round each lamp if lamp-heavy scenes need the time back
      const near = rel.sub(dir0.mul(tc0.clamp(ta, tb))).length().lessThan(width.mul(max(tc0, ta)).mul(NEAR)), n = select(near, int(NEAR_RAYS), int(1));
      const lv = float(1).toVar(), visWSum = float(0).toVar(), attSum = float(0).toVar();
      const useRay = ray ? cn.w.greaterThanEqual(0) : null;
      if (ray) {
        If(useRay.and(myTurn.not()), () => { lv.assign(pickSlot(prevLampVis, cn.w)); });
      }
      // its own index name: the inner loop's default 'i' would shadow the lamp's in the WGSL
      Loop({ start: int(0), end: n, type: 'int', condition: '<', name: 'r' }, ({ r: k }) => {
        // the far cell's one point, or this ray's: the point and the weight of its falloff
        const p = vec3(p0).toVar(), dir = vec3(dir0).toVar(), w = float(1).toVar();
        If(near, () => {
          dir.assign(rayAt(cell.add(vec2(float(k.mod(4)), float(k.div(4))).add(j.xy).div(4))));
          // the lamp's foot on the ray (tc) and its distance from the ray (hs: kept off 0.1 m, a ray through the lamp itself would put every sample at the lamp; the 0.01 floor of the falloff is the same 10 cm); the angles a0, a1 of the part of
          // the stretch inside the cone, seen from the lamp; t = tc + hs tan(angle) spreads the samples as 1/d^2
          const tc = dot(rel, dir), hs = max(rel.sub(dir.mul(tc)).length(), 0.1), [lo, hi] = coneSpan(rel, dir, ax.xyz, cn.x, ta, tb);
          const a0 = atan(lo.sub(tc).div(hs)), a1 = max(atan(hi.sub(tc).div(hs)), a0), u = j.z.add(float(k).mul(0.618034)).fract();
          const t = tc.add(hs.mul(tan(mix(a0, a1, u)))).clamp(lo, max(hi, lo));
          p.assign(K.camPos.add(dir.mul(t)));
          // the falloff over the sample's density, divided by the stretch's length and the rays: d^2 (a1 - a0) / (hs (tb - ta) NEAR_RAYS) with d^2 = hs^2 + (t - tc)^2, so w is bounded
          // however close the ray passes; for decay 2 the ray's exact mean of 1 / max(d^2, 0.01) whatever u when the ray passes at 10 cm or more; another decay is unbiased, not exact
          w.assign(a1.sub(a0).div(hs.mul(max(tb.sub(ta), 1e-6)).mul(NEAR_RAYS)).mul(hs.mul(hs).add(t.sub(tc).pow(2))));
        });
        const toL = pr.xyz.sub(p), dist = toL.length(), l = toL.div(max(dist, 1e-4));
        const fall = float(1).div(max(dist.pow(cd.w), 0.12)).mul(w);
        const att = select(pr.w.greaterThan(0), fall.mul(dist.div(pr.w).pow(4).oneMinus().clamp(0, 1).pow(2)), fall)
          .mul(smoothstep(cn.x, cn.y, dot(l.negate(), ax.xyz))).toVar();
        // a point outside the cone or reach skips the map read and the phase
        If(att.greaterThan(0), () => {
          if (ray) {
            If(useRay, () => {
              const vSample = float(lv).toVar();
              If(myTurn, () => {
                vSample.assign(select(K.shadowed.greaterThan(0.5), ray.segment(p, pr.xyz), float(1)));
                visWSum.addAssign(att.mul(vSample));
                attSum.addAssign(att);
              });
              att.mulAssign(mix(float(1), vSample, K.shadowed));
            }).Else(() => applySpots(att, cn, p));
          } else applySpots(att, cn, p);
          sum.addAssign(cd.rgb.mul(att.mul(phase(dot(dir, l), K.anisotropy))));
        });
      });
      if (ray) {
        If(useRay.and(myTurn), () => {
          const cellVis = select(attSum.greaterThan(0), visWSum.div(max(attSum, 1e-12)), float(1));
          nextLampVis.assign(vec4(
            select(cn.w.lessThan(0.5), cellVis, nextLampVis.x),
            select(cn.w.greaterThanEqual(0.5).and(cn.w.lessThan(1.5)), cellVis, nextLampVis.y),
            select(cn.w.greaterThanEqual(1.5).and(cn.w.lessThan(2.5)), cellVis, nextLampVis.z),
            select(cn.w.greaterThanEqual(2.5), cellVis, nextLampVis.w),
          ));
        });
      }
    });
    return sum;
  };

  /** The inject pass, built for one visibility source ({ shadows, cascades, ray }, see visibility() below) or null for an unshadowed sun, and the shadowed
   *  spots' shadows (SPOT_MAPS at most, in the order of their cone.z index) */
  const injectPass = (src, spotShadows) => {
    const vis = src && !src.ray ? sunVisibility(engine, src, { camPos: K.camPos, camForward: K.camWorld.mul(vec4(0, 0, -1, 0)).xyz.normalize(), uniformOf: read => uniform(read()).onRenderUpdate(read) }) : null, spots = spotShadows.map(spotTest);
    const node = Fn(() => {
      const g = globalId;
      If(within(g, K.grid.x, K.grid.y), () => {
        const ld = logD(K.distance), rayOf = at => { const vh = K.projInv.mul(vec4(at.div(K.grid).mul(2).sub(1), 0.5, 1)); return K.camWorld.mul(vec4(vh.xyz.div(vh.w), 0)).xyz.normalize(); };
        // this frame's point in the cell: the frame's offset turned by the cell's own shift (jitterOf); jitter 0 takes the centre every frame
        // raySeq advances once per 4-frame interleave turn so mod-4 cells cycle cleanly through all 16 Halton XY and 8 Z8 offsets
        const seed = g.x.add(g.y.mul(997)).add(g.z.mul(7919));
        const shift = vec3(hash(seed), hash(seed.add(104729)), hash(seed.add(209459)));
        const j = mix(vec3(0.5), K.seq.add(shift).fract(), K.jitter);
        const dir = rayOf(vec2(g.xy).add(j.xy));
        const p = K.camPos.add(dir.mul(dOfT(float(g.z).add(j.z).div(Z), ld)));
        const jRay = ray ? mix(vec3(0.5), K.raySeq.add(shift).fract(), K.jitter) : j;
        const dirRay = ray ? rayOf(vec2(g.xy).add(jRay.xy)) : dir;
        const pRay = ray ? K.camPos.add(dirRay.mul(dOfT(float(g.z).add(jRay.z).div(Z), ld))) : p;
        let sigmaT = K.density.div(max(weather, WEATHER_FLOOR)).mul(exp(K.falloff.negate().mul(max(p.y.sub(K.height), 0))));
        const resetVis = ray ? K.history.lessThan(0.01).or(K.jitter.lessThan(0.5)) : null;
        const myTurn = ray ? resetVis.or(int(g.x).add(int(g.y)).add(int(g.z)).add(int(K.frame)).mod(4).equal(0)) : null;
        const gi3 = ray ? ivec3(int(g.x), int(g.y), int(g.z)) : null;
        const V = float(1).toVar();
        if (src?.ray) {
          If(K.shadowed.greaterThan(0.5), () => {
            const vSun = float(1).toVar();
            If(myTurn, () => {
              vSun.assign(src.ray.segment(pRay, pRay.add(K.sunDirection.mul(1e4))));
            }).Else(() => {
              vSun.assign(texture3DLoad(sunVisHist, gi3).x);
            });
            // shortcut: interleaved V is not reprojected, so shaft edges trail by ~2x under fast camera motion; reproject with prevViewProj like inject history if motion trail exceeds budget
            storageTexture3D(sunVisTex, g, vec4(vSun, 0, 0, 0)).toStack();
            V.assign(vSun);
          });
        } else if (vis) {
          V.assign(mix(float(1), vis(p), K.shadowed));
        }
        const sunL = K.sunRadiance.mul(V.mul(phase(dot(dir, K.sunDirection), K.anisotropy)));
        const prevLampVis = ray ? select(resetVis, vec4(1), texture3DLoad(lampVisHist, gi3)) : null;
        const nextLampVis = ray ? vec4(prevLampVis).toVar() : null;
        const lampL = lampLight(vec2(g.xy), j, p, dir, dOfT(float(g.z).div(Z), ld), dOfT(float(g.z).add(1).div(Z), ld), rayOf, spots, myTurn, prevLampVis, nextLampVis);
        if (ray) storageTexture3D(lampVisTex, g, nextLampVis).toStack();
        // the sky light the cell's air sees: a room's air only the share its roof and walls leave open (skyShare), the open air all of it
        const skyL = skyShare ? K.ambient.mul(skyShare(p, j.x)) : K.ambient;
        if (K.bandWidth) {
          const near = dOfT(float(g.z).div(Z), ld), far = dOfT(float(g.z).add(1).div(Z), ld);
          const [a, b] = bandInterval(K, K.camPos, dir, near, far);
          sigmaT = sigmaT.mul(b.sub(a).div(far.sub(near).max(1e-6)));
        }
        const cur = vec4(sunL.add(lampL).add(skyL).mul(vec3(K.albedo)).mul(sigmaT), sigmaT);
        // the history: the cell's centre where last frame's camera saw it, read from last frame's cells (the same medium and light moved to this
        // frame's grid). Outside last frame's volume the cell starts again from this sample (UE takes extra samples there: shortcut: one sample, a cell newly in
        // view is blocky for a few frames; worth more samples if a fast turn shows it)
        const c0 = K.camPos.add(rayOf(vec2(g.xy).add(0.5)).mul(dOfT(float(g.z).add(0.5).div(Z), ld)));
        const { uv: puv, seen: inView } = project(K.prevViewProj, c0), pz = logD(c0.sub(K.prevCamPos).length()).div(ld), seen = inView.and(pz.lessThan(1));
        // Catmull-Rom across x and y, linear in z: a moving camera resamples the history between texels every frame, and a plain trilinear read is a tent filter
        // applied again each frame that softens shaft edges while the camera moves (60 fps, 1.4 m/s: 36/255 at the colonnade's column edges). Five trilinear
        // reads (Jimenez's 5-tap form: the four corner taps dropped, their weight is small), each clamped half a texel inside the grid in use; the result
        // clamped at 0, the overshoot of the cubic must not make negative light or medium
        const hist = (x, y) => texture3D(histTex, vec3(vec2(x, y).clamp(vec2(0.5), K.grid.sub(0.5)).div(vec2(MAX_W, MAX_H)), pz)).level(0);
        const tp = puv.mul(K.grid), t1 = tp.sub(0.5).floor().add(0.5), fr = tp.sub(t1);
        const w0 = fr.mul(fr.mul(fr.mul(-0.5).add(1)).sub(0.5)), w1 = fr.mul(fr).mul(fr.mul(1.5).sub(2.5)).add(1);
        const w2 = fr.mul(fr.mul(fr.mul(-1.5).add(2)).add(0.5)), w3 = fr.mul(fr).mul(fr.mul(0.5).sub(0.5)), w12 = w1.add(w2);
        const t0 = t1.sub(1), t3 = t1.add(2), t12 = t1.add(w2.div(w12));
        const cw = [[t12.x, t0.y, w12.x.mul(w0.y)], [t0.x, t12.y, w0.x.mul(w12.y)], [t12.x, t12.y, w12.x.mul(w12.y)], [t3.x, t12.y, w3.x.mul(w12.y)], [t12.x, t3.y, w12.x.mul(w3.y)]];
        const old = max(cw.reduce((acc, [x, y, w]) => acc.add(hist(x, y).mul(w)), vec4(0)).div(cw.reduce((acc, [, , w]) => acc.add(w), float(0))), vec4(0));
        // the history's sunlight was scattered toward last frame's camera: turned toward this frame's by the phase ratio at the cell's centre (the sky light
        // is isotropic and taken out first). Without it a sideways move left the history's view angle behind: near the sun, where the phase is steep, the
        // colonnade's shaft row came out up to 18/255 off over half the picture at 60 fps and 1.4 m/s, while an isotropic medium showed no trail
        const sky = skyL.mul(vec3(K.albedo)).mul(old.a);
        const turn = phase(dot(c0.sub(K.camPos).normalize(), K.sunDirection), K.anisotropy).div(max(phase(dot(c0.sub(K.prevCamPos).normalize(), K.sunDirection), K.anisotropy), 1e-6));
        // only the sun's share is turned: the history does not keep the sun and the lamps apart, so this frame's split of the cell's light stands in for
        // it. shortcut: the lamps' own phase is not turned, a sideways move near a lamp with a steep phase trails a little more; worth a per-lamp turn if seen
        const sunSum = sunL.x.add(sunL.y).add(sunL.z), share = sunSum.div(max(sunSum.add(lampL.x).add(lampL.y).add(lampL.z), 1e-6));
        const kept = vec4(max(old.rgb.sub(sky), vec3(0)).mul(mix(float(1), turn, share)).add(sky), old.a);
        storageTexture3D(injTex, g, mix(cur, kept, select(seen, K.history, float(0)))).toStack();
        // the cell's first SUB x SUB threads, one tail column each: the sun's visibility at TAIL depths past the volume, out to the shadow maps' reach
        If(g.z.lessThan(SUB * SUB), () => {
          const t = ivec2(g.xy).mul(SUB).add(ivec2(int(g.z).mod(SUB), int(g.z).div(SUB)));
          const tn = vec2(t).add(0.5).div(K.grid.mul(SUB)).mul(2).sub(1), th = K.projInv.mul(vec4(tn, 0.5, 1));
          const tdir = K.camWorld.mul(vec4(th.xyz.div(th.w), 0)).xyz.normalize(), span = max(K.tailFar.sub(K.distance), 0);
          const tShift = hash(t.x.add(t.y.mul(7919)).add(31337));
          const tz = mix(float(0.5), K.seq.z.add(tShift).fract(), K.jitter);
          const tzRay = ray ? mix(float(0.5), K.raySeq.z.add(tShift).fract(), K.jitter) : tz;
          // its history: the column's ray at the middle of the span where last frame's camera saw it (a far span: the camera's turn moves it, its step hardly)
          const { uv: puv, seen } = project(K.prevViewProj, K.camPos.add(tdir.mul(K.distance.add(span.mul(0.5)))));
          const tg = K.grid.mul(SUB), old = texture(tailHist, puv.mul(tg).clamp(vec2(0.5), tg.sub(0.5)).div(vec2(MAX_W * SUB, MAX_H * SUB))).level(0);
          if (src?.ray) {
            const outTail = vec4(1).toVar(), keep = select(seen, K.history, float(0));
            If(K.shadowed.greaterThan(0.5).and(span.greaterThan(0)), () => {
              const res = [old.x, old.y, old.z, old.w].map((o, q) => {
                const val = float(o).toVar();
                If(resetVis.or(seen.not()).or(t.x.add(t.y).add(q).add(int(K.frame)).mod(4).equal(0)), () => {
                  const pt = K.camPos.add(tdir.mul(K.distance.add(span.mul(tzRay.add(q).div(TAIL)))));
                  val.assign(mix(src.ray.segment(pt, pt.add(K.sunDirection.mul(1e4))), o, keep));
                });
                return val;
              });
              outTail.assign(vec4(res[0], res[1], res[2], res[3]));
            });
            textureStore(tailTex, t, outTail).toStack();
          } else {
            const at = i => (vis ? mix(float(1), vis(K.camPos.add(tdir.mul(K.distance.add(span.mul(tz.add(i).div(TAIL)))))), K.shadowed) : float(1));
            textureStore(tailTex, t, mix(vec4(at(0), at(1), at(2), at(3)), old, select(seen, K.history, float(0)))).toStack();
          }
        });
      });
    })().computeKernel([4, 4, 4]);
    node.setName('fog.inject');
    return node;
  };

  // one thread per column; the next slice's read is issued before this slice's maths so the column's 64 dependent reads overlap instead of queueing
  const integrate = Fn(() => {
    const g = globalId;
    If(within(g, K.grid.x, K.grid.y), () => {
      const x = int(g.x), y = int(g.y), ld = logD(K.distance);
      const S = vec3(0).toVar(), T = float(1).toVar(), d0 = float(0).toVar(), cur = texture3DLoad(injTex, ivec3(x, y, int(0))).toVar();
      Loop(Z, ({ i }) => {
        const next = texture3DLoad(injTex, ivec3(x, y, min(i.add(1), int(Z - 1)))).toVar();
        const d1 = dOfT(float(i).add(1).div(Z), ld), st = max(cur.a, 1e-6), tr = exp(st.negate().mul(d1.sub(d0)));
        S.addAssign(T.mul(cur.rgb.sub(cur.rgb.mul(tr)).div(st)));   // Hillaire 2015: (s - s e^(-st d)) / st, the light scattered inside the slice
        T.mulAssign(tr);
        storageTexture3D(intTex, ivec3(x, y, i), vec4(S, T)).toStack();
        storageTexture3D(histTex, ivec3(x, y, i), cur).toStack();   // the next frame's history (the inject pass cannot read and write one texture)
        if (ray) {
          storageTexture3D(sunVisHist, ivec3(x, y, i), texture3DLoad(sunVisTex, ivec3(x, y, i))).toStack();
          storageTexture3D(lampVisHist, ivec3(x, y, i), texture3DLoad(lampVisTex, ivec3(x, y, i))).toStack();
        }
        d0.assign(d1); cur.assign(next);
      });
    });
  })().computeKernel([8, 8, 1]);
  integrate.setName('fog.integrate');

  // the tail columns into the next frame's tail history, one thread per column (inside integrate, 16 copies queued behind each column's 64 slices cost
  // more than this pass)
  const tailCopy = Fn(() => {
    const g = globalId;
    If(within(g, K.grid.x.mul(SUB), K.grid.y.mul(SUB)), () => {
      const t = ivec2(g.xy);
      textureStore(tailHist, t, textureLoad(tailTex, t)).toStack();
    });
  })().computeKernel([8, 8, 1]);
  tailCopy.setName('fog.tailCopy');

  const R = { viewProj: renderNode(P.viewProj), camPos: renderNode(P.camPos), grid: renderNode(P.grid), distance: renderNode(P.distance), on: renderNode(P.on), jitter: renderNode(P.jitter), tailFar: renderNode(P.tailFar) };

  /**
   * The volume's (scattered light, transmittance) from the volume camera to distance d, for a fragment whose uv in the volume comes from world point pw.
   * Conservative read with a fill: texel i holds the sums to the far side of slice i, so a surface in slice k reads slice k - 1 (wholly in front of it) and fills
   * from there to the surface in closed form with slice k - 1's own medium and light. Why not slice k: a roof or wall thinner than a slice (0.3 m against 0.7-1 m
   * at 10-17 m) can put slice k's sample on its sunlit side, and the dark side would glow (stripes, blotches, bright fans over a beam). Why the fill: dropping a
   * slice without it loses one to one and a half slices of fog, 10-20% of the in-scatter near the camera. Past `distance` the analytic tail from `distance` on is added.
   * z jitter (screen noise) only ever moves the read toward the camera, and the fill grows with it.
   * @param {any} pw world point that gives the uv @param {any} d distance from the volume camera @param {any} dir unit direction from it
   * @param {(dir: any, a: any, b: any, sunVis: any) => any} analytic the closed-form fog along dir from the volume camera, distances a to b, the sun scaled by sunVis
   * @param {any} grad how much d changes per pixel, fwidth(d), taken by the caller: a surface passes its own, the sky (one d for the whole dome) passes 0. Taken
   *   here, the sky dome's fwidth of its constant d came out non-zero in every other pixel (a 1 px checkerboard over the dome)
   * @returns {{ inside: any, st: any }} inside: pw is in the main camera's view (else the caller uses the analytic fog for the whole way)
   */
  const sample = (pw, d, dir, analytic, grad) => {
    const { uv, seen: inside } = project(R.viewProj, pw);
    // a uniform branch: while the volume is off (adaptive ladder, settings, shadows off) neither volume texture nor the tail's is read; the toggle only moves R.on, nothing recompiles
    // (inside its own Fn: the sky layer calls this outside any function's stack, which If needs)
    const st = Fn(() => {
      const st = vec4(0, 0, 0, 1).toVar();
      If(R.on.greaterThan(0.5), () => {
        const ld = logD(R.distance), tZ = logD(d).div(ld).mul(Z);
        const m = min(tZ.sub(interleavedGradientNoise(screenCoordinate).mul(R.jitter)).floor().sub(1), Z - 1);
        // xy kept half a cell inside the grid in use: the texels beyond it belong to no cell this frame
        const xy = uv.mul(R.grid).clamp(vec2(0.5), R.grid.sub(0.5)).div(vec2(MAX_W, MAX_H));
        const coord = vec3(xy, max(m, 0).add(0.5).div(Z));   // z on the texel centre: that slice only; x and y bilinear
        const base = select(m.lessThan(0), vec4(0, 0, 0, 1), texture3D(intTex, coord).level(0));   // m < 0: the surface is in slice 0, fill from the camera
        const inj = texture3D(injTex, coord).level(0), sig = max(inj.a, 1e-6);
        const dm = select(m.lessThan(0), float(0), dOfT(m.add(1).div(Z), ld)), tr = exp(sig.negate().mul(max(min(d, R.distance).sub(dm), 0)));
        const near = vec4(base.rgb.add(base.a.mul(inj.rgb.div(sig)).mul(tr.oneMinus())), base.a.mul(tr));
        // the tail's sun visibility: the mean of the tail column's quarters in front of the surface (the first always counts), each quarter in front of `reach`
        // (d less a margin) weighted by its share in front. The margin: the bilinear read takes in neighbouring columns whose rays meet the surface up to one tail
        // column's depth change nearer (fwidth(d) x its pixels), and a sample past a column's surface is inside the solid, where a shadow map of the solid's far
        // faces (three draws a front-sided material's back faces into it) reads lit; 1% of d covers that map's depth step behind the far face. Without it a grazing
        // ridge face got a bright arc where d passed a sample's distance. The quarter the surface cuts holds samples from all of it, some inside the solid, so its
        // share in front takes the quarter before it until the whole quarter is in front (its own value lit the ridge top up to 30/255 over the reference)
        const tuv = uv.mul(R.grid.mul(SUB)).clamp(vec2(0.5), R.grid.mul(SUB).sub(0.5)).div(vec2(MAX_W * SUB, MAX_H * SUB));
        const tv = texture(tailTex, tuv).level(0), margin = grad.mul(screenSize.x.div(R.grid.x.mul(SUB))).add(d.mul(0.01));
        const reach = min(d.sub(margin), R.tailFar).sub(R.distance);
        const q = R.tailFar.sub(R.distance).div(TAIL), f = i => reach.sub(q.mul(i)).div(q).clamp(0, 1), v = [tv.x, tv.y, tv.z, tv.w];
        const part = i => f(i).mul(select(f(i).greaterThanEqual(1), v[i], v[i - 1]));
        const vMean = tv.x.add(part(1)).add(part(2)).add(part(3)).div(f(1).add(f(2)).add(f(3)).add(1));
        const tail = analytic(dir, R.distance, max(d, R.distance), select(R.tailFar.greaterThan(R.distance), vMean, float(1)));
        st.assign(vec4(near.rgb.add(near.a.mul(tail.rgb)), near.a.mul(tail.a)));
      });
      return st;
    })();
    return { inside: inside.and(R.on.greaterThan(0.5)), st };
  };

  /** @type {any} */ let inject = injectPass(null, []), deps = [];
  return {
    injTex, intTex, histTex, tailTex, tailHist, integrate, tailCopy, sample, camPos: R.camPos, distance: R.distance,
    get inject() { return inject; },
    /**
     * Where the sun's visibility comes from: null (unshadowed), { shadows: [light.shadow] } for one map, or { shadows: cascade shadows, cascades: the CSM node }.
     * A new source, a new depth texture or size (three makes a shadow map at its first draw and resizes it in place; engine.gfx.shadows.setMapSize makes a new
     * one) or a changed cascade layout builds a new inject
     * pass: a compute pipeline, no material recompiles. The same for the shadowed spots (spotVisibility): another spot, map or count builds it again.
     * Returns whether it did.
     * @param {{ shadows: any[], cascades?: any } | null} src
     * @param {any[]} [spots] the shadowed spots' LightShadows, SPOT_MAPS at most, index = their lamp's cone.z
     */
    visibility(src, spots = []) {
      const maps = s => [s, s.map.depthTexture, s.map.width, s.map.height];
      const now = [...(src ? [src.ray ?? null, src.cascades ?? null, src.cascades?.fade, ...src.shadows.flatMap(maps)] : [null]), 'spots', ...spots.flatMap(maps)];
      if (now.length === deps.length && now.every((x, i) => x === deps[i])) return false;
      inject.dispose(); inject = injectPass(src, spots); deps = now;
      return true;
    },
    /** Run the passes over a gw x gh grid @param {any} renderer @param {number} gw @param {number} gh */
    run(renderer, gw, gh, timers = {}) {
      const dispatch = (timer, node, grid) => {
        timer?.begin();
        try { renderer.compute(node, grid); } finally { timer?.end(); }
      };
      dispatch(timers.inject, inject, [Math.ceil(gw / 4), Math.ceil(gh / 4), Z / 4]);
      dispatch(timers.integrate, integrate, [Math.ceil(gw / 8), Math.ceil(gh / 8), 1]);
      dispatch(timers.tailCopy, tailCopy, [Math.ceil(gw * SUB / 8), Math.ceil(gh * SUB / 8), 1]);
    },
    dispose() { inject.dispose(); integrate.dispose(); tailCopy.dispose(); injTex.dispose(); intTex.dispose(); histTex.dispose(); tailTex.dispose(); tailHist.dispose(); sunVisTex?.dispose(); sunVisHist?.dispose(); lampVisTex?.dispose(); lampVisHist?.dispose(); },
  };
}
