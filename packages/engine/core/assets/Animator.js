// Animation state machine: assets.animate(model, config) returns it. Native objects below.
//   const anim = engine.assets.animate(model, {
//     states: { idle: { clip: 'Idle' }, move: { blend: [{ clip: 'Walk', at: 1.5 }, { clip: 'Run', at: 6 }], param: 'speed' },
//               wave: { clip: 'Wave', loop: false, then: 'idle', lock: true },
//               attack: { clip: 'Sword_Slash', loop: false, timing: [[0, 0], [0.16, 0.35], [0.28, 0.6], [0.62, 1]] } },
//     transitions: { '*>idle': 0.3 },
//   });
//   anim.set('speed', 3); anim.go('move'); anim.action('wave');
//   anim.sync('attack', fighter.t); ... anim.sync(null);   // gameplay time drives the pose; null hands control back
// States are the mapping: game names (idle / attack / hurt) on the left, whatever the asset calls the clip on the right.
// The mapping can live in the asset manifest (models: { hero: { url, animation: { states } } }), merged under the code's config, so a new model
// never touches game code. anim.check([...actions]) lists what the game would miss.
// A clip name also matches the part after the last '|' ('Idle' finds 'CharacterArmature|Idle').
// Weights are managed here: each state has a fading weight, blend trees split it by parameter; all action weights sum to 1.
// A one-shot action emits anim:end { root, state } when done, then moves to its `then`. Native objects: mixer, actions (clip name -> AnimationAction).
// Distance LOD (config lod: { near: 30, far: 80 } metres, or false): the mixer updates every frame near the camera, 30 / 15 times a second farther, 7.5 when three did not draw it last frame (off screen, hidden; the renderer's draw stamps, on three an onBeforeRender mark),
// each time with the summed dt, so clip time stays exact; a model that gets nearer updates the same frame. Distance is viewDistance (core/assets/assetLod.js: metres on the
// default lens, scaled by the camera's lens, the measure every LOD shares), and the rate is per second, so 30 and 144 fps sample a far crowd alike. describe().animLod counts models per tier.
// Rule: animation is presentation; gameplay timing must not read it. The mixer advances per frame (dropped frames, step's frameEvery or a disposed model all skew it),
// so hit windows, stun and cooldowns count in fixed steps, and sync(state, t) is how that gameplay time reaches the pose: the clip never runs ahead or ends by itself.
import * as THREE from 'three/webgpu';
import { warnOnce, warnMissing } from '../base/validate.js';
import { frameId, drawStamps } from '../../render/backend.js';
import { nearestView, viewSet } from './assetLod.js';
import { readParams, keysSchema } from '../base/params.js';
import { addAim, addFeet, addLimb, ikRestore, ikRun, ikClear, ikReset } from './ik.js';
import { addChain, addSpring } from './ikAdvanced.js';
import { setMorph, getMorph, morphNames, morphRestore, morphStep, morphClear, morphDescribe } from './morphBlend.js';
import { createMaskLayer, syncLayerWeights } from './maskLayer.js';
import { initRootMotion, prepareRootMotion, pinRootBone, rootDelta as sampleRootDelta } from './rootMotion.js';
import {
  GO_KEYS, findClip, shortClipName, shortClipList,
  validateStateDefs, resolveFade, heldActionElsewhere, enterLayerState, releaseDriven, stepLayers,
} from './clipLayer.js';

export { findClip };

// Config keys: a typo (loops: false, state: {...}) would silently play the wrong thing, so both levels are checked like any other options
const CONFIG_KEYS = ['fade', 'states', 'transitions', 'params', 'rootMotion', 'lod', 'carrier'];
const LOD_KEYS = ['near', 'far'];
// Seconds between mixer updates per tier (near: every frame). The mixer takes the summed dt in one call, so clip time stays exact and only the sampling rate drops.
// Seconds, not frames: a frame count gave a far model 36 updates a second at 144 fps and 7.5 at 30, the cost and the look both following the monitor
const INTERVAL = Object.freeze({ near: 0, mid: 1 / 30, far: 1 / 15, hidden: 2 / 15 });
const EPS = 1e-6;   // seconds: summed frame times land on an interval with float error (4 × 1/60 vs 1/15), which must not cost a frame
// engine -> { set: the live Animators, frames: frames counted by the one frame hook }: one table, one hook per engine, describe().animLod counts the table
const LIVE = new WeakMap();
const _wp = new THREE.Vector3();
const r3 = v => Math.round(v * 1000) / 1000;

const BLEND1D_CACHE = new WeakMap();

export class Animator {
  /** mappedIn (from Assets.animate): { label, states } when part of the mapping came from the manifest, so fix texts point at the data, not at code */
  constructor(engine, root, config = {}, mappedIn = null) {
    // config is the code's options merged over the manifest mapping, so name both places a typo can be in
    readParams(mappedIn ? `assets.animate() / ${mappedIn.label}` : 'assets.animate()', keysSchema(CONFIG_KEYS), config);
    const { fade = 0.25, states = {}, transitions = {}, params = {}, rootMotion, lod = {}, carrier } = config;
    this.engine = engine;
    this._mappedIn = mappedIn;
    this.root = root;
    this.fade = fade;
    this.states = states;
    this.transitions = transitions;
    this.params = { speed: 0, ...params };
    /** Root motion default for states (false / omitted = off; true = auto root/hips bone; string = bone name; { bone?, y? }) */
    this.rootMotion = rootMotion;
    /** Distance tiers for the per-frame update (metres from the camera on the default lens, see viewDistance): near every frame, to far 30 times a second, beyond 15; not drawn last frame 7.5. false = always every frame */
    this.lod = lod === false ? null : { near: 30, far: 80, ...readParams('assets.animate() lod', keysSchema(LOD_KEYS), lod) };
    this._acc = 0; this._since = Infinity; this._tier = 'near';   // summed dt, frame seconds since the last update (Infinity: the first frame updates), tier of the last decision
    this._meshes = null; this._marks = null; this._drawn = 0;   // the model's meshes; on three the wrapped onBeforeRender of each stamps _drawn with the frame it was drawn in (shadow pass included), see _tierNow
    /** @internal root-motion bone/track cache (rootMotion.js) */ this._rm = null;
    this.mixer = new THREE.AnimationMixer(root);
    this.mixer.addEventListener('finished', ev => this._finished(ev.action));
    this.clips = root.animations;
    this.actions = new Map();   // clip name (as written in the state) -> three.js AnimationAction
    this.state = null;
    this._layers = [];          // states being shown: { name, def, w, target, rate, actions: [{ a, clip }], driven }
    this._return = null;        // state to return to when an action() one-shot ends
    this._driven = null;        // state currently posed by sync(); go() and action() leave it alone
    this._t = 0;                // last gameplay time passed to sync (describe)
    // A static model (a procedural prop, a model exported without clips) has nothing to play: no dev warnings, no per-frame hook; go() / action() just return null.
    this.hasClips = this.clips.length > 0;
    this._live = false;   // in the engine's table of updating Animators (LIVE)
    /** @internal the time channel's scale for this model, () => number (carrier.rate). null: engine time as it is */
    this._rate = carrier?.rate ?? null;
    this._maskLayers = [];        // masked animation layers (maskLayer.js), blended after base mixer and before IK
    this._ik = [];                // IK layers (ik.js / ikAdvanced.js), run after the mixer in the order added
    this._ikPose = new Map();     // bone IK writes -> { q, p, n }: its pose before IK, put back before the next mixer update
    this._morphIndex = null;      // lazy morph target index (morphBlend.js)
    this._morphs = null;          // active morph target weight overrides (morphBlend.js)
    this._captureBindPose();
    /** @internal ground height for addFeet, (x, z, y) => y (carrier.ground: a Character hands over its own, with platforms) */
    this._ground = carrier?.ground ?? ((x, z, y) => engine.ground.height(x, z, y));
    /** @internal may the feet stand now (carrier.standing: a Character says no while it jumps or swims) */
    this._standing = carrier?.standing ?? (() => true);
    this._holds = new Set();      // who keeps the bones from the mixer (hold())
    if (this.hasClips) {
      this._check();
      initRootMotion(this);
      this._join();
    }
  }
  /** @internal true while this Animator is in the engine's table of updating Animators (a Character then leaves the pose hook to it) */
  get live() { return this._live; }
  /** @internal join the engine's table of updating Animators; a model without clips joins only once an IK or mask layer needs it */
  _join() {
    if (this._live) return;
    const e = this.engine;
    let t = LIVE.get(e);
    if (!t) {
      LIVE.set(e, t = { set: new Set(), frames: 0, rf: -1, hook: null, views: [] });
      e.describe?.add?.('animLod', () => lodCounts(t.set));
    }
    if (!t.hook) {
      // one hook for all models; time.still sends dt 0 so a paused game still lets go() / sync() show
      t.hook = e._onAnimate(dt => {
        // "last frame" means the last frame that rendered: a stepped / headless engine draws nothing, and must not turn every model hidden
        const rf = frameId(e.renderer);
        if (rf === undefined || rf !== t.rf) { t.frames++; t.rf = rf; }
        // the mixer gets game time (0 while still), the schedule runs on frame time: a paused game still shows a far model's go() / sync() within its interval
        viewSet(e.cameras?.renderCameras() ?? (e.camera ? [e.camera] : []), t.views);   // split screen: the nearest camera picks the tier
        for (const a of t.set) a._frame(e.time.still ? 0 : dt * (a._rate?.() ?? 1), t.frames, dt);
      });
    }
    t.set.add(this); this._live = true;
  }
  /** @internal leave the table (a clip-less model whose last IK / mask layer went; dispose); the last one out takes the frame hook down */
  _leave() {
    if (!this._live) return;
    const t = LIVE.get(this.engine);
    t.set.delete(this); this._live = false;
    if (!t.set.size) { t.hook.remove(); t.hook = null; }
  }
  /** Which tier this model is in now: not drawn last frame (off screen, hidden, any reason) is 'hidden', else by camera distance. No camera (a test engine): near. */
  _tierNow(frame) {
    const cam = this.engine.camera, root = this.root;
    if (!this.lod || !cam) return 'near';
    if (!this._meshes) {   // once the model has meshes; the renderer culls and draws them, so what it drew is the truth, no frustum maths of ours
      const meshes = [];
      root.traverse(o => { if (o.isMesh) meshes.push(o); });
      if (meshes.length) {
        this._meshes = meshes; this._drawn = frame;   // one frame of grace before the first draw
        // three has no "drawn" record, so its draw hook leaves one; the native renderer keeps one itself (drawStamps) and its draws stay on the fast road
        if (!drawStamps(this.engine.renderer)) {
          this._marks = meshes.map(o => {
            const prev = o.onBeforeRender, mark = (...a) => { this._drawn = LIVE.get(this.engine).frames; prev.apply(o, a); };
            o.onBeforeRender = mark; return { o, prev, mark };
          });
        }
      }
    }
    if (this._meshes) {
      const stamps = drawStamps(this.engine.renderer);
      // native: a mesh drawn in the renderer's last frame carries that frame's id; hook-stamped three: _drawn is the engine frame it was drawn in
      if (stamps) { const rf = frameId(this.engine.renderer); if (this._meshes.some(o => stamps.get(o) === rf)) this._drawn = frame - 1; }   // the hook runs before this frame's draw: same count as the three side
      if (frame - this._drawn > 1) return 'hidden';
    }
    const d = nearestView(LIVE.get(this.engine).views, root.getWorldPosition(_wp)).vd;
    return d <= this.lod.near ? 'near' : d <= this.lod.far ? 'mid' : 'far';
  }
  /**
   * Per frame: update now, or add dt to the pile and wait for the tier's interval. A ragdoll (held) and a model without a camera always update.
   * dt: game seconds for the mixer; clock: frame seconds the interval counts (dt alone stops at 0 while paused). Defaults to dt.
   */
  _frame(dt, frame, clock = dt) {
    if (this.held) { this._acc = 0; this._since = Infinity; this.update(dt); return; }
    this._tier = this._tierNow(frame);
    this._acc += dt; this._since += clock;
    const every = INTERVAL[this._tier];
    if (this._since < every - EPS) return;   // a nearer tier has a shorter interval, so it flushes the pile at once
    // the overshoot carries into the next wait, so the rate a second is the interval's at any frame time (144 fps: 9 and 10 frames in turn, 15 a second);
    // more than one interval over (a long frame, the first one) starts afresh rather than updating in bursts
    const over = this._since - every;
    this._since = over < every ? Math.max(0, over) : 0;
    const d = this._acc; this._acc = 0;
    this.update(d);
  }
  /** Dev check at build time: the same problems check() returns, minus the game's action list (the Animator does not know it). */
  _check() {
    for (const p of validateStateDefs(this.states, this.clips, this.states, st => this._where(st))) warnOnce(p);
  }
  /** Where a state is written: the manifest entry when the mapping came from there (data), else the code's states. */
  _where(st) {
    const m = this._mappedIn;
    return m && (m.states.includes(st) || !this.states[st]) ? `${m.label}.states.${st}` : `states.${st}`;
  }
  _problems() {
    return validateStateDefs(this.states, this.clips, this.states, st => this._where(st));
  }
  /**
   * Check the mapping against the action names the game plays: every problem as text with its fix, [] when all of them will play.
   * Covers an action without a state, a state whose clip is not in the model, a `then` that is not a state, and a model without clips.
   * Call it once after building (a test, the dev console): a bad name in go() / sync() only warns at the moment it is played.
   * @example anim.check(['idle', 'walk', 'attack', 'hurt'])   // [] or ['action "hurt" has no state. Add it to ... states.hurt: { clip: ... } (clips in the model: Death, Idle, ...)']
   * @param {string[]} [actions] @returns {string[]}
   */
  check(actions = []) {
    if (!this.hasClips) return actions.length ? [`assets.animate(): the model has no animation clips, so ${actions.join(', ')} cannot play. Export the glTF with its animations (Blender: Animation > include all actions), or play them procedurally`] : [];
    const names = shortClipList(this.clips);
    const missing = actions.filter(n => !this.states[n]).map(n => `assets.animate(): action "${n}" has no state. Add it to ${this._where(n)}: { clip: '<name>' } (clips in the model: ${names.join(', ')})`);
    return missing.concat(this._problems());
  }
  /** Get the action for a clip (null if there is no such clip). */
  _action(name) {
    if (!this.actions.has(name)) {
      const c = findClip(this.clips, name);
      if (!c) return null;
      this.actions.set(name, this.mixer.clipAction(c));
    }
    return this.actions.get(name);
  }
  _fadeFor(from, to, fade) {
    return resolveFade(this.transitions, from, to, this.fade, fade);
  }

  /**
   * Turn a bone, or a chain spread from the body out, to look at a target, as the last layer on top of the clips (also on a model without clips).
   * The last bone's forward is the model's front in its bind pose, whatever way the rig's axes point (forward: [x, y, z] in its own axes overrides).
   * limit: degrees it may turn away from where the animation points it (beyond, it stops at the limit); speed: degrees per second; weight 0-1 fades
   * in and out over fade seconds; target null looks ahead again. Weight 0 leaves the animation pose exactly; remove() puts it back at once.
   * @example const look = npc.anim.addAim({ bones: ['Neck', 'Head'], target: engine.players.local.character.root, limit: 70 });
   * look.set({ target: null }); look.remove();
   * @param {{ bones: string | string[], target?: import('three/webgpu').Object3D | import('three/webgpu').Vector3 | [number, number, number] | null, limit?: number, speed?: number, weight?: number, fade?: number, forward?: [number, number, number] }} opts
   * @returns {{ set(opts: { target?: any, limit?: number, speed?: number, weight?: number, fade?: number }): any, remove(): void, describe(): { kind: string, bones: string[], weight: number } }}
   */
  addAim(opts) { return addAim(this, opts); }
  /**
   * Feet on the ground: each leg (upper, lower, foot) bends so the foot stands on the ground under it, and the hips lower when one foot must reach down
   * (stairs, slopes). The ground is the model's own: engine.ground.height, or for a Character its walking ground with platforms (only while grounded).
   * legs: [[upper, lower, foot], ...] bone names, found by name when left out; reach: the most a foot moves up or down (m); far: beyond this distance from
   * the camera it fades out and asks nothing; speed: how fast a foot follows a new height (1/s); ground: (x, z, y) => height overrides the ground.
   * @example const feet = engine.players.local.character.anim.addFeet();   feet.set({ weight: 0 });
   * @param {{ legs?: string[][], hips?: string, reach?: number, far?: number, speed?: number, weight?: number, fade?: number, ground?: (x: number, z: number, y: number) => number }} [opts]
   * @returns {{ set(opts: { reach?: number, far?: number, speed?: number, weight?: number, fade?: number, ground?: Function }): any, remove(): void, describe(): { kind: string, bones: string[], weight: number } }}
   */
  addFeet(opts) { return addFeet(this, opts); }
  /**
   * Two-bone limb IK (hands reaching for weapons/doors/ledges, or custom legs): bends [upper, mid, end] toward `target` with optional `pole` and `alignRotation`.
   * Pass `limb: 'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg'` for auto-detection or `bones: ['UpperArm.R', 'LowerArm.R', 'Hand.R']`.
   * @example const grip = anim.addLimb({ limb: 'leftArm', target: foregrip, alignRotation: true });
   */
  addLimb(opts) { return addLimb(this, opts); }
  /**
   * Multi-bone FABRIK IK chain (tails, tentacles, spines, mechanical arms): solves N >= 2 bones toward `target` with optional `pole` bias.
   * @example const tail = anim.addChain({ bones: ['Tail.001', 'Tail.002', 'Tail.003', 'Tail.004'], target: goal });
   */
  addChain(opts) { return addChain(this, opts); }
  /**
   * Verlet spring-bone secondary dynamics (hair, capes, tails, ribbons): trails parent motion with stiffness, damping, gravity and maxAngle clamp.
   * @example const hair = anim.addSpring({ bones: ['Hair.001', 'Hair.002', 'Hair.003'], stiffness: 20, damping: 0.35 });
   */
  addSpring(opts) { return addSpring(this, opts); }
  /**
   * Set or smoothly fade a morph target weight across all meshes under the model (`weight: null` releases the override back to baseline/clip).
   * @example anim.setMorph('smile', 0.8, { fade: 0.2 }); anim.setMorph('smile', null);
   */
  setMorph(name, weight, opts) { return setMorph(this, name, weight, opts); }
  /** Read the current weight of a morph target by name (active override or live mesh influence, 0 if missing). */
  getMorph(name) { return getMorph(this, name); }
  /** List sorted unique morph target names present on meshes under this model. */
  morphNames() { return morphNames(this); }
  /**
   * Bone-mask animation layer (e.g. `mask: 'upper'` to swing a sword or aim a rifle while the legs keep running/strafing; `blendMode: 'additive'` stacks deltas).
   * Returns `{ name, state, go(state | null), action(name), sync(state | null, t), set({ weight, fade }), describe(), remove() }`.
   * @example const upper = anim.addLayer({ mask: 'upper', states: { slash: { clip: 'Sword_Slash', loop: false } } });
   */
  addLayer(opts) { return createMaskLayer(this, findClip, opts); }

  /** Set a parameter for blend trees (e.g. speed). */
  set(param, v) { this.params[param] = v; return this; }

  /**
   * Switch to a state ({ fade }: transition seconds). Returns the action, or null (with a dev warning) if the state or its clip does not exist.
   * Does not switch while the current state is locked and unfinished, or while sync() drives a state.
   * @example anim.go('idle'); anim.go('run', { fade: 0.1 })
   */
  go(state, opts) {
    const fade = opts === undefined ? undefined : readParams('animator.go()', keysSchema(GO_KEYS), opts).fade;
    if (this._driven) return this._layers.find(l => l.name === this._driven).actions[0].a;
    const cur = this._layers.find(l => l.name === this.state && l.target === 1);
    if (cur && state === this.state && !cur.done) return cur.actions[0].a;   // already in this state (a finished one-shot may replay)
    if ((cur?.def.lock || cur?.once) && !cur.done) return cur.actions[0].a;
    return this._enter(state, fade);
  }
  /** Switch unconditionally (go after its guards, and sync). */
  _enter(state, fade) {
    if (!this.hasClips) return null;   // static model: nothing to play, nothing to warn about
    const def = this.states[state];
    if (!def) { warnMissing('animState', state, Object.keys(this.states)); return null; }
    const a = enterLayerState({
      layers: this._layers,
      def,
      stateName: state,
      fadeSec: this._fadeFor(this.state, state, fade),
      getAction: clip => this._action(clip),
      initialWeight: (_f, layers) => (layers.some(l => l.w > 0) ? 0 : 1),   // the first state shows immediately
      syncWeights: () => this._weights(),
    });
    if (a) this.state = state;
    return a;
  }
  /** Play a one-shot action: when done, go to the state's `then`; without `then` (or given a bare clip name) return to the previous state ({ fade } like go). */
  action(name, opts) {
    const prev = this.state, def = this.states[name];
    if (!def) {
      if (!findClip(this.clips, name)) { if (this.hasClips) warnMissing('clip', name, this.clips.map(c => shortClipName(c.name))); return null; }
      this.states[name] = { clip: name, loop: false, lock: true };
    }
    const a = this.go(name, opts);
    if (a && this.state === name) {
      // only a clip that ends can hold the state until it ends: a looping state would lock the animator for good
      if (this.states[name].loop === false) this._layers.find(l => l.name === name).once = true;   // not interrupted by the character's per-frame go() until it ends
      if (!this.states[name].then && prev !== name) this._return = prev;   // a repeat press of the same action keeps the state to go back to
    }
    return a;
  }

  /**
   * Gameplay drives the clock: show `state` at gameplay time `t` (seconds since the gameplay action started, counted in fixed steps).
   * While synced the clip does not advance or end by itself, and go() / action() leave it alone (a character's per-frame locomotion cannot override it).
   * The state's `timing` maps gameplay seconds to clip seconds: a number = the gameplay length the whole clip is stretched over,
   * or [[gameT, clipT], ...] pairs (piecewise linear) to land the swing on the hit phase. Without timing, clip seconds = t.
   * sync(null) hands control back (the next go() switches as usual). Call it every frame or fixed step; cheap when nothing changes.
   * @example
   * // states: { slash: { clip: 'Sword_Slash', loop: false, timing: [[0, 0], [0.16, 0.4], [0.28, 0.6], [0.62, 1]] } }
   * engine.onFrame(() => fighter.act ? anim.sync('slash', fighter.act.t) : anim.sync(null));
   * @param {string | null} state @param {number} [t] @returns {import('three/webgpu').AnimationAction | null}
   */
  sync(state, t = 0) {
    if (state == null) {
      releaseDriven(this._layers, this._driven);
      this._driven = null;
      return null;
    }
    if (this._driven !== state || !this._layers.some(l => l.name === state && l.target === 1)) {
      if (!this._enter(state)) return null;
      if (this._driven !== state) releaseDriven(this._layers, this._driven);
      const l = this._layers.find(x => x.name === state);
      l.driven = true; this._driven = state;
      for (const { a } of l.actions) { a.paused = true; a.enabled = true; }
    }
    this._t = t;
    const def = this.states[state], l = this._layers.find(x => x.name === state);
    for (const { a } of l.actions) a.time = this._clipTime(def, a.getClip().duration, t);
    return l.actions[0].a;
  }
  /** Gameplay seconds -> clip seconds through the state's timing; looping states wrap, one-shots clamp to the clip. */
  _clipTime(def, dur, t) {
    if (!(dur > 0)) return 0;
    const k = def.timing;
    let c = t;
    if (typeof k === 'number') c = k > 0 ? t / k * dur : 0;
    else if (Array.isArray(k) && k.length) {
      c = k[k.length - 1][1];
      if (t <= k[0][0]) c = k[0][1];
      else for (let i = 1; i < k.length; i++) if (t < k[i][0]) { const [t0, c0] = k[i - 1], [t1, c1] = k[i]; c = c0 + (c1 - c0) * (t - t0) / (t1 - t0); break; }
    }
    return def.loop === false ? Math.min(Math.max(c, 0), dur) : ((c % dur) + dur) % dur;
  }

  _finished(action) {
    if (this._disposed) return;
    const layer = this._layers.find(l => l.name === this.state);
    if (!layer || layer.driven || !layer.actions.some(x => x.a === action)) return;
    layer.done = true;
    const finishedState = layer.name;
    const next = layer.def.then ?? this._return;
    this._return = null;
    this.engine.events.emit('anim:end', { root: this.root, state: finishedState });
    if (next && !this._disposed && this.state === finishedState) this.go(next);
  }

  /**
   * Deterministic root displacement over gameplay interval [fromT, toT], sampled directly from the root / hips position VectorKeyframeTrack
   * (independent of render frames and mixer.update). Handles one-shot clamping, looping wrap-around, and state timing.
   * Default returns world-space { x, y, z } rotated by opts?.yaw ?? this.root.rotation.y; pass { local: true } for bone-local delta or { out } to reuse an object.
   * @param {string} state
   * @param {number} fromT
   * @param {number} toT
   * @param {{ yaw?: number, local?: boolean, y?: boolean, out?: { x: number, y: number, z: number } }} [opts]
   * @returns {{ x: number, y: number, z: number }}
   * @example const d = anim.rootDelta('roll', prevT, t, { yaw: ch.facing });
   */
  rootDelta(state, fromT, toT, opts) { return sampleRootDelta(this, findClip, state, fromT, toT, opts); }

  /** Whether something holds the animation off (hold()) */
  get held() { return this._holds.size > 0; }
  /**
   * Keep the animation off the bones while physics or a game owns them (a ragdoll): the mixer, masks and IK write nothing, attachments still follow the pose.
   * Several holders may stack; the animation runs again when every one has called remove().
   * @example const h = anim.hold();   // physics drives the bones; h.remove() gives them back
   * @returns {{ remove(): void }}
   */
  hold() {
    const h = { remove: () => { if (this._holds.delete(h) && !this._holds.size) ikReset(this); } };
    this._holds.add(h);
    return h;
  }

  /** @internal Per frame: advance fades, split blend-tree weights by parameter, sync stride, then advance the mixer (the engine calls it). */
  update(dt) {
    if (this.held) { this.afterPose?.(dt); return; }   // physics owns the bones (a ragdoll): the mixer writes nothing, attachments still follow the pose
    if (this._ik.length) ikRestore(this);
    if (this.hasClips && this._morphs?.size) morphRestore(this);
    for (let i = this._maskLayers.length - 1; i >= 0; i--) this._maskLayers[i].restore();
    stepLayers(this._layers, dt);
    this._weights();
    const pinActive = prepareRootMotion(this);
    this.mixer.update(dt);
    if (this._morphs?.size) morphStep(this, dt);
    for (const ml of this._maskLayers) ml.step(dt);
    if (pinActive || this._rm) pinRootBone(this);
    if (this._ik.length) ikRun(this, dt);   // IK is the pose's last layer, before anything is attached to it
    this.afterPose?.(dt);   // Character.onPose callbacks (the pose is final here)
  }
  _weights() { syncLayerWeights(this._layers, this.params, d => this._blend(d)); }
  /** Blend-tree weights: a parameter between two `at` values splits proportionally across the two neighbours. */
  _blend(def) {
    const v = this.params[def.param ?? 'speed'] ?? 0, b = def.blend;
    let w = BLEND1D_CACHE.get(def);
    if (!w || w.length !== b.length) { w = new Float64Array(b.length); BLEND1D_CACHE.set(def, w); }
    w.fill(0);
    if (v <= b[0].at) w[0] = 1;
    else if (v >= b[b.length - 1].at) w[b.length - 1] = 1;
    else for (let i = 0; i < b.length - 1; i++) if (v >= b[i].at && v < b[i + 1].at) { const t = (v - b[i].at) / (b[i + 1].at - b[i].at); w[i] = 1 - t; w[i + 1] = t; }
    return w;
  }
  /**
   * What is showing, as plain data (describe, dev bridge, tests): state, its clip and clip time, progress 0-1 through the clip,
   * whether gameplay drives it (and the last gameplay t), and every fading state's weight.
   * @example engine.players.local.character.anim.describe()   // { state: 'attack', clip: 'Sword_Slash', time: 0.42, progress: 0.42, driven: true, t: 0.2, weights: { attack: 0.8, idle: 0.2 } }
   */
  describe() {
    const l = this._layers.find(x => x.name === this.state), a = l?.actions[0].a, dur = a?.getClip().duration || 0;
    const total = this._layers.reduce((s, x) => s + x.w, 0) || 1;   // shown as shares, like the mixer weights (they sum to 1)
    return { state: this.state, clip: l?.actions[0].clip ?? null, time: a ? r3(a.time) : 0, progress: dur ? r3(a.time / dur) : 0,
      driven: !!l?.driven, ...(l?.driven && { t: r3(this._t) }), weights: Object.fromEntries(this._layers.map(x => [x.name, r3(x.w / total)])),
      ...(this._maskLayers.length && { layers: this._maskLayers.map(m => m.handle.describe()) }),
      ...(this._ik.length && { ik: this._ik.map(x => ({ kind: x.kind, bones: x.names, weight: r3(x.w) })) }),
      ...(this._morphs?.size && { morphs: morphDescribe(this) }) };
  }
  _captureBindPose() {
    this._bindPose = null;        // initial bone TRS snapshot for additive layers (maskLayer.js)
    const bp = new Map();
    this.root.traverse(o => { if (o.isBone) bp.set(o, [o.quaternion.x, o.quaternion.y, o.quaternion.z, o.quaternion.w, o.position.x, o.position.y, o.position.z, o.scale.x, o.scale.y, o.scale.z]); });
    if (bp.size) this._bindPose = bp;
  }
  _clearDrawMarks() {
    for (const m of this._marks ?? []) if (m.o.onBeforeRender === m.mark) m.o.onBeforeRender = m.prev;
    this._marks = this._meshes = null;
  }
  // A holder or a procedural rig owns concrete bones, not just clip names. Keep the
  // entire old model until those handles leave, before any live copy is changed.
  _swapProblem(scene) {
    if (this._disposed) return null;
    if (this.held || this._ik.length || this._maskLayers.length || this._morphs?.size)
      return 'release animation holds, IK, masks and morph overrides before replacing the rig';
    for (const layer of this._layers) for (const { clip } of layer.actions) {
      const next = findClip(scene.animations, clip);
      if (!next) return 'missing active clip ' + clip;
      for (const track of next.tracks) {
        const { nodeName } = THREE.PropertyBinding.parseTrackName(track.name);
        if (!THREE.PropertyBinding.findNode(scene, nodeName)) return 'missing animation target ' + track.name;
      }
    }
    return null;
  }
  // Preserve the Animator, mixer, layer weights and gameplay sync. Three bindings
  // cache node identities, so even a clip with the same name must be reacquired.
  _rebind() {
    if (this._disposed) return;
    const playback = new Map();
    for (const layer of this._layers) for (const { a } of layer.actions) {
      playback.set(a, { phase: a.time / (a.getClip().duration || 1), paused: a.paused, enabled: a.enabled,
        loop: a.loop, repetitions: a.repetitions, clampWhenFinished: a.clampWhenFinished, timeScale: a.timeScale });
    }
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.root);
    this.actions.clear();
    this._clearDrawMarks();
    this._captureBindPose();
    this._rm = this._morphIndex = null;
    this.clips = this.root.animations;
    this.hasClips = this.clips.length > 0;
    if (!this.hasClips) { this._leave(); return; }
    this._join();
    initRootMotion(this);
    for (const layer of this._layers) for (const x of layer.actions) {
      const { phase, ...settings } = playback.get(x.a);
      const a = x.a = this._action(x.clip);
      Object.assign(a, settings);
      a.time = layer.driven ? this._clipTime(layer.def, a.getClip().duration, this._t) : phase * a.getClip().duration;
      a.play();
    }
    this._weights();
    const pin = prepareRootMotion(this);
    this.mixer.update(0);
    if (pin || this._rm) pinRootBone(this);
  }
  /** Call when no longer needed to stop per-frame updates. */
  dispose() {
    this._disposed = true;
    this._leave();
    this._clearDrawMarks();
    ikClear(this);
    morphClear(this);
    for (const m of [...this._maskLayers].reverse()) m.handle.remove();
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.root);
  }
}

/** describe().animLod: how many animating models are in each tier now, and the seconds between updates of each tier */
function lodCounts(reg) {
  const c = { near: 0, mid: 0, far: 0, hidden: 0 };
  for (const a of reg) if (a.lod) c[a._tier]++;
  return { ...c, intervals: INTERVAL };   // frozen: the one table, handed out as it is
}

export const handRolled = [{ kind: 'animation', docRef: 'recipes/08-animation.md §11', seen: 'an AnimationMixer of its own', use: 'engine.assets.animate(model, { states }): states, crossfades, sync with game time and pause', quiet: /\bassets\.animate\b/, code: /\bnew\s+(?:THREE\.)?AnimationMixer\s*\(|\bmixer\.update\s*\(/i }];
