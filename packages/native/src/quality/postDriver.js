// Native decides which stages it owns. Core alone inspects the PostFX list and builds TSL.
import { AUTO_EXPOSURE } from '../../../engine/render/exposureCore.js';
import { externalPost } from '../../../engine/render/fx/postWebGPU.tsl.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { describeExposure } from './exposurePost.js';

export function nativePostDriver(engine, { draw, allowPostBuffers, antialias }) {
  const host = externalPost(engine.gfx.post, ['ao', 'exposure']);
  if (draw) {
    host.attach({ owner: 'game-draw', held: () => 'native game draw owns the pipeline (createEngine({ draw }))' });
    return null;
  }
  let current;
  host.attach({
    get owner() { return engine.draw ? 'game-draw' : 'quality'; },
    exposure() {
      if (engine.draw) return { mode: 'off', value: 1 };
      const q = current;
      if (!q?.prepared) return { mode: 'pending' };
      const actual = describeExposure(q);
      if (actual.mode === 'fixed' || actual.mode === 'pending') return actual;
      return actual.mode === 'auto' ? actual : { mode: 'off', value: 1, trim: actual.trim };
    },
    // A temporal resolve takes precedence. Its absence must not silently
    // remove coverage filtering when styles or devices change.
    antialias: antialias === false ? 'off' : 'fxaa',
    sceneSamples: () => current?.scenePass?.renderTarget.samples ?? 0,
    building: () => current?._buildingStage,
    temporalAA: () => !engine.draw && !!current?.upscaleMode,
    antialiasReason(value, active) {
      if (!['off', 'fxaa', 'msaa', 'taa'].includes(value))
        throw codedError('native-post-conflict', 'engine.gfx.post.antialias: expected off, fxaa, msaa or taa, got ' + String(value));
      const mode = current?.upscaleMode;
      return value === active ? null : mode
        ? 'superseded by Quality temporal upscaler (' + mode + ')' : active === 'taa'
          ? 'temporal effect resolves the picture' : 'requested method unavailable or held on this path';
    },
    held(role, readsVelocity) {
      if (engine.draw) return 'native game draw owns the pipeline';
      const q = current;
      if (!q || q.pending) return null;
      if (role === 'exposure' && q.exposureOpt?.fixed != null)
        return 'quality.exposure.ev100 is fixed. Omit it to enable automatic metering.';
      if (role === 'ao' && q.caps.path === 'rays') return 'per-pixel ray GI already carries the occlusion';
      if (role === 'antialias' && q.upscaleMode && readsVelocity)
        return 'temporal upscaler (' + q.upscaleMode + ') already runs temporal antialiasing (mutually exclusive with standalone TAA)';
      return null;
    },
    onTake(reason) {
      current?.invalidatePostCandidates?.(reason || 'post.take()');
    },
    sync() {
      if (engine.draw) return null;
      const q = current;
      const plan = host.plan(q?.postBuffersOn ?? allowPostBuffers);
      if (!q || q.pending) return null;
      if (host.held()) return null;
      let pipe;
      const install = () => {
        pipe = q.installPost(base => plan.build(base, {
          scenePass: q.scenePass, scene: q.scene, camera: q.camera, buffer: name => q.postBufferNode(name),
        }));
      };
      if (q.setPostBuffers(plan.buffers, install, plan.samples)) engine.gfx.forgetCompiled();
      if (pipe === undefined) install();
      return pipe;
    },
  });
  const active = (role, id) => engine.gfx.post.byRole(role, id).find(h => h.enabled)?.params;
  return {
    sources: {
      aoSource: () => active('ao', 'ao') ?? null,
      exposureSource() {
        const params = active('exposure', 'autoExposure');
        return params ? { ...AUTO_EXPOSURE, ...params, areas: engine.gfx.areas ?? null } : null;
      },
    },
    connect(quality) {
      current = quality;
      const plan = host.plan(quality.postBuffersOn);
      quality.setPostBuffers(plan.buffers, null, plan.samples);
      quality.setPostBuilder(host.refresh, host.held);
    },
    held: host.held,
    resume: host.refresh,
    detach() { current = null; host.detach(); },
  };
}
