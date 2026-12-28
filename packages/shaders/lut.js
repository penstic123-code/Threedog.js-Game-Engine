// Adobe .cube 3D LUT parser, WebGPU + WebGL2 filterable Data3DTexture builder, and pure TSL lut3d sampler.
import { clamp, float, mix, texture3D, vec3 } from 'three/tsl';
import {
  ClampToEdgeWrapping,
  Data3DTexture,
  LinearFilter,
  NearestFilter,
  NoColorSpace,
  RGBAFormat,
  UnsignedByteType,
} from 'three/webgpu';

const MAX_LUT_SIZE = 256;

/** Parse a 3-number domain directive (DOMAIN_MIN / DOMAIN_MAX) with strict finite validation. */
function parseDomain(tokens, directive, lineNo) {
  if (tokens.length !== 4) {
    throw new Error(`[shaders] parseCubeLut line ${lineNo}: ${directive} requires 3 numbers, got ${tokens.length - 1}`);
  }
  const vals = [Number(tokens[1]), Number(tokens[2]), Number(tokens[3])];
  if (vals.some(v => !Number.isFinite(v))) {
    throw new Error(`[shaders] parseCubeLut line ${lineNo}: ${directive} contains a non-finite number`);
  }
  return /** @type {[number, number, number]} */ (vals);
}

/**
 * Parse a standard Adobe `.cube` 3D LUT file into a validated Float32Array representation.
 * Rejects malformed headers, 1D LUTs, non-finite values, invalid domain bounds, and truncated/extra rows.
 *
 * @param {string} text raw `.cube` text
 * @returns {{ title: string, size: number, domainMin: [number, number, number], domainMax: [number, number, number], data: Float32Array }}
 */
export function parseCubeLut(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('[shaders] parseCubeLut(text): expected a non-empty .cube string');
  }

  let title = '';
  let size = 0;
  /** @type {[number, number, number]} */ let domainMin = [0, 0, 0];
  /** @type {[number, number, number]} */ let domainMax = [1, 1, 1];
  const entries = [];

  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Parse TITLE before stripping '#' comments so quoted titles such as TITLE "Warm #1" stay intact.
    if (/^TITLE(?:\s|$)/.test(trimmed)) {
      const quoted = /^TITLE\s+"([^"]*)"(?:\s*(?:#.*)?)?$/.exec(trimmed);
      if (quoted) {
        title = quoted[1].trim();
        continue;
      }
      const bare = /^TITLE\s+([^#]+?)(?:\s*#.*)?$/.exec(trimmed);
      if (bare) {
        title = bare[1].trim();
        continue;
      }
      throw new Error(`[shaders] parseCubeLut line ${lineNo}: invalid TITLE directive`);
    }

    const stripped = trimmed.replace(/#.*$/, '').trim();
    if (!stripped) continue;

    const tokens = stripped.split(/\s+/);
    const head = tokens[0];

    if (head === 'LUT_1D_SIZE') {
      throw new Error(`[shaders] parseCubeLut line ${lineNo}: 1D .cube LUTs are not supported; expected LUT_3D_SIZE`);
    }
    if (head === 'LUT_3D_SIZE') {
      if (size !== 0) {
        throw new Error(`[shaders] parseCubeLut line ${lineNo}: duplicate LUT_3D_SIZE directive`);
      }
      if (tokens.length !== 2) {
        throw new Error(`[shaders] parseCubeLut line ${lineNo}: LUT_3D_SIZE requires one integer argument`);
      }
      const n = Number(tokens[1]);
      if (!Number.isInteger(n) || n < 2 || n > MAX_LUT_SIZE) {
        throw new Error(`[shaders] parseCubeLut line ${lineNo}: LUT_3D_SIZE must be an integer in [2, ${MAX_LUT_SIZE}], got ${tokens[1]}`);
      }
      size = n;
      continue;
    }
    if (head === 'DOMAIN_MIN') {
      domainMin = parseDomain(tokens, 'DOMAIN_MIN', lineNo);
      continue;
    }
    if (head === 'DOMAIN_MAX') {
      domainMax = parseDomain(tokens, 'DOMAIN_MAX', lineNo);
      continue;
    }
    if (head === 'LUT_1D_INPUT_RANGE' || head === 'LUT_3D_INPUT_RANGE') {
      if (tokens.length !== 3) {
        throw new Error(`[shaders] parseCubeLut line ${lineNo}: ${head} requires 2 numbers`);
      }
      const lo = Number(tokens[1]);
      const hi = Number(tokens[2]);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
        throw new Error(`[shaders] parseCubeLut line ${lineNo}: ${head} contains a non-finite number`);
      }
      domainMin = [lo, lo, lo];
      domainMax = [hi, hi, hi];
      continue;
    }

    if (tokens.length !== 3) {
      throw new Error(`[shaders] parseCubeLut line ${lineNo}: expected an RGB triplet or valid .cube directive, got "${stripped.slice(0, 48)}"`);
    }
    const r = Number(tokens[0]);
    const g = Number(tokens[1]);
    const b = Number(tokens[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      throw new Error(`[shaders] parseCubeLut line ${lineNo}: non-finite RGB value in "${stripped.slice(0, 48)}"`);
    }
    entries.push(r, g, b);
  }

  if (size < 2) {
    throw new Error('[shaders] parseCubeLut: missing required LUT_3D_SIZE directive');
  }
  for (let c = 0; c < 3; c++) {
    if (!(domainMax[c] > domainMin[c])) {
      throw new Error(`[shaders] parseCubeLut: DOMAIN_MAX[${c}] (${domainMax[c]}) must be greater than DOMAIN_MIN[${c}] (${domainMin[c]})`);
    }
  }

  const expectedCount = size * size * size;
  const actualCount = entries.length / 3;
  if (actualCount !== expectedCount) {
    throw new Error(`[shaders] parseCubeLut: expected ${expectedCount} RGB entries for LUT_3D_SIZE ${size}, got ${actualCount}`);
  }

  return {
    title,
    size,
    domainMin,
    domainMax,
    data: Float32Array.from(entries),
  };
}

/**
 * Create a Three.js `Data3DTexture` from a parsed `.cube` LUT (or raw `.cube` text).
 * Uses `RGBAFormat` + `UnsignedByteType` so hardware trilinear `LinearFilter` works universally
 * on both WebGPU (without requiring `float32-filterable`) and WebGL2.
 *
 * @param {ReturnType<typeof parseCubeLut> | string} parsed
 * @param {{ filter?: 'linear' | 'nearest' }} [opts]
 * @returns {Data3DTexture}
 */
export function createLut3DTexture(parsed, opts = {}) {
  const lut = typeof parsed === 'string' ? parseCubeLut(parsed) : parsed;
  if (!lut || !Number.isInteger(lut.size) || lut.size < 2 || lut.size > MAX_LUT_SIZE || !(lut.data instanceof Float32Array)) {
    throw new Error(`[shaders] createLut3DTexture(parsed): expected a parsed LUT object with integer size in [2, ${MAX_LUT_SIZE}] and Float32Array data, or a .cube string`);
  }
  const count = lut.size * lut.size * lut.size;
  if (lut.data.length !== count * 3) {
    throw new Error(`[shaders] createLut3DTexture(parsed): data length ${lut.data.length} does not match size^3 * 3 (${count * 3})`);
  }

  const rgba = new Uint8Array(count * 4);
  for (let i = 0, j = 0; i < count; i++, j += 3) {
    const o = i * 4;
    const rawR = lut.data[j];
    const rawG = lut.data[j + 1];
    const rawB = lut.data[j + 2];
    if (!Number.isFinite(rawR) || !Number.isFinite(rawG) || !Number.isFinite(rawB)) {
      throw new Error(`[shaders] createLut3DTexture(parsed): non-finite RGB value at entry ${i}`);
    }
    const r = Math.min(1, Math.max(0, rawR));
    const g = Math.min(1, Math.max(0, rawG));
    const b = Math.min(1, Math.max(0, rawB));
    rgba[o] = Math.round(r * 255);
    rgba[o + 1] = Math.round(g * 255);
    rgba[o + 2] = Math.round(b * 255);
    rgba[o + 3] = 255;
  }

  const tex = new Data3DTexture(rgba, lut.size, lut.size, lut.size);
  const filter = opts.filter === 'nearest' ? NearestFilter : LinearFilter;
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.minFilter = filter;
  tex.magFilter = filter;
  tex.wrapS = ClampToEdgeWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.wrapR = ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.generateMipmaps = false;
  tex.colorSpace = NoColorSpace;
  tex.userData.lutTitle = lut.title ?? '';
  tex.userData.lutDomainMin = lut.domainMin ?? [0, 0, 0];
  tex.userData.lutDomainMax = lut.domainMax ?? [1, 1, 1];
  tex.needsUpdate = true;
  return tex;
}

/**
 * Pure TSL 3D LUT color grading node.
 * Applies half-texel inset mapping and blends `colorNode` with the 3D LUT lookup by `intensity`.
 *
 * @param {any} colorNode input RGB node
 * @param {Data3DTexture} lutTexture 3D LUT created by `createLut3DTexture`
 * @param {any} [intensity=1.0] blend weight in [0, 1]
 * @returns {any} graded vec3 TSL node
 */
export function lut3d(colorNode, lutTexture, intensity = 1.0) {
  const n = lutTexture?.image?.width;
  if (!lutTexture?.isData3DTexture || !Number.isInteger(n) || n < 2) {
    throw new Error('[shaders] lut3d(colorNode, lutTexture): lutTexture must be a valid Data3DTexture with size >= 2');
  }
  const dMin = lutTexture.userData?.lutDomainMin ?? [0, 0, 0];
  const dMax = lutTexture.userData?.lutDomainMax ?? [1, 1, 1];
  const span = [
    Math.max(dMax[0] - dMin[0], 1e-6),
    Math.max(dMax[1] - dMin[1], 1e-6),
    Math.max(dMax[2] - dMin[2], 1e-6),
  ];

  const base = vec3(colorNode);
  const normalized = clamp(base.sub(vec3(...dMin)).div(vec3(...span)), 0, 1);
  const uvw = normalized.mul((n - 1) / n).add(0.5 / n);
  const graded = texture3D(lutTexture, uvw).rgb;
  return mix(base, graded, clamp(float(intensity), 0, 1));
}
