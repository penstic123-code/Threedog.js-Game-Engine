// Transactional non-driver view swap helper and shared effect restoration for PostFX / Quality.
import { framePassOf, retirePass, setFramePass } from './passCompile.js';

/** @internal Dispose candidate impls and restore previous effect state on rollback */
export function restorePostEffects(prevEffects) {
  for (const s of prevEffects) {
    if (s.e._impl && s.e._impl !== s.impl) s.e._impl.dispose?.(false);
    s.e._impl = s.impl;
    s.e._read = s.read;
    s.e._bufKey = s.bufKey;
  }
}

/** @internal Stage a reversible non-driver PostFX rebuild for an `engine.scene` or `engine.camera` transaction */
export function preparePostViewSwap(post, { camera = post.engine.camera } = {}) {
  if (post._driver) return null;
  post._assertEditable();
  if (!post._own.on || (!post._pipe && !post.active)) {
    return { commit: () => { post._camera = camera; } };
  }
  const prevPipe = post._pipe;
  const prevCam = post._camera;
  const prevFollowers = new Set(post._followers);
  const prevFramePass = framePassOf(post.engine.renderer);
  const prevEffects = post._list.map(e => ({ e, impl: e._impl, read: e._read, bufKey: e._bufKey }));
  const prevEngineCam = post.engine._camera;
  const restoreState = pipeToDispose => {
    restorePostEffects(prevEffects);
    if (pipeToDispose && pipeToDispose !== prevPipe) {
      retirePass(pipeToDispose.scenePass);
      pipeToDispose.pipeline?.dispose();
    }
    post._pipe = prevPipe;
    post._camera = prevCam;
    post._followers = prevFollowers;
    setFramePass(post.engine.renderer, prevFramePass);
  };
  for (const e of post._list) e._impl = null;
  post._pipe = null;
  post._followers = new Set();
  post._camera = camera;
  post.engine._camera = camera;
  let candidatePipe = null;
  try {
    post._sync();
    candidatePipe = post._pipe;
  } catch (err) {
    restoreState(post._pipe);
    throw err;
  } finally {
    post.engine._camera = prevEngineCam;
  }
  return {
    rollback: () => restoreState(candidatePipe),
    commit: () => { post._camera = camera; },
    retire: () => {
      for (const s of prevEffects) {
        if (s.impl && s.impl !== s.e._impl) s.impl.dispose?.(!s.e.enabled);
      }
      if (prevPipe && prevPipe !== candidatePipe) {
        retirePass(prevPipe.scenePass);
        prevPipe.pipeline?.dispose();
      }
    },
  };
}
