// Lightweight hardware RayQuery multi-cascade clipmap DDGI (N4, ADR-002).
// Pure GPU SM 6.6 inline RayQuery probe updates: zero CPU readbacks, zero 2D heightmap CoverRing, zero DLSS-RR dependency.
// Three toroidal cascades (0.75 m, 1.5 m, 4.0 m) centered on the camera reuse the Majercik 2019 / RTXGI
// relocation + octahedral distance-moment Chebyshev weighting kernel and match Three.js getShIrradianceAt L2 SH basis.
// Uses three/src paths (not 'three/tsl') because quality.js may import this before register.js maps aliases.
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { nodeObject, Fn, If, vec2, vec3 } from 'three/src/nodes/tsl/TSLCore.js';
import { mix, clamp, smoothstep, normalize } from 'three/src/nodes/math/MathNode.js';
import { uniform } from 'three/src/nodes/core/UniformNode.js';
import { renderGroup } from 'three/src/nodes/core/UniformGroupNode.js';
import { instancedArray } from 'three/src/nodes/accessors/Arrays.js';
import { instanceIndex } from 'three/src/nodes/core/IndexNode.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { includeRTCode, emitRTCall, rtSceneArg, getRTUniforms, RT_NO_AMBIENT, RTPassNode } from '../rtNodes.js';
import { buildDdgiHlsl } from './ddgiHlsl.js';

export const DDGI_CASCADES = 3;
export const DDGI_GRID = [16, 8, 16];
export const DDGI_SPACINGS = [0.75, 1.5, 4.0];
export const DDGI_RAYS_PER_PROBE = 64;
export const DDGI_DIST_N = 8;
export const DDGI_DIST_TEXELS = DDGI_DIST_N * DDGI_DIST_N;
export const DDGI_PROBES_PER_CASCADE = DDGI_GRID[0] * DDGI_GRID[1] * DDGI_GRID[2];
export const DDGI_TOTAL_PROBES = DDGI_CASCADES * DDGI_PROBES_PER_CASCADE;

const SH_VECTORS = 8;  // seven packed SH vectors and one feedback history per probe
const SH_STRIDE = 16;   // float4
const DIST_STRIDE = 8;  // float2 (mean inverse distance, mean square inverse distance)
const META_STRIDE = 16; // float4 (relocation xyz in meters, w = skyVis [0..1], -1 inactive, -2 inactive without usable history)
const KEY_STRIDE = 16;  // uint4 (asuint worldCell xyz, w = sample age)
const RAY_STRIDE = 16;  // float4 (paired fp16 direct/feedback on front-face hits, signedDist; > maxDist*1.5 = sky miss, < 0 = backface)

const TOTAL_BYTES =
  DDGI_TOTAL_PROBES * SH_VECTORS * SH_STRIDE +
  DDGI_TOTAL_PROBES * DDGI_DIST_TEXELS * DIST_STRIDE +
  DDGI_TOTAL_PROBES * META_STRIDE +
  DDGI_TOTAL_PROBES * KEY_STRIDE +
  DDGI_PROBES_PER_CASCADE * DDGI_RAYS_PER_PROBE * RAY_STRIDE;

const WARM_CYCLE = [2, 1, 0];
// Keep the established per-frame rotation sequence while spreading each four-update
// budget (near twice, middle and far once) across all four batches.
const ROTATION_OFFSETS = [0, 1, 0, 2];

const { sampleSrc: HLSL_DDGI_SAMPLE_SRC, traceSrc: HLSL_DDGI_TRACE_SRC, updateSrc: HLSL_DDGI_UPDATE_SRC } = buildDdgiHlsl({
  cascades: DDGI_CASCADES, grid: DDGI_GRID, spacings: DDGI_SPACINGS, probesPerCascade: DDGI_PROBES_PER_CASCADE,
  raysPerProbe: DDGI_RAYS_PER_PROBE, distN: DDGI_DIST_N, distTexels: DDGI_DIST_TEXELS,
});

const _sampleCode = new CodeNode(HLSL_DDGI_SAMPLE_SRC);
const _traceCode = new CodeNode(HLSL_DDGI_TRACE_SRC);
const _updateCode = new CodeNode(HLSL_DDGI_UPDATE_SRC);

class DDGIPassNode extends RTPassNode {
  generate(builder) {
    const a = this.args, u = a.u, b = (n, t) => n.build(builder, t), buf = n => n.build(builder, 'property');
    includeRTCode(builder, _sampleCode);
    const stageCode = this.kind === 'trace' ? _traceCode : _updateCode;
    return emitRTCall(builder, this, stageCode, () => {
      const i = b(instanceIndex, 'uint');
      const origs = `${b(u.orig0, 'vec3')}, ${b(u.orig1, 'vec3')}, ${b(u.orig2, 'vec3')}`;
      const rots = `${b(u.rot0, 'vec3')}, ${b(u.rot1, 'vec3')}, ${b(u.rot2, 'vec3')}`;
      if (this.kind === 'trace') {
        return `tsl_ddgiTrace( ${rtSceneArg(builder, RT_NO_AMBIENT)}, ${i}, ${b(u.batch, 'uint')}, ${b(u.frameSeed, 'uint')}, ${b(u.clearFlag, 'uint')}, ${origs}, ${rots}, ${b(u.shIdx, 'uint')}, ${b(u.distIdx, 'uint')}, ${b(u.metaIdx, 'uint')}, ${b(u.keyIdx, 'uint')}, ${buf(a.rayBuf)} )`;
      }
      return `tsl_ddgiUpdate( workgroupId.x, invocationLocalIndex, ${b(u.batch, 'uint')}, ${b(u.clearFlag, 'uint')}, ${origs}, ${rots}, ${b(u.rayIdx, 'uint')}, ${buf(a.shBuf)}, ${buf(a.distBuf)}, ${buf(a.metaBuf)}, ${buf(a.keyBuf)} )`;
    });
  }
}

class DDGISampleNode extends Node {
  constructor(u, posNode, normNode, shNode, reflNode, outDiff, outSpec, outMeta) {
    super('void');
    this.u = u;
    this.posNode = posNode;
    this.normNode = normNode;
    this.shNode = shNode;
    this.reflNode = reflNode;
    this.outDiff = outDiff;
    this.outSpec = outSpec;
    this.outMeta = outMeta;
  }
  generate(builder) {
    includeRTCode(builder, _sampleCode);
    const u = this.u, b = (n, t) => n.build(builder, t);
    const call = `tsl_ddgiSample( ${b(this.posNode, 'vec3')}, ${b(this.normNode, 'vec3')}, ${b(this.shNode, 'vec3')}, ${b(this.reflNode, 'vec3')}, DDGI_NORMAL_BIAS, `
      + `${b(u.shIdx, 'uint')}, ${b(u.distIdx, 'uint')}, ${b(u.metaIdx, 'uint')}, ${b(u.keyIdx, 'uint')}, `
      + `${b(u.orig0, 'vec3')}, ${b(u.orig1, 'vec3')}, ${b(u.orig2, 'vec3')}, `
      + `${b(u.firstValid, 'uint')}, ${b(this.outDiff, 'vec3')}, ${b(this.outSpec, 'vec3')}, ${b(this.outMeta, 'vec2')} )`;
    builder.addLineFlowCode(call, this);
    return '';
  }
}

// Deterministic per-frame 3D uniform rotation matrix (Arvo 1992 fast random rotation)
function setRandomRotation(frame, r0, r1, r2) {
  let s = (Math.imul(frame + 1, 747796405) + 2891336453) >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 747796405) + 2891336453) >>> 0;
    const w = Math.imul(((s >>> ((s >>> 28) + 4)) ^ s), 277803737) >>> 0;
    return (((w >>> 22) ^ w) >>> 8) / 16777216;
  };
  const theta = rnd() * Math.PI * 2;
  const phi = rnd() * Math.PI * 2;
  const z = rnd() * 2;
  const r = Math.sqrt(z);
  const vx = Math.sin(phi) * r, vy = Math.cos(phi) * r, vz = Math.sqrt(Math.max(0, 2 - z));
  const ct = Math.cos(theta), st = Math.sin(theta);
  const a = ct * vx - st * vy;
  const b = st * vx + ct * vy;
  r0.set(vx * a - ct, vx * b - st, vx * vz);
  r1.set(vy * a + st, vy * b - ct, vy * vz);
  r2.set(vz * a, vz * b, vz * vz - 1);
  // Negate third column sign parity so determinant is +1 (proper rotation)
  r0.normalize();
  r1.crossVectors(r2, r0).normalize();
  r2.crossVectors(r0, r1).normalize();
}

const _camPos = new Vector3();

/** Create a lightweight RayQuery 3-cascade clipmap DDGI wheel (experimental N4, ADR-002).
 * @param {object} [_options] Registry context. Probe updates receive their inputs at dispatch.
 */
export function createDDGI(_options = null) {
  const g = renderGroup;
  const u = {
    // Scene-pass read uniforms live in renderGroup.
    shIdx: uniform(0, 'uint').setGroup(g),
    distIdx: uniform(0, 'uint').setGroup(g),
    metaIdx: uniform(0, 'uint').setGroup(g),
    keyIdx: uniform(0, 'uint').setGroup(g),
    firstValid: uniform(DDGI_CASCADES, 'uint').setGroup(g),
    orig0: uniform(new Vector3()).setGroup(g),
    orig1: uniform(new Vector3()).setGroup(g),
    orig2: uniform(new Vector3()).setGroup(g),
    // Compute-only uniforms stay plain (matching radianceCache.js / regir.js).
    rayIdx: uniform(0, 'uint'),
    batch: uniform(0, 'uint'),
    frameSeed: uniform(0, 'uint'),
    clearFlag: uniform(1, 'uint'),
    rot0: uniform(new Vector3(1, 0, 0)),
    rot1: uniform(new Vector3(0, 1, 0)),
    rot2: uniform(new Vector3(0, 0, 1)),
  };

  let state = null;
  let frame = 0, cycleIdx = 0, clears = 0, halfRate = false;
  // One complete steady cycle visits every cell. Count dispatches, not frames:
  // low quality skips alternate frames and must cover the same cells.
  let relightLeft = 0;
  function clear() { relightLeft = 0; u.firstValid.value = DDGI_CASCADES; clears++; }
  const prevCamPos = new Vector3();
  let hasPrevCamPos = false;
  const TELEPORT_DIST = DDGI_SPACINGS[0] * DDGI_GRID[0] * 0.5;

  function release(st) {
    st.trace.dispose();
    st.update.dispose();
    for (const x of [st.shBuf, st.distBuf, st.metaBuf, st.keyBuf, st.rayBuf]) x.value.dispose();
  }

  function ensureAllocated(backend) {
    if (state) return state;
    const shBuf = instancedArray(DDGI_TOTAL_PROBES * SH_VECTORS, 'vec4');
    const distBuf = instancedArray(DDGI_TOTAL_PROBES * DDGI_DIST_TEXELS, 'vec2');
    const metaBuf = instancedArray(DDGI_TOTAL_PROBES, 'vec4');
    const keyBuf = instancedArray(DDGI_TOTAL_PROBES, 'uvec4');
    const rayBuf = instancedArray(DDGI_PROBES_PER_CASCADE * DDGI_RAYS_PER_PROBE, 'vec4');
    const args = { u, shBuf, distBuf, metaBuf, keyBuf, rayBuf };

    const trace = Fn(() => {
      nodeObject(new DDGIPassNode('trace', args)).toStack();
    })().compute(DDGI_PROBES_PER_CASCADE * DDGI_RAYS_PER_PROBE, [64]);
    trace.name = 'ddgi.trace';

    // 64 threads per probe (1 workgroup per probe) so all 64 distance-moment texels and 9 SH bands run in parallel via groupshared LDS.
    const update = Fn(() => {
      nodeObject(new DDGIPassNode('update', args)).toStack();
    })().compute(DDGI_PROBES_PER_CASCADE * 64, [64]);
    update.name = 'ddgi.update';

    const next = { shBuf, distBuf, metaBuf, keyBuf, rayBuf, trace, update, freed: false };
    try {
      const sh = backend._storageReadIndex(shBuf.value, SH_STRIDE);
      const dist = backend._storageReadIndex(distBuf.value, DIST_STRIDE);
      const meta = backend._storageReadIndex(metaBuf.value, META_STRIDE);
      const key = backend._storageReadIndex(keyBuf.value, KEY_STRIDE);
      const ray = backend._storageReadIndex(rayBuf.value, RAY_STRIDE);
      u.shIdx.value = sh; u.distIdx.value = dist; u.metaIdx.value = meta;
      u.keyIdx.value = key; u.rayIdx.value = ray;
      state = next;
    } catch (error) {
      release(next);
      throw error;
    }
    return state;
  }

  function updateOrigins(camera) {
    _camPos.setFromMatrixPosition(camera.matrixWorld);
    if (hasPrevCamPos && _camPos.distanceTo(prevCamPos) > TELEPORT_DIST) clear();
    prevCamPos.copy(_camPos);
    hasPrevCamPos = true;
    const origs = [u.orig0.value, u.orig1.value, u.orig2.value];
    for (let c = 0; c < DDGI_CASCADES; c++) {
      const s = DDGI_SPACINGS[c];
      // Keep the sub-cell position for continuous blending. Only storage addressing snaps.
      origs[c].set(
        Math.fround(_camPos.x / s - (DDGI_GRID[0] >> 1)),
        Math.fround(_camPos.y / s - (DDGI_GRID[1] >> 1)),
        Math.fround(_camPos.z / s - (DDGI_GRID[2] >> 1)),
      );
    }
  }

  return {
    relight() { relightLeft = ROTATION_OFFSETS.length; },
    setLevel(level) {
      // Preserve angular coverage at every tier. Halving the rays per probe
      // produced visible flashes in the stationary bedroom (exposure-step-check).
      halfRate = level === 'low';
    },

    update(renderer, camera) {
      const st = ensureAllocated(renderer.backend);
      updateOrigins(camera);

      // Low GI level traces/updates every 2nd steady frame once warmed up.
      const clearing = u.firstValid.value > 0;
      if (!clearing && frame >= 9 && halfRate && (frame & 1) === 1) {
        frame++;
        return;
      }

      // Refill one whole cascade at a time, coarse to fine. Do not expose finer
      // cells from the previous lighting until their replacement has been written.
      // A relight needs four different steady phases even if warmup ends midway.
      const batch = clearing ? u.firstValid.value - 1
        : frame < 9 && !relightLeft ? WARM_CYCLE[cycleIdx % WARM_CYCLE.length]
        : DDGI_CASCADES + cycleIdx % ROTATION_OFFSETS.length;
      const rotation = batch < DDGI_CASCADES ? batch : ROTATION_OFFSETS[batch - DDGI_CASCADES];
      u.batch.value = batch;
      u.frameSeed.value = frame;
      // 1 discards all history. 2 keeps the prior field available to trace.
      u.clearFlag.value = clearing ? 1 : relightLeft ? 2 : 0;
      setRandomRotation(frame * DDGI_CASCADES + rotation, u.rot0.value, u.rot1.value, u.rot2.value);
      renderer.compute(st.trace);
      renderer.compute(st.update);
      if (clearing) u.firstValid.value = batch;
      else {
        cycleIdx++;
        if (relightLeft) relightLeft--;
      }
      frame++;

      if (!st.freed) {
        // Free CPU-side backing copies after the first upload to avoid doubling memory.
        st.shBuf.value.array = new Float32Array(0);
        st.distBuf.value.array = new Float32Array(0);
        st.metaBuf.value.array = new Float32Array(0);
        st.keyBuf.value.array = new Uint32Array(0);
        st.rayBuf.value.array = new Float32Array(0);
        st.freed = true;
      }
    },

    /** Apply DDGI diffuse (using GTAO bent normal when available) and sky-visibility-gated room specular fallback to a lit PBR material. */
    apply(builder, ctx, posWorld, normWorld, viewDir, clearcoatRadiance = null) {
      const diff = vec3(0).toVar('ddgiDiff');
      const spec = vec3(0).toVar('ddgiSpec');
      const meta = vec2(0, 1).toVar('ddgiMeta');
      const reflDir = viewDir.negate().reflect(normWorld);
      const hasBent = !!(builder.material?.transparent !== true && ctx.aoBentNormalWorld);
      const shNormal = hasBent ? normalize(mix(normWorld, ctx.aoBentNormalWorld, 0.5)) : normWorld;
      If(getRTUniforms().gateGI.greaterThan(0.5), () => {
        nodeObject(new DDGISampleNode(u, posWorld, normWorld, shNormal, reflDir, diff, spec, meta)).toStack();
      });
      const conf = clamp(meta.x, 0, 1);
      const skyVis = clamp(meta.y, 0, 1);
      // Coarse probes still need the material's own contact occlusion, just like environment light.
      ctx.irradiance.assign(mix(ctx.irradiance, diff, conf));
      if (!builder.material?.envMap && ctx.radiance) {
        // Blend between room-tinted directional SH specular (indoors) and sky PMREM (outdoors) by sky visibility.
        const skyBlend = smoothstep(0.20, 0.45, skyVis);
        const skyScale = clamp(skyVis.mul(2.0), 0, 1);
        const targetRad = mix(spec, ctx.radiance.mul(skyScale), skyBlend);
        ctx.radiance.assign(mix(ctx.radiance, targetRad, conf));
        if (clearcoatRadiance) {
          const targetCoat = mix(spec, clearcoatRadiance.mul(skyScale), skyBlend);
          clearcoatRadiance.assign(mix(clearcoatRadiance, targetCoat, conf));
        }
      }
    },

    /** Diffuse-only application for Lambert / Phong / Toon materials. */
    applyDiffuse(ctx, posWorld, normWorld, viewDir) {
      const diff = vec3(0).toVar('ddgiDiff');
      const spec = vec3(0).toVar('ddgiSpec');
      const meta = vec2(0, 1).toVar('ddgiMeta');
      const reflDir = viewDir.negate().reflect(normWorld);
      If(getRTUniforms().gateGI.greaterThan(0.5), () => {
        nodeObject(new DDGISampleNode(u, posWorld, normWorld, normWorld, reflDir, diff, spec, meta)).toStack();
      });
      const conf = clamp(meta.x, 0, 1);
      ctx.irradiance.assign(mix(ctx.irradiance, diff, conf));
    },

    clear,
    off() { u.shIdx.value = 0; u.distIdx.value = 0; u.metaIdx.value = 0; u.keyIdx.value = 0; u.rayIdx.value = 0; },
    describe() {
      return {
        cascades: DDGI_CASCADES,
        grid: DDGI_GRID,
        spacings: DDGI_SPACINGS,
        probes: DDGI_TOTAL_PROBES,
        raysPerProbe: DDGI_RAYS_PER_PROBE,
        memoryMB: +(TOTAL_BYTES / (1024 * 1024)).toFixed(2),
        frames: frame,
        clears,
        origins: [u.orig0, u.orig1, u.orig2].map(({ value: v }) => [Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)]),
        allocated: !!state,
      };
    },
    dispose() {
      this.off();
      if (!state) return;
      release(state);
      state = null;
    },
  };
}
