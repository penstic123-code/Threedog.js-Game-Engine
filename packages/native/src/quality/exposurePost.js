// Quality post-buffer planning, GPU histogram auto-exposure, AO sync, and debug linear view (split from quality.js).
import { uniform, rtt } from 'three/tsl';
import * as TSL from 'three/tsl';
import { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter } from 'three/webgpu';
import { exposureState, exposureNode, AUTO_EXPOSURE } from '../../../engine/render/exposureCore.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { ev100ToExposure } from '../../../engine/render/units.js';
import { POST_BUFFER_NAMES } from './postBuffers.js';
export { FIXED_UNITY_EV100, fixedExposure, resolveExposurePriority } from './exposurePriority.js';

export function planPostBuffers(q, requested = []) {
    const unknown = requested.filter(b => !POST_BUFFER_NAMES.includes(b));
    if (unknown.length > 0) {
      throw codedError('native-post-conflict', `unknown native post buffers (${unknown.join(', ')}); expected ${POST_BUFFER_NAMES.join(', ')}`);
    }
    const list = POST_BUFFER_NAMES.filter(b => requested.includes(b));
    const want = new Set(list);
    const hasUpscaleVel = !!q.upscaleMode;
    // Never pack metalRough into velocity.zw while an upscaler reads motion vectors.
    const packed = !hasUpscaleVel && want.has('velocity') && want.has('metalRough');
    const baseCount = 1 + (q.upscaleMode === 'dlss-rr' ? 4 : q.upscaleMode ? 1 : 0) + (q.restirOn ? 1 : 0);
    const extraNames = [];
    if (want.has('normal')) extraNames.push('normal');
    if (want.has('diffuse')) extraNames.push('diffuse');
    if (want.has('velocity') && !hasUpscaleVel) extraNames.push('velocity');
    if (want.has('metalRough') && !packed) extraNames.push('metalRough');
    const maxAttachments = q._maxPostAttachments ?? q.renderer.backend?.device?.limits?.maxColorAttachments ?? 8;
    const totalTargets = baseCount + extraNames.length;
    if (totalTargets > maxAttachments) {
      throw codedError('native-post-conflict', `native post buffers (${list.join(', ')}) need ${totalTargets} scene color attachments (limit ${maxAttachments})`);
    }
    return { list, key: list.join(','), packed, extraNames, totalTargets };
}

// Shared by the public constructor (before device allocation) and standalone Quality.
export function resolveExposure(option = {}) {
  if (!option || typeof option !== 'object' || Array.isArray(option) ||
      Object.keys(option).some(key => key !== 'ev100')) {
    throw codedError('native-quality-option', 'quality.exposure expects { ev100: number }. Use top-level autoExposure for metering.', TypeError);
  }
  const { ev100 = null } = option;
  if (ev100 === null) return { ev100, fixed: null };
  const fixed = Number.isFinite(ev100) ? ev100ToExposure(ev100) : NaN;
  if (!Number.isFinite(Math.fround(fixed)) || Math.fround(fixed) <= 0) {
    throw codedError('native-quality-option', 'quality.exposure.ev100 must produce a finite positive GPU multiplier', TypeError);
  }
  return { ev100, fixed };
}

export function describeExposure(q) {
  const { ev100, fixed } = q.exposureOpt;
  const trim = q.renderer.toneMappingExposure;
  if (fixed !== null) return { mode: 'fixed', ev100, value: fixed, trim };
  if (!q.prepared || q._expOn === undefined) return { mode: 'pending', trim };
  const p = q._expP;
  return {
    mode: q._expOn === false ? 'off (exposure 1)' : 'auto',
    trim, key: p?.key.value, compensation: p?.compensation.value,
    range: p ? [p.min.value, p.max.value] : null,
    metering: q._ae?.metering() ?? null,
  };
}

export function buildExposure(q) {
    const { fixed } = q.exposureOpt;
    if (fixed !== null) return { value: TSL.float(fixed), texture: fixed };
    // the metering, the compensation curve and these defaults are exposureCore.js's alone (3.x's autoExposure reads the same): this only supplies the uniforms,
    // which _syncExposure keeps equal to the engine effect's params every frame (areas too: the engine's one, read live through this wrapper)
    const e = q.exposureSource() ?? AUTO_EXPOSURE;
    const p = { key: uniform(e.key), compensation: uniform(e.compensation ?? 0), speedUp: uniform(e.speedUp), speedDown: uniform(e.speedDown), min: uniform(e.min), max: uniform(e.max),
      pivot: uniform(e.pivot), keepDark: uniform(e.keepDark), keepBright: uniform(e.keepBright), maxLift: uniform(e.maxLift ?? AUTO_EXPOSURE.maxLift) };
    q._expP = p;
    q._exposureS ??= exposureState({ RenderTarget, FloatType });
    q._ae?.dispose();
    q._ae = exposureNode(q._composite || q.scenePass.getTextureNode('output'), { depth: q.scenePass.getTextureNode('depth'), tsl: TSL, three: { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter }, p, S: q._exposureS, areas: { exposure: base => q._expAreas?.exposure(base) },
      now: () => q.clock.time,   // the picture's clock (the engine's ambient time): holds still while a still freeze does
      borrow: (r, draw) => {   // the quads draw inside the pipeline's frame: no scene-pass MRT on them, and the pipeline's target back afterwards
        const target = r.getRenderTarget(), m = r.getMRT();
        r.setMRT(null);
        try { draw(); } finally { r.setRenderTarget(target); r.setMRT(m); }
      } });
    return { value: q._ae.exposure, texture: q._ae.texture };
}

export function syncExposure(q) {
    const p = q._expP;
    if (!p) return;
    const e = q.exposureSource();
    q._expAreas = e?.areas ?? null;
    const w = e ?? { ...AUTO_EXPOSURE, min: 1, max: 1 };
    for (const k of ['key', 'compensation', 'speedUp', 'speedDown', 'min', 'max', 'pivot', 'keepDark', 'keepBright', 'maxLift']) p[k].value = w[k] ?? AUTO_EXPOSURE[k];
    q._expOn = !!e;
}

export async function readExposure(q) {
    if (q.exposureOpt.fixed !== null) return q.exposureOpt.fixed;
    if (!q._exposureS?.started) return null;
    const px = await q.renderer.readRenderTargetPixelsAsync(q._exposureS.current, 0, 0, 1, 1);
    return px[0];
}

export function syncAO(q) {
    const a = q.aoSource(), want = !!a;
    if (a) {
      q._gtao.radius.value = a.radius;
      q._aoStrength.value = a.intensity;
      if (a.resolutionScale !== q._aoRes) { q._aoRes = a.resolutionScale; q._applyScale(); }
    }
    if (want !== q._aoWanted) { q._aoWanted = want; q._apply(); }
}

export function setLinearView(q, on) {
    if (!q._pipeline) return;
    if (on) {
      const src = q._hdrOutputNode || q._baseOutputNode;
      if (!q._lin || q._linSrc !== src) {
        q._lin?.dispose?.();
        q._lin = rtt(src, null, null, { type: FloatType, resolutionScale: 1 });
        q._linSrc = src;
      }
      q._pipeline.outputColorTransform = true;
      q._pipeline.outputNode = q._lin;
    } else {
      q._pipeline.outputColorTransform = q._finalColorTransform ?? true;
      q._pipeline.outputNode = q._finalOutputNode || q._baseOutputNode;
    }
    q._pipeline.needsUpdate = true;
}

export async function readLinearView(q) {
    const target = q._lin.renderTarget, { width, height } = target;
    return { width, height, data: new Float32Array(await q.renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)) };
}
