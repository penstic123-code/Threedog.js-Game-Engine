// Three-step async post-processing candidate transaction:
//   1. prepare  (build isolated candidate graph without touching live pipeline)
//   2. verify   (offscreen compile/draw against an isolated input texture under backend compile scope; check >=1 non-null PSO & zero attributed faults; propagate device-lost directly)
//   3. commit   (synchronous frame-boundary swap only when candidate is latest and all dependencies — including sourceCamera & size — match)
import { RenderPipeline, RenderTarget, DataTexture, Vector2 } from 'three/webgpu';
import * as TSL from 'three/tsl';
import { isDeviceLost } from '../addonErrors.js';

const _size = new Vector2();

/** Create an isolated async post-candidate coordinator bound to a Quality instance. */
export function createPostTransactionManager(quality) {
  let seq = 0;
  let latestId = 0;
  let ready = null;
  const pending = new Set();

  const snapshotDeps = () => {
    const r = quality.renderer;
    const size = r.getDrawingBufferSize(_size);
    return {
      scene: quality.scene,
      pipeline: quality._pipeline,
      base: quality._baseOutputNode,
      camera: quality.camera,
      sourceCamera: quality._sourceCamera ?? quality.camera,
      deviceGen: r.backend?.deviceGen ?? 0,
      width: size.width,
      height: size.height,
    };
  };

  const staleReason = candidate => {
    if (quality._disposed || quality.renderer?.backend?._disposed) return 'disposed';
    if (candidate.cancelledReason) return candidate.cancelledReason;
    if (candidate.id !== latestId) return 'superseded';
    if (quality._postHeld?.()) return 'post.take()';
    if (!quality.prepared || !quality._pipeline) return 'not-prepared';
    if (quality.scene !== candidate.deps.scene) return 'scene-changed';
    if (quality._pipeline !== candidate.deps.pipeline || quality._baseOutputNode !== candidate.deps.base) return 'pipeline-changed';
    if ((quality._sourceCamera ?? quality.camera) !== candidate.deps.sourceCamera || quality.camera !== candidate.deps.camera) return 'camera-changed';
    if ((quality.renderer?.backend?.deviceGen ?? 0) !== candidate.deps.deviceGen) return 'device-changed';
    const size = quality.renderer.getDrawingBufferSize(_size);
    if (size.width !== candidate.deps.width || size.height !== candidate.deps.height) return 'resized';
    return null;
  };

  const settle = (candidate, result) => {
    if (candidate.settled) return;
    candidate.settled = true;
    pending.delete(candidate);
    candidate.resolveCommit(result);
  };

  const fail = (candidate, err) => {
    if (candidate.settled) return;
    candidate.settled = true;
    pending.delete(candidate);
    candidate.rejectCommit(err);
  };

  const disposeTestPipeline = pipe => {
    if (!pipe) return;
    try {
      pipe.outputNode = null;
      pipe.dispose?.();
    } catch { /* best-effort candidate teardown */ }
  };

  const discardItem = (item, reason, faults = []) => {
    item.scope?.release?.();
    disposeTestPipeline(item.testPipeline);
    try { item.graph?.dispose?.(); } catch { /* ignore */ }
    try { item.onDiscard?.(reason, faults); } catch { /* ignore */ }
    settle(item.candidate, { committed: false, reason, faults, candidateId: item.candidate.id });
  };

  const invalidate = (reason = 'invalidated') => {
    latestId = ++seq;
    for (const c of pending) {
      if (!c.cancelledReason) c.cancelledReason = reason;
    }
    if (ready) {
      const old = ready;
      ready = null;
      discardItem(old, reason);
    }
  };

  /**
   * Stage an async post graph candidate. Returns `{ id, readyPromise, commitPromise }`.
   * Device-lost errors reject both promises directly instead of pretending to preserve the old frame.
   */
  const stage = ({ prepare = null, build, verify = null, onCommit = null, onDiscard = null, verifyOffscreen = true } = {}) => {
    const id = ++seq;
    latestId = id;
    const deps = snapshotDeps();
    let resolveCommit, rejectCommit;
    const commitPromise = new Promise((res, rej) => { resolveCommit = res; rejectCommit = rej; });
    const candidate = { id, deps, cancelledReason: null, settled: false, resolveCommit, rejectCommit };
    pending.add(candidate);
    // Retire the previous ready graph before calling any builders. A discard
    // callback can itself stage a newer graph, which staleReason will preserve.
    if (ready) {
      const prior = ready;
      ready = null;
      discardItem(prior, 'superseded');
    }

    const run = async () => {
      const earlyReason = staleReason(candidate);
      if (earlyReason) {
        try { onDiscard?.(earlyReason, []); } catch { /* ignore */ }
        const res = { committed: false, reason: earlyReason, faults: [], candidateId: id };
        settle(candidate, res);
        return res;
      }

      if (typeof prepare === 'function') {
        try {
          await prepare({ id, deps });
        } catch (err) {
          try { onDiscard?.('prepare-error', [err]); } catch { /* ignore */ }
          if (isDeviceLost(err)) {
            fail(candidate, err);
            throw err;
          }
          const res = { committed: false, reason: 'prepare-error', faults: [err], candidateId: id };
          settle(candidate, res);
          return res;
        }
      }

      const postPrepareReason = staleReason(candidate);
      if (postPrepareReason) {
        try { onDiscard?.(postPrepareReason, []); } catch { /* ignore */ }
        const res = { committed: false, reason: postPrepareReason, faults: [], candidateId: id };
        settle(candidate, res);
        return res;
      }

      const normalizeGraph = built => (built?.outputNode
        ? built
        : { outputNode: built, hdrNode: quality._baseOutputNode, outputColorTransform: false });

      const r = quality.renderer;
      const backend = r.backend;
      const scope = backend.createCompileScope(id);

      // Verify against an isolated dummy texture so offscreen verification NEVER drives live scenePass / upscaler / autoExposure state.
      let dummyTex = null;
      let verifyGraph = null;
      let testPipeline = null;
      let offscreen = null;
      let check = { ok: true, reason: null, faults: [] };

      try {
        if (verifyOffscreen) {
          dummyTex = new DataTexture(new Uint8Array([128, 64, 32, 255]), 1, 1);
          dummyTex.needsUpdate = true;
          const isolatedBase = TSL.texture(dummyTex);
          verifyGraph = normalizeGraph(build(isolatedBase));
          testPipeline = new RenderPipeline(r);
          testPipeline.outputNode = verifyGraph.outputNode;
          testPipeline.outputColorTransform = verifyGraph.outputColorTransform ?? false;
          offscreen = new RenderTarget(16, 16);
          offscreen.texture.name = `postCandidateVerify_${id}`;
          const runVerify = () => {
            if (typeof verify === 'function') {
              return verify({ scope, pipeline: testPipeline, target: offscreen, renderer: r, backend });
            }
            r.setRenderTarget(offscreen);
            testPipeline.render();
          };
          await backend.withCompileScope(scope, runVerify);
          await scope.waitAll();
          // Verify PSOs BEFORE finally disposes temporary testPipeline/offscreen objects!
          check = backend.verifyScopePipelines(scope, { requirePipelines: true, release: true });
        }
      } catch (err) {
        scope.release();
        try { onDiscard?.(isDeviceLost(err) ? 'device-lost' : 'verify-error', [err]); } catch { /* ignore */ }
        if (isDeviceLost(err)) {
          fail(candidate, err);
          throw err;
        }
        const res = { committed: false, reason: 'verify-error', faults: [err], candidateId: id };
        settle(candidate, res);
        return res;
      } finally {
        disposeTestPipeline(testPipeline);
        try { verifyGraph?.dispose?.(); } catch { /* ignore */ }
        if (offscreen) { try { offscreen.dispose(); } catch { /* ignore */ } }
        if (dummyTex) { try { dummyTex.dispose(); } catch { /* ignore */ } }
      }

      if (!check.ok) {
        try { onDiscard?.(check.reason, check.faults); } catch { /* ignore */ }
        const res = { committed: false, reason: check.reason, faults: check.faults, candidateId: id };
        settle(candidate, res);
        return res;
      }

      const afterVerifyReason = staleReason(candidate);
      if (afterVerifyReason) {
        try { onDiscard?.(afterVerifyReason, []); } catch { /* ignore */ }
        const res = { committed: false, reason: afterVerifyReason, faults: [], candidateId: id };
        settle(candidate, res);
        return res;
      }

      let liveGraph;
      try {
        liveGraph = normalizeGraph(build(quality._baseOutputNode));
      } catch (err) {
        try { onDiscard?.('build-error', [err]); } catch { /* ignore */ }
        if (isDeviceLost(err)) {
          fail(candidate, err);
          throw err;
        }
        const res = { committed: false, reason: 'build-error', faults: [err], candidateId: id };
        settle(candidate, res);
        return res;
      }

      const item = { candidate, graph: liveGraph, testPipeline: null, scope, onCommit, onDiscard };
      // The live builder can change the pipeline, or request another graph.
      const reason = staleReason(candidate);
      if (reason) {
        discardItem(item, reason);
        return { committed: false, reason, faults: [], candidateId: id };
      }
      ready = item;
      return { ready: true, candidateId: id };
    };

    const readyPromise = run();
    return { id, readyPromise, commitPromise };
  };

  /** Commit a verified ready candidate synchronously at the start of Quality.render(). */
  const commitAtFrameBoundary = () => {
    if (!ready) return false;
    const item = ready;
    ready = null;

    const reason = staleReason(item.candidate);
    if (reason) {
      discardItem(item, reason);
      return false;
    }

    const pipeline = quality._pipeline;
    quality._hdrOutputNode = item.graph.hdrNode ?? quality._baseOutputNode;
    quality._finalOutputNode = item.graph.outputNode;
    quality._finalColorTransform = item.graph.outputColorTransform ?? false;
    if (pipeline.outputNode !== quality._finalOutputNode || pipeline.outputColorTransform !== quality._finalColorTransform) {
      pipeline.outputNode = quality._finalOutputNode;
      pipeline.outputColorTransform = quality._finalColorTransform;
      pipeline.needsUpdate = true;
    }
    try { item.onCommit?.(); } catch { /* post-commit retirement must not abort frame */ }
    settle(item.candidate, { committed: true, reason: null, faults: [], candidateId: item.candidate.id });
    return true;
  };

  return {
    stage,
    invalidate,
    commitAtFrameBoundary,
    hasReady: () => !!ready,
    pendingCount: () => pending.size,
  };
}
