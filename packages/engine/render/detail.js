// The `detail` surface patch: grain, paper, brush strokes or a texture laid over any lit material in world space (no UVs needed).
// Everything that differs between materials is a uniform (scale, strength, direction, stretch, octaves, mode, tint), so N materials with
// different values share ONE shader program; only the structure is in the cacheKey: source kind, projection, which channels it touches.
import * as THREE from 'three/webgpu';
import { readParams, keysSchema } from '../core/base/params.js';
import { isOptions } from '../core/base/util.js';
import { placeholderTexture } from './effects.js';
import { codedError } from '../core/base/errorHints.js';
import { LUMA_601 } from './fxNumbers.js';

/**
 * @typedef {{ texture?: string | import('three/webgpu').Texture, noise?: 'grain' | 'paper' | 'stroke' | 'dabs',
 *   projection?: 'world' | 'triplanar' | 'screen', scale?: number, strength?: number, mode?: 'multiply' | 'add' | 'mix', tint?: import('../types/common').ColorLike,
 *   direction?: number, stretch?: number, octaves?: number, normal?: number, roughness?: number, fade?: boolean }} DetailOptions
 */
const KEYS = ['texture', 'noise', 'projection', 'scale', 'strength', 'mode', 'tint', 'direction', 'stretch', 'octaves', 'normal', 'roughness', 'fade'];
const NOISES = ['grain', 'paper', 'stroke', 'dabs'];
const MODES = ['multiply', 'add', 'mix'];
const PROJECTIONS = ['world', 'triplanar', 'screen'];
// default scale per projection: 4 repeats per metre on the ground (world / triplanar), a 2-pixel cell on screen
const SCALE = { world: 0.25, triplanar: 0.25, screen: 2 };

/**
 * The `detail` patch from a detail option object (DetailOptions above). `engine` loads a texture given by asset name.
 * @internal use applyEffects(mat, { detail }) or terrain({ detail })
 * @param {any} o
 * @param {{ assets?: any } | null} engine
 * @param {string} [label] where the options came from, for errors
 * @returns {import('./patches.js').ShaderPatch}
 */
export function detailPatch(o, engine, label = 'detail') {
  if (isOptions(o)) readParams(label, keysSchema(KEYS), o);
  if (o.mode !== undefined && !MODES.includes(o.mode)) throw codedError('material-option', `${label}.mode '${o.mode}' is not a blend mode; use ${MODES.join(' | ')}`);
  if (o.noise !== undefined && !NOISES.includes(o.noise)) throw codedError('material-option', `${label}.noise '${o.noise}' is not a built-in noise; use ${NOISES.join(' | ')}`);
  const proj = o.projection ?? 'world';
  if (!PROJECTIONS.includes(proj)) throw codedError('material-option', `${label}.projection '${proj}' must be 'world' (top-down), 'triplanar' (walls, rocks) or 'screen' (screen pixels, same grain size near and far; scale = pixels per cell)`);
  if (o.octaves !== undefined && (!Number.isInteger(o.octaves) || o.octaves <= 0)) throw codedError('material-option', `${label}.octaves must be a positive integer`);
  if (o.stretch !== undefined && (!Number.isFinite(o.stretch) || o.stretch <= 0)) throw codedError('material-option', `${label}.stretch must be positive`);
  const src = o.texture ? 'tex' : o.noise ?? 'grain';
  const isStroke = o.noise === 'stroke', ang = (o.direction ?? 0) * Math.PI / 180;
  const colorOn = o.strength !== 0 && (o.strength !== undefined || !(o.normal || o.roughness)), bump = !!o.normal, rough = !!o.roughness;
  const u = /** @type {Record<string, { value: any }>} */ ({
    uDetailScale: { value: o.scale ?? SCALE[proj] }, uDetailStrength: { value: o.strength ?? 0.35 }, uDetailMode: { value: Math.max(0, MODES.indexOf(o.mode ?? 'multiply')) },
    uDetailTint: { value: new THREE.Color(o.tint ?? 0xffffff) }, uDetailDir: { value: new THREE.Vector2(Math.cos(ang), Math.sin(ang)) },
    uDetailStretch: { value: o.stretch ?? (isStroke ? 6 : 1) }, uDetailOctaves: { value: o.octaves ?? 2 },
    uDetailBump: { value: o.normal ?? 0 }, uDetailRough: { value: o.roughness ?? 0 }, uDetailFade: { value: o.fade === false ? 0 : 1 },
  });
  if (o.texture) {
    let tex;
    if (o.texture?.isTexture) tex = o.texture;
    else {
      tex = placeholderTexture('detail');
      if (typeof o.texture === 'string') {
        if (!engine?.assets) throw codedError('material-option', `${label}.texture '${o.texture}' is an asset name but no engine is known; pass the engine (applyEffects(mat, { detail, engine })) or give a THREE.Texture`);
        engine.assets.useTexture(o.texture, t => {
          const own = t.clone();   // shares the image (no second upload); own wrapping
          // read as data, like the gray stand-in: 128 is the neutral the blend doubles to 1. Decoded as sRGB it reads 0.22, and the ground
          // would darken the moment the real texture arrives
          own.wrapS = own.wrapT = THREE.RepeatWrapping; own.colorSpace = THREE.NoColorSpace; own.needsUpdate = true;
          tex.dispose(); u.uDetail.value = own;
        }, { where: `${label}.texture`, instead: 'the neutral gray detail stays' });
      }
    }
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping; u.uDetail = { value: tex };
  }
  return { name: 'detail', cacheKey: `${src}|${proj}|${colorOn ? 'c' : ''}${bump ? 'n' : ''}${rough ? 'r' : ''}`, uniforms: u,
    tsl: detailTsl(u, proj, o.texture ? -1 : NOISES.indexOf(o.noise ?? 'grain'), colorOn, bump, rough) };
}

/**
 * The patch on a NodeMaterial: projection, fade and blend written with ctx.tsl / ctx.fx (this file must not import
 * three/tsl: it is in every WebGL game's bundle). kind -1 = texture. The sample is built once per material and shared by the color / normal /
 * roughness code.
 * @param {Record<string, { value: any }>} u @param {string} proj @param {number} kind @param {boolean} colorOn @param {boolean} bump @param {boolean} rough
 */
function detailTsl(u, proj, kind, colorOn, bump, rough) {
  const memo = new WeakMap();   // builder -> { s: vec4 (color, height), fade }
  const sample = c => {
    const key = c.builder ?? null;
    let r = key ? memo.get(key) : null;
    if (r) return r;
    const T = c.tsl, U = k => c.fx.patchUniform(u[k]);
    const dir = U('uDetailDir'), scale = U('uDetailScale'), fadeOn = U('uDetailFade');
    const turn = p => T.vec2(dir.x.mul(p.x).add(dir.y.mul(p.y)).div(U('uDetailStretch')), dir.y.negate().mul(p.x).add(dir.x.mul(p.y)));
    const uv = w => turn(w.mul(scale));
    const fp = p => T.max(T.length(T.dFdx(p)), T.length(T.dFdy(p)));
    const fadeOf = f => T.mix(1, T.float(1).sub(T.smoothstep(0.5, 1, f)), fadeOn);
    const src = p => {
      if (kind >= 0) return c.fx.detailNoise(p, kind, U('uDetailOctaves'));
      const t = c.fx.patchTexture(u.uDetail, p).rgb;
      return T.vec4(t, T.dot(t, T.vec3(...LUMA_601)));
    };
    const w = T.positionWorld;
    if (proj === 'world') { const p = uv(w.xz); r = { s: src(p), fade: fadeOf(fp(p)) }; }
    else if (proj === 'triplanar') {
      const a = T.abs(T.normalize(T.cross(T.dFdx(w), T.dFdy(w)))), n = a.div(a.x.add(a.y).add(a.z));
      const pa = uv(w.zy), pb = uv(w.xz), pc = uv(w.xy);
      r = { s: src(pa).mul(n.x).add(src(pb).mul(n.y)).add(src(pc).mul(n.z)),
        fade: fadeOf(fp(pa)).mul(n.x).add(fadeOf(fp(pb)).mul(n.y)).add(fadeOf(fp(pc)).mul(n.z)) };
    } else {
      // screenCoordinate counts from the top; flipped to a bottom-left origin, so the grain keeps the position it was tuned at
      const k = T.max(scale, 1e-3), sc = T.screenCoordinate;
      r = { s: src(turn(T.vec2(sc.x, T.screenSize.y.sub(sc.y)).div(k))), fade: fadeOf(T.float(1).div(k)) };
    }
    if (key) memo.set(key, r);
    return r;
  };
  const tsl = /** @type {Record<string, (c: any) => any>} */ ({});
  if (colorOn) tsl.color = c => {
    const T = c.tsl, { s, fade } = sample(c), mode = c.fx.patchUniform(u.uDetailMode), k = c.fx.patchUniform(u.uDetailStrength).mul(fade);
    const tdc = s.rgb.mul(c.fx.patchUniform(u.uDetailTint)), rgb = c.color.rgb;
    return T.vec4(T.select(mode.lessThan(0.5), rgb.mul(T.mix(T.vec3(1), tdc.mul(2), k)),
      T.select(mode.lessThan(1.5), rgb.add(tdc.sub(0.5).mul(k)), T.mix(rgb, tdc, k))), c.color.a);
  };
  if (bump) tsl.normal = c => { const { s, fade } = sample(c);
    return c.fx.detailBump(c.tsl.positionView, c.normal, s.a, c.fx.patchUniform(u.uDetailBump).mul(fade), c.tsl.faceDirection); };
  if (rough) tsl.roughness = c => { const { s, fade } = sample(c);
    return c.tsl.clamp(c.roughness.add(s.a.sub(0.5).mul(c.fx.patchUniform(u.uDetailRough)).mul(fade)), 0.04, 1); };
  return tsl;
}
