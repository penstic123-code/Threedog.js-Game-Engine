// Procedural tangent-space normal maps and architectural trim helpers for self-authored validation scenes.
// Zero external assets; runs identically in Node and browsers.
import * as THREE from 'three/webgpu';

function makeSeeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** Build a tileable tangent-space normal DataTexture from a height callback returning [0..1]. */
export function makeNormalMapFromHeight(W, H, heightFn, strength = 2.0, repeatX = 3, repeatY = 3) {
  const h = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) h[y * W + x] = heightFn(x, y, W, H);
  }
  const data = new Uint8Array(W * H * 4);
  const sample = (x, y) => h[((y + H) % H) * W + ((x + W) % W)];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dx = (sample(x + 1, y) - sample(x - 1, y)) * strength;
      const dy = (sample(x, y + 1) - sample(x, y - 1)) * strength;
      const invLen = 1.0 / Math.sqrt(dx * dx + dy * dy + 1.0);
      const nx = -dx * invLen;
      const ny = -dy * invLen;
      const nz = invLen;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round((nx * 0.5 + 0.5) * 255)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round((ny * 0.5 + 0.5) * 255)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round((nz * 0.5 + 0.5) * 255)));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/** Ashlar stone block bevels and recessed mortar joints matching makeTravertineTexture. */
export function makeAshlarNormal(repeatX = 3, repeatY = 2, strength = 3.2, seed = 7013) {
  const rnd = makeSeeded(seed);
  const noise = new Float32Array(256 * 256);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  const rows = 6, cols = 4;
  return makeNormalMapFromHeight(256, 256, (x, y, W, H) => {
    const rh = H / rows, cw = W / cols;
    const r = Math.floor(y / rh), ly = y % rh;
    const stagger = (r % 2) * (cw * 0.5);
    const xs = (x + stagger) % W, lx = xs % cw;
    const dY = Math.min(ly, rh - 1 - ly);
    const dX = Math.min(lx, cw - 1 - lx);
    const dEdge = Math.min(dX, dY);
    const bevel = dEdge < 2 ? 0.12 : dEdge < 5 ? 0.12 + ((dEdge - 2) / 3) * 0.72 : 0.84;
    const vein = Math.sin(y * 0.42 + Math.sin(x * 0.08 + r) * 2.1) * 0.05;
    return bevel + vein + (noise[y * W + x] - 0.5) * 0.04;
  }, strength, repeatX, repeatY);
}

/** Wood plank seams with subtle grain ridges matching makeOakTexture / makeOakPlankTexture. */
export function makePlankNormal(repeatX = 3, repeatY = 3, planks = 8, strength = 2.6, seed = 4201) {
  const rnd = makeSeeded(seed);
  const noise = new Float32Array(256 * 256);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  return makeNormalMapFromHeight(256, 256, (x, y, W, H) => {
    const ph = H / planks;
    const p = Math.floor(y / ph), ly = y % ph;
    const joint = Math.floor((p * 97 + 31) % W);
    const dY = Math.min(ly, ph - 1 - ly);
    const dX = Math.abs(x - joint);
    const seam = dY < 1.5 || dX < 1.5 ? 0.15 : dY < 3.5 || dX < 3.5 ? 0.65 : 0.86;
    const grain = Math.sin(x * 0.09 + p * 2.3 + Math.sin(y * 0.35) * 1.4) * 0.045
      + Math.sin(y * 0.8 + p * 5.1) * 0.03;
    return seam + grain + (noise[y * W + x] - 0.5) * 0.03;
  }, strength, repeatX, repeatY);
}

/** Cast concrete panel grooves, formwork grain, and subtle tie-rod dimples. */
export function makeConcreteNormal(repeatX = 4, repeatY = 2, strength = 2.8, seed = 9181) {
  const rnd = makeSeeded(seed);
  const noise = new Float32Array(256 * 256);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  return makeNormalMapFromHeight(256, 256, (x, y, W, H) => {
    const dY = Math.min(y % 128, 127 - (y % 128));
    const dX = Math.min(x % 64, 63 - (x % 64));
    const groove = dY < 2 || dX < 1.5 ? 0.18 : dY < 4 || dX < 3 ? 0.65 : 0.86;
    const tx = (x % 64) - 32, ty = (y % 128) - 64;
    const tieHole = (tx * tx + ty * ty) < 10 ? 0.25 : 0.86;
    const base = Math.min(groove, tieHole);
    const streak = Math.sin(x * 0.16 + Math.sin(y * 0.06) * 1.2) * 0.035;
    return base + streak + (noise[y * W + x] - 0.5) * 0.045;
  }, strength, repeatX, repeatY);
}

/** Fine troweled plaster micro-stucco relief so matte walls catch raking light naturally. */
export function makePlasterNormal(repeatX = 3, repeatY = 2, strength = 1.35, seed = 5501) {
  const rnd = makeSeeded(seed);
  const noise = new Float32Array(128 * 128);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  return makeNormalMapFromHeight(128, 128, (x, y, W, H) => {
    const u = (x / W) * Math.PI * 2, v = (y / H) * Math.PI * 2;
    const trowel = Math.sin(u * 3 + Math.cos(v * 2) * 1.1) * 0.08 + Math.cos(v * 4 + u) * 0.05;
    return 0.5 + trowel + (noise[y * W + x] - 0.5) * 0.06;
  }, strength, repeatX, repeatY);
}

/** Honed stone/terrazzo tile joints plus damp micro-ripple breakup for wet floor SSR. */
export function makeTerrazzoRippleNormal(repeatX = 4, repeatY = 8, strength = 1.9, seed = 4409) {
  const rnd = makeSeeded(seed);
  const noise = new Float32Array(256 * 256);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  return makeNormalMapFromHeight(256, 256, (x, y, W, H) => {
    const dY = Math.min(y % 128, 127 - (y % 128));
    const dX = Math.min(x % 128, 127 - (x % 128));
    const seam = dY < 2 || dX < 2 ? 0.20 : dY < 4 || dX < 4 ? 0.72 : 0.88;
    const u = (x / W) * Math.PI * 2, v = (y / H) * Math.PI * 2;
    const ripple = Math.sin(u * 3.0 + Math.cos(v * 2.0) * 1.2) * 0.03 + Math.sin(v * 5.0 - u * 2.0) * 0.02;
    return seam + ripple + (noise[y * W + x] - 0.5) * 0.025;
  }, strength, repeatX, repeatY);
}

/** Staggered courtyard/plaza stone paver joints matching makePaverTex. */
export function makePaverNormal(repeatX = 12, repeatY = 12, strength = 3.4, seed = 7723) {
  const rnd = makeSeeded(seed);
  const noise = new Float32Array(256 * 256);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  const rows = 8, cols = 4;
  return makeNormalMapFromHeight(256, 256, (x, y, W, H) => {
    const rh = H / rows, cw = W / cols;
    const r = Math.floor(y / rh), ly = y % rh;
    const stag = (r % 2) * (cw * 0.5);
    const xs = (x + stag) % W, lx = xs % cw;
    const dY = Math.min(ly, rh - 1 - ly);
    const dX = Math.min(lx, cw - 1 - lx);
    const dEdge = Math.min(dX, dY);
    const bevel = dEdge < 2 ? 0.08 : dEdge < 5 ? 0.08 + ((dEdge - 2) / 3) * 0.78 : 0.86;
    return bevel + (noise[y * W + x] - 0.5) * 0.04;
  }, strength, repeatX, repeatY);
}

/** Subtle calm water surface micro-ripple normal map for reflecting pools and channels. */
export function makeWaterRippleNormal(repeatX = 4, repeatY = 4, strength = 0.65) {
  return makeNormalMapFromHeight(128, 128, (x, y, W, H) => {
    const u = (x / W) * Math.PI * 2, v = (y / H) * Math.PI * 2;
    return 0.5
      + Math.sin(u * 2.0 + v * 1.0) * 0.08
      + Math.sin(u * 5.0 - v * 3.0) * 0.04
      + Math.cos(u * 3.0 + v * 6.0) * 0.03;
  }, strength, repeatX, repeatY);
}

/** Add a recessed dark shadow-gap toe-kick base and stepped top cap onto a solid plinth to remove raw-box edges. */
export function dressPlinth(addBox, name, x0, x1, yTop, z0, z1, capMat, baseMat, capH = 0.045, toeH = 0.045) {
  const inset = 0.035, overhang = 0.028;
  addBox(`${name}_toekick`, x0 + inset, x1 - inset, 0.0, toeH, z0 + inset, z1 - inset, baseMat);
  addBox(`${name}_cap`, x0 - overhang, x1 + overhang, yTop - capH, yTop, z0 - overhang, z1 + overhang, capMat);
}
