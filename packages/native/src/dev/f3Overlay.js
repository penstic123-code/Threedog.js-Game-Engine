// Dev-only minimal F3 observation overlay (M6-5).
// NEVER ships in packed release builds (guarded by DEV_ONLY + pack guard in tools/pack.mjs).
// Reuses M6-1 pixel/AOV attribution, regionStats, and sceneMethods token-protected camera.hold.
// Strictly read-only on disk: preview edits are undoable in memory and copy structured diffs only; never writes source files or saves.
import { Euler, Quaternion, Vector3 } from 'three/webgpu';
import { pixel, captureSingleFrameAov, sceneChannels } from '../control/pixel.js';
import { computeRegionStats, compareRegionStats, compareRegionPixels } from '../control/regionStats.js';
import { codedError } from '../../../engine/core/base/errorHints.js';

const _fwd = new Vector3();
const _right = new Vector3();
const _up = new Vector3(0, 1, 0);
const _euler = new Euler(0, 0, 0, 'YXZ');
const _q = new Quaternion();

function cloneVal(v) {
  if (v && typeof v === 'object') {
    if (typeof v.toArray === 'function') return v.toArray().map(n => +Number(n).toFixed(6));
    if (typeof v.getHexString === 'function') return '#' + v.getHexString();
    if (Array.isArray(v)) return v.map(cloneVal);
    return { ...v };
  }
  return v;
}

function detectHotkeyConflict(engine, hotkey) {
  const conflicts = [];
  const norm = String(hotkey || 'F3').toLowerCase();
  const actions = engine.input?.actions;
  if (actions && typeof actions.keys === 'function') {
    for (const action of actions.keys()) {
      const bound = engine.input._keys?.get?.(action) ?? engine.input.keysOf?.(action) ?? actions.get(action);
      const list = Array.isArray(bound) ? bound : (bound instanceof Set ? [...bound] : []);
      if (list.some(k => String(k || '').toLowerCase() === norm || String(k || '').toLowerCase() === `key${norm}`)) {
        conflicts.push(action);
      }
    }
  }
  return conflicts;
}

function isProtectedTarget(engine, target) {
  if (!target || typeof target !== 'object') return { blocked: false };
  const ud = target.userData || {};
  if (ud.rigid || ud.collider || ud.physicsBody || ud.body || target.isRigidBody) {
    return { blocked: true, reason: 'target affects physics; live preview refused (copy-only diff)' };
  }
  if (ud.saved || ud.persist || ud.saveKey || (ud.thingId && engine.saves?.parts?.size > 0 && ud.saveManaged)) {
    return { blocked: true, reason: 'target affects saves; live preview refused (copy-only diff)' };
  }
  if (engine.rigid && typeof engine.rigid.has === 'function' && engine.rigid.has(target)) {
    return { blocked: true, reason: 'target is registered in rigid physics; live preview refused (copy-only diff)' };
  }
  return { blocked: false };
}

function resolveTarget(engine, ref) {
  if (!ref || ref === 'camera') return { obj: engine.camera, id: 'camera', attributionKind: 'camera' };
  if (typeof ref === 'object') {
    const id = ref.userData?.id ?? ref.name ?? ref.uuid ?? 'object';
    const attributionKind = ref.isLight ? 'light' : (ref === engine.camera ? 'camera' : 'render-object');
    return { obj: ref, id, attributionKind };
  }
  let found = null;
  engine.scene.traverse(o => {
    if (found) return;
    if (o.uuid === ref || o.userData?.id === ref || o.name === ref) found = o;
  });
  if (!found) throw codedError('f3-target-not-found', `F3 overlay: target "${ref}" not found in scene`);
  const attributionKind = found.isLight ? 'light' : 'render-object';
  return { obj: found, id: found.userData?.id ?? found.name ?? found.uuid, attributionKind };
}

/**
 * Create a dev-only minimal F3 observation overlay bound to an engine instance.
 * Does not touch project WebView2 HUD; refuses activation in packed release builds.
 */
export function createF3Overlay(engine, { hotkey = 'F3', control = null, onNotice = null } = {}) {
  if (process.env.THREEDOG_PACKED === '1') {
    throw codedError('f3-packed-forbidden', 'F3 observation overlay is dev-only and disabled in packed builds');
  }

  const conflictActions = detectHotkeyConflict(engine, hotkey);
  const hotkeyConflict = conflictActions.length > 0;
  if (hotkeyConflict) {
    const msg = `[threedog:f3] Hotkey "${hotkey}" conflicts with game action(s): ${conflictActions.join(', ')}. Pass { hotkey: 'F4' } to rebind.`;
    if (typeof onNotice === 'function') onNotice({ kind: 'hotkey-conflict', hotkey, conflictActions, message: msg });
    else console.warn(msg);
  }

  let open = false;
  let flycam = false;
  let holdToken = null;
  let localHold = null; // fallback when control registry is not passed
  let inputCtx = null;
  let disposed = false;
  const previewStack = [];
  const diffLog = [];
  const subs = [];

  async function acquireCameraHold() {
    if (holdToken || localHold) return;
    if (control) {
      const r = await control.invoke('camera.hold', { owner: 'dev:f3', priority: 'dev', autoReleaseOnBlur: true });
      holdToken = r.value.token;
      return;
    }
    const camRef = engine.camera;
    const saved = {
      position: camRef.position.toArray(),
      quaternion: camRef.quaternion.toArray(),
      fov: camRef.fov,
    };
    const pose = { position: [...saved.position], quaternion: [...saved.quaternion], fov: saved.fov };
    const viewHandle = engine.dev?._previewCamera?.();
    const hook = engine.onBeforeDraw(() => {
      if (!localHold) return;
      if (localHold.cameraRef !== engine.camera) {
        // Game swapped active camera: release without clobbering the new camera.
        releaseCameraHold(false);
        return;
      }
      engine.camera.position.fromArray(localHold.pose.position);
      engine.camera.quaternion.fromArray(localHold.pose.quaternion);
      if (engine.camera.isPerspectiveCamera && localHold.pose.fov !== undefined) {
        engine.camera.fov = localHold.pose.fov;
        engine.camera.updateProjectionMatrix();
      }
      engine.camera.updateMatrixWorld(true);
    });
    localHold = { token: 'local-f3', cameraRef: camRef, saved, pose, viewHandle, hook };
  }

  async function releaseCameraHold(restore = true) {
    if (holdToken && control) {
      const tok = holdToken;
      holdToken = null;
      try {
        await control.invoke('camera.release', { restore, token: tok, owner: 'dev:f3' });
      } catch {
        // Another higher-priority controller took over or hold already auto-released; never clobber it.
      }
    }
    if (localHold) {
      const h = localHold;
      localHold = null;
      try {
        h.hook?.remove?.();
        if (restore && h.cameraRef === engine.camera) {
          engine.camera.position.fromArray(h.saved.position);
          engine.camera.quaternion.fromArray(h.saved.quaternion);
          if (engine.camera.isPerspectiveCamera) {
            engine.camera.fov = h.saved.fov;
            engine.camera.updateProjectionMatrix();
          }
          engine.camera.updateMatrixWorld(true);
        }
      } finally { h.viewHandle?.remove(); }
    }
  }

  async function releaseFlycam({ restore = true } = {}) {
    if (!flycam && !holdToken && !localHold && !inputCtx) return;
    flycam = false;
    inputCtx?.remove?.();
    inputCtx = null;
    await releaseCameraHold(restore);
  }

  if (engine.events?.on) {
    for (const ev of ['window:blur', 'device:lost', 'scene:reset']) {
      subs.push(engine.events.on(ev, () => {
        if (flycam) void releaseFlycam({ restore: true });
      }));
    }
  }

  const api = {
    get open() { return open; },
    get flycam() { return flycam; },
    get hotkey() { return hotkey; },
    get hotkeyConflict() { return hotkeyConflict; },
    get conflictActions() { return [...conflictActions]; },
    get holdToken() { return holdToken ?? localHold?.token ?? null; },

    async toggle(next = !open) {
      if (disposed) throw codedError('f3-disposed', 'F3 overlay has been disposed');
      open = !!next;
      if (!open) await releaseFlycam({ restore: true });
      return api.status();
    },

    status() {
      const frame = engine.renderer?.frame?.describe?.() ?? {};
      const exposure = engine.why?.exposure?.() ?? null;
      const renderPath = engine.quality?.caps?.path ?? (engine.quality ? 'quality' : 'custom-draw');
      return {
        open,
        flycam,
        hotkey,
        hotkeyConflict,
        conflictActions: [...conflictActions],
        fps: frame.fps ?? null,
        frame: engine.time?.frame ?? 0,
        simTick: engine.time?.tick ?? 0,
        renderPath,
        exposureOwner: exposure?.controller ?? 'unknown',
        batching: engine.gfx?.batching?.stats ?? null,
        pendingPreviews: previewStack.length,
        persistedToDisk: false,
      };
    },

    /** Same-frame opaque pixel attribution + transparent multi-contributor report (reuses M6-1 pixel()). */
    async pick(x, y, opts = {}) {
      return pixel(engine, { x, y, ...opts });
    },

    /** Enable/disable interactive flycam with token-protected camera hold + isolated input context. */
    async toggleFlycam(next = !flycam, { restore = true } = {}) {
      if (disposed) throw codedError('f3-disposed', 'F3 overlay has been disposed');
      if (!next) {
        await releaseFlycam({ restore });
        return { flycam: false };
      }
      if (!open) open = true;
      await acquireCameraHold();
      if (!inputCtx && engine.input?.push) inputCtx = engine.input.push('dev-f3-flycam');
      flycam = true;
      return { flycam: true, token: api.holdToken };
    },

    /** Move flycam in local camera axes while held. */
    async moveFlycam({ forward = 0, right = 0, up = 0, yawDelta = 0, pitchDelta = 0 } = {}) {
      if (!flycam) await api.toggleFlycam(true);
      const c = engine.camera;
      _euler.setFromQuaternion(c.quaternion, 'YXZ');
      _euler.y += yawDelta;
      _euler.x = Math.max(-1.5, Math.min(1.5, _euler.x + pitchDelta));
      _q.setFromEuler(_euler);
      _fwd.set(0, 0, -1).applyQuaternion(_q);
      _right.set(1, 0, 0).applyQuaternion(_q);
      const pos = c.position.clone()
        .addScaledVector(_fwd, forward)
        .addScaledVector(_right, right)
        .addScaledVector(_up, up);
      if (control && holdToken) {
        await control.invoke('camera.set', { position: pos.toArray(), quaternion: _q.toArray(), hold: false, token: holdToken, owner: 'dev:f3' });
      } else if (localHold) {
        localHold.pose.position = pos.toArray();
        localHold.pose.quaternion = _q.toArray();
        c.position.copy(pos);
        c.quaternion.copy(_q);
        c.updateMatrixWorld(true);
      }
      return { position: pos.toArray().map(n => +n.toFixed(4)), quaternion: _q.toArray().map(n => +n.toFixed(6)) };
    },

    /** One-click screenshot via engine.writePng. */
    screenshot(outPath, opts) {
      engine.writePng(outPath, opts);
      return { path: outPath, frame: engine.time?.frame ?? 0 };
    },

    /** Restart-free single-frame AOV capture and optional region comparison against a reference frame. */
    async captureAov(channelOrOpts = null, opts = {}) {
      let channels = sceneChannels;
      let rect = opts?.rect ?? null;
      if (typeof channelOrOpts === 'string') {
        channels = [channelOrOpts];
      } else if (Array.isArray(channelOrOpts)) {
        channels = channelOrOpts;
      } else if (channelOrOpts && typeof channelOrOpts === 'object') {
        if (Array.isArray(channelOrOpts.channels)) channels = channelOrOpts.channels;
        else if (typeof channelOrOpts.channel === 'string') channels = [channelOrOpts.channel];
        if (channelOrOpts.rect !== undefined) rect = channelOrOpts.rect;
      }
      return captureSingleFrameAov(engine, { channels, rect });
    },

    compareRegions(beforeRgba, afterRgba, width, height, region = null, thresholds = {}) {
      const before = computeRegionStats(beforeRgba, width, height, region, thresholds);
      const after = computeRegionStats(afterRgba, width, height, region, thresholds);
      const stats = compareRegionStats(before, after, thresholds);
      const pixels = compareRegionPixels(beforeRgba, afterRgba, width, height, region, thresholds);
      return { ok: stats.ok && pixels.ok, diffs: stats.diffs, stats, pixels, before, after };
    },

    /**
     * Undoable in-memory preview for camera, lights, and non-physics/non-saved render objects.
     * Refuses live mutation when target affects physics or saves (returns copyOnly diff instead).
     * Never writes back source files or saves.
     */
    preview({ target = 'camera', prop, value, space = 'world', unit = '' }) {
      const { obj, id, attributionKind } = resolveTarget(engine, target);
      const guard = isProtectedTarget(engine, obj);
      const frame = engine.time?.frame ?? 0;

      const current = obj[prop];
      const oldValue = prop === 'color' && current?.getHexString ? '#' + current.getHexString() : cloneVal(current);
      const diff = {
        id,
        prop,
        attributionKind,
        space,
        unit,
        oldValue,
        newValue: cloneVal(value),
        controller: 'dev:f3',
        frame,
        persisted: false,
      };

      if (guard.blocked) {
        diff.copyOnly = true;
        diff.reason = guard.reason;
        diffLog.push(diff);
        return { applied: false, copyOnly: true, reason: guard.reason, diff };
      }

      const applyProp = val => {
        if (prop === 'position' || prop === 'scale') {
          if (Array.isArray(val)) obj[prop].fromArray(val);
          else obj[prop].set(val.x, val.y, val.z);
          obj.updateMatrixWorld?.(true);
        } else if (prop === 'rotation') {
          if (Array.isArray(val)) obj.rotation.set(val[0], val[1], val[2]);
          else obj.rotation.set(val.x, val.y, val.z);
          obj.updateMatrixWorld?.(true);
        } else if (prop === 'color' && obj.color?.set) {
          obj.color.set(val);
        } else if (prop === 'fov' && obj.isPerspectiveCamera) {
          obj.fov = val;
          obj.updateProjectionMatrix();
        } else if (prop === 'intensity' || prop === 'visible') {
          obj[prop] = val;
        } else {
          throw codedError('f3-preview-prop', `F3 preview: unsupported property "${prop}" (allowed: position, rotation, scale, visible, fov, intensity, color)`);
        }
      };

      // The public diff is rounded and editable. Undo needs the original linear color and pose.
      const original = current?.clone?.() ?? current;
      applyProp(value);
      previewStack.push({ diff, undo: () => applyProp(original) });
      diffLog.push(diff);
      return { applied: true, copyOnly: false, diff };
    },

    undo() {
      const top = previewStack.pop();
      if (!top) return { undone: false };
      top.undo();
      return { undone: true, diff: top.diff };
    },

    undoAll() {
      let count = 0;
      while (previewStack.length) {
        previewStack.pop().undo();
        count++;
      }
      return { undoneCount: count };
    },

    /** Export structured diff payload for copy-paste (never writes source files or saves). */
    copyDiff() {
      return {
        format: 'threedog.f3.diff.v1',
        persistedToDisk: false,
        entries: diffLog.map(d => ({ ...d })),
      };
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      api.undoAll();
      await releaseFlycam({ restore: true });
      for (const s of subs.splice(0)) s?.remove?.();
      open = false;
    },
  };

  return api;
}
