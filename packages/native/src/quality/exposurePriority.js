// Pure JS exposure priority, conflict reporting, and fixed-multiplier helpers (zero Three.js/TSL imports so offline tools & capabilities.js stay dual-Three safe).
import { codedError } from '../../../engine/core/base/errorHints.js';
import { exposureToEv100 } from '../../../engine/render/units.js';

/** Exact EV100 corresponding to a fixed 1.0x linear exposure multiplier (never EV100 = 1). */
export const FIXED_UNITY_EV100 = exposureToEv100(1.0);

/** Build a quality.exposure config for a fixed linear exposure multiplier (default 1.0x). */
export function fixedExposure(multiplier = 1.0) {
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw codedError('native-quality-option', 'fixedExposure(multiplier) expects a positive finite multiplier', TypeError);
  }
  return { ev100: exposureToEv100(multiplier) };
}

// Keep author input distinct from Engine's normalized params. In particular, an
// implicit low-level fixed mode is not an explicit autoExposure:false.
export function exposureAttribution(engine, raw, quality) {
  const step = engine.time?.tick ?? 0, profile = engine._renderProfile;
  if (engine.draw) return {
    requested: 'game-draw', effective: 'unknown', controller: 'game-draw',
    reason: 'custom draw owns the frame', step, evidenceSource: 'unknown', conflicts: [],
  };
  const q = engine.quality;
  const fixed = q?.exposureOpt?.fixed != null;
  const explicit = raw.autoExposure !== undefined;
  const pictureOff = raw.picture === false;
  const configuredBy = explicit ? 'autoExposure:' + raw.autoExposure : pictureOff ? 'picture:false'
    : profile?.exposureWriter === 'createEngine' ? 'createEngine' : profile?.exposureWriter ?? 'default';
  const post = engine.gfx?.post;
  const fx = post?.byRole('exposure', 'autoExposure').find(h => h.enabled) ?? post?.get('autoExposure');
  const held = fx && post._held(fx);
  const writer = fx && engine.mod.get('post.' + fx.name + '.enabled').row().writer;
  const runtime = fx && (writer !== 'default' || !fx.enabled || profile?.exposure !== 'auto');
  const controller = fixed ? 'quality.exposure.ev100' : runtime ? 'post.' + fx.name + '.enabled'
    : !fx && profile?.exposure === 'auto' ? 'post (removed)' : configuredBy;
  const effective = !q?.prepared || q.pending ? 'pending' : (quality ?? q.describe()).exposure;
  const requested = fixed ? { mode: 'fixed', ev100: q.exposureOpt.ev100 } : fx ? (fx.enabled ? 'auto' : 'off') : profile?.exposure ?? 'fixed';
  const conflicts = [];
  if (fixed && raw.autoExposure === true) conflicts.push({
    source: 'quality.exposure.ev100 vs autoExposure:true', winner: controller,
    fix: 'Omit quality.exposure.ev100 to use automatic metering, or set autoExposure: false.',
  });
  if (!fixed && pictureOff && raw.autoExposure === true) conflicts.push({
    source: 'picture:false vs autoExposure:true', winner: 'autoExposure:true',
    fix: 'Omit autoExposure: true to keep picture: false ungraded, or omit picture: false.',
  });
  const reason = effective === 'pending' || effective.mode === 'pending' ? 'awaiting a drawn frame'
    : fixed ? 'explicit physical EV controls exposure before trim'
    : held ? 'held: ' + held
    : (effective.mode === 'auto') !== !!fx?.enabled ? 'request changed since the last draw'
    : !fx ? 'no exposure stage installed; unity multiplier before trim'
    : fx.enabled ? 'automatic metering' : 'automatic metering disabled';
  return {
    requested, effective, controller, configuredBy, ...(writer && { writer }), ...(held && { held }),
    reason, step, evidenceSource: 'direct', conflicts,
  };
}

export function resolveExposurePriority(engine, decision = engine._attribution?.exposure()) {
  const q = engine.quality;
  const effective = decision?.effective === 'unknown' ? { mode: 'game' }
    : decision?.effective === 'pending' ? { mode: 'pending' }
    : decision?.effective ?? q?.describe()?.exposure ?? { mode: 'unknown' };
  return {
    order: ['game-draw', 'quality.exposure.ev100', 'runtime exposure effect', 'autoExposure', 'picture:false', 'renderProfile.exposure', 'host default'],
    managedDaylight: !!engine.host?.useDaylight, effective,
    controller: decision?.controller ?? 'unknown',
    fixedUnityEv100: FIXED_UNITY_EV100,
    fixedValue: q?.exposureOpt?.fixed ?? null,
    conflicts: decision?.conflicts ?? [],
  };
}
