// Shared animation state validation, clip lookup, transition fade resolution, and layer blending helpers
// used by both Animator and maskLayer so state schemas and transitions stay identical.
import * as THREE from 'three/webgpu';
import { missingText } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';
import { readParams, keysSchema } from '../base/params.js';
import { isOptions } from '../base/util.js';

export const GO_KEYS = ['fade'];
const STATE_KEYS = ['clip', 'blend', 'blend2d', 'param', 'params', 'sync', 'loop', 'then', 'lock', 'timing', 'rootMotion'];
const STATE_SCHEMA = keysSchema(STATE_KEYS);

/**
 * Find a clip by exact name, else by the part after the last '|' ('Idle' finds 'CharacterArmature|Idle').
 * @example findClip(model.animations, 'Sword_Slash')
 */
export function findClip(clips, name) {
  return THREE.AnimationClip.findByName(clips, name)
    ?? clips.find(c => c.name.slice(c.name.lastIndexOf('|') + 1) === name)
    ?? null;
}

/** Short clip name after the last '|' */
export const shortClipName = n => n.slice(n.lastIndexOf('|') + 1);

/** Collect clip names referenced by a state definition */
export function clipNamesOf(def) {
  if (def.blend2d) return def.blend2d.map(b => b.clip);
  if (def.blend) return def.blend.map(b => b.clip);
  return [def.clip];
}

/** Unique short clip names in a clip list */
export function shortClipList(clips) {
  return [...new Set(clips.map(c => shortClipName(c.name)))];
}

/** Validate each state definition against STATE_KEYS, and optionally collect missing-clip / missing-then problems */
export function validateStateDefs(states, clips, knownStates, whereFor, prefix = 'assets.animate()', checkClips = true) {
  for (const [st, def] of Object.entries(states)) {
    if (!isOptions(def)) continue;
    readParams(`${prefix} ${whereFor(st)}`, STATE_SCHEMA, def);
    const b = def.blend2d;   // a point without `at` would throw a raw TypeError from go() and from every frame after
    if (b != null && !(Array.isArray(b) && b.length && b.every(p => p && typeof p.clip === 'string' && Array.isArray(p.at) && p.at.length === 2 && p.at.every(Number.isFinite))))
      throw codedError('engine-misuse', `${prefix} ${whereFor(st)}.blend2d: a non-empty list of { clip: 'Walk', at: [x, z] } (where in the move plane that clip plays fully), got ${JSON.stringify(b)}`);
  }
  if (!checkClips) return [];
  const names = shortClipList(clips), out = [];
  for (const [st, def] of Object.entries(states)) {
    for (const clip of clipNamesOf(def)) {
      if (!findClip(clips, clip)) {
        out.push(`${prefix}: state "${st}" maps to a missing clip. ${missingText('clip', clip, names)}. Fix the clip name in ${whereFor(st)}, or remove the state`);
      }
    }
    if (def.then && !knownStates[def.then]) {
      out.push(`${prefix}: ${whereFor(st)}.then. ${missingText('animState', def.then, Object.keys(knownStates))}`);
    }
  }
  return out;
}

/** Resolve transition fade seconds between two states */
export function resolveFade(transitions, from, to, fallbackFade, fadeOverride) {
  return fadeOverride ?? transitions[`${from}>${to}`] ?? transitions[`*>${to}`] ?? transitions[`${from}>*`] ?? fallbackFade;
}

/** Whether action `a` is held active by another live layer in `layers` */
export function heldActionElsewhere(layers, a, cur) {
  return layers.some(o => o !== cur && !(o.w === 0 && o.target === 0) && o.actions.some(x => x.a === a));
}

export function releaseDriven(layers, name) {
  const layer = name && layers.find(l => l.name === name);
  if (!layer) return;
  layer.driven = false;
  layer.done = true;
  for (const { a } of layer.actions) a.paused = false;
}

/** Enter or crossfade to a state layer, creating and starting actions on demand */
export function enterLayerState({ layers, def, stateName, fadeSec, getAction, initialWeight, syncWeights }) {
  const actions = clipNamesOf(def).map(clip => ({ a: getAction(clip), clip }));
  if (actions.some(x => !x.a)) return null;
  const rate = fadeSec > 0 ? 1 / fadeSec : 1e9;   // not Infinity: 0 * Infinity (dt 0 behind a full still) is NaN
  for (const l of layers) { l.target = 0; l.rate = rate; }
  let layer = layers.find(l => l.name === stateName);
  if (!layer) {
    layer = { name: stateName, def, w: initialWeight(fadeSec, layers), actions };
    layers.push(layer);
    for (const { a } of actions) {
      // a clip another layer is playing keeps its time (states may share a clip); a fresh one starts over, at the speed a blend may have left on it
      if (!heldActionElsewhere(layers, a, layer)) a.reset().setEffectiveTimeScale(1).setEffectiveWeight(0);
      if (def.loop === false) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
      else a.setLoop(THREE.LoopRepeat, Infinity);
      a.play();
    }
  } else if (def.loop === false) {
    for (const { a } of actions) a.reset().play();
  }
  Object.assign(layer, { target: 1, rate, done: false, once: false, driven: false });
  for (const { a } of actions) a.paused = false;
  syncWeights();
  return actions[0].a;
}

/** Advance layer fade weights, stop faded-out actions, and compact `layers` in place; returns active weight sum */
export function stepLayers(layers, dt) {
  let j = 0, activeSum = 0;
  for (const l of layers) {
    if (l.w < l.target) l.w = Math.min(l.target, l.w + dt * l.rate);
    else if (l.w > l.target) l.w = Math.max(l.target, l.w - dt * l.rate);
    if (l.w === 0 && l.target === 0) {
      for (const { a } of l.actions) if (!heldActionElsewhere(layers, a, l)) a.setEffectiveWeight(0).stop();
      continue;
    }
    activeSum += l.w;
    layers[j++] = l;
  }
  layers.length = j;
  return activeSum;
}
