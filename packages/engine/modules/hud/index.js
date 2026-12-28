import { adoptTransient, releaseTransient } from '../../core/engine/runtime.js';
// Objective markers and a simple HUD. World markers (an edge-of-screen arrow when the target is off-screen), counters, progress bars.
//   engine.hud.add({ kind: 'marker', id: 'river', target: 'river', label: 'River' });   // a place name, an object, { x, z }, { nearest: 'berry' } or a function
//   engine.world.add({ id: 'shop', kind: 'shop', position: [3, 0, 5], marker: { label: 'Shopkeeper' } });   // the `marker` world part: it follows its record, lives and dies with it, is saved with it
//   shop.set({ marker: { label: 'Shopkeeper (closed)' } });  shop.set({ marker: undefined });
//   const fish = engine.hud.add({ kind: 'counter', id: 'fish', icon: '🐟', label: 'Fish', value: 2, max: 5 });   fish.set({ value: 3 });   fish.remove();
//   engine.hud.add({ kind: 'button', id: 'wave', label: 'Start wave', run: startWave, anchor: 'bottom' });   // a click never reaches the game
//   engine.hud.add({ kind: 'counter', id: 'cast', label: 'Cast Cataclysm', ttl: 4, fade: 0.6 });   // ttl / fade (seconds): shown ttl s, fades out, then removed; a set() restarts it
//   engine.hud.add({ kind: 'bar', id: 'stamina', value: 0.6, label: 'Stamina', anchor: 'bottom' });   // kinds: counter | bar | button | hint | marker
// One id is one element: add with an id that is on screen throws (hud-duplicate); change it with the handle's set(), take it off with remove().
// Lifetime: an element added once the game is running (not during boot) belongs to the playthrough: newGame / load / quit take it off, so the game adds it again on 'session:start'
//   (like control.take); one added at boot stays. The handle's set() / remove() after that are no-ops.
// Marker sources: hud.add (yours, with a handle), the `marker` part of a record, and the quest step markers, an internal source: hud makes and removes them itself, the game gets no handle for them.
// Quests: a marker shows automatically when the current step has a target, and is removed on completion (turn off with hud({ questMarkers: false })).
//   Quest markers follow the quests' state: they are dropped when a playthrough ends and rebuilt when the next starts (engine.session) or a save loads.
//   A target that is not a record (a place name, { nearest: itemId }, a function, an object) is hud.add({ kind: 'marker', id, target }); quest step markers are made here without the playthrough scope (quests own their lifetime).
// Drawing is done by UI parts (see parts.js): engine.ui.set('hud.marker' | 'hud.counter' | 'hud.bar' | 'hud.button' | 'hud.hint', yourFactory | false) replaces or hides each kind;
//   this file keeps the logic (targets, projection, arrows, quest sync, describe) so a replaced part only draws the data it gets.
import * as THREE from 'three/webgpu';
import { worldToScreen } from '../../ui/UI.js';

import { readParams, keysSchema } from '../../core/base/params.js';
import { vec3 } from '../../core/base/math.js';
import { surfaceOr } from '../../core/scene/ground.js';
import { defineHudParts } from './parts.js';
import { codedError } from '../../core/base/errorHints.js';
import { isPlainObject } from '../../core/base/util.js';
import { hintKey } from '../../core/input/inputPad.js';
/** @import { ModuleDef } from '../../types/core' */
/** @import { Hud, HudOptions } from '../../types/gameplay' */

const STRINGS = {
  'zh-CN': { 'module.hud': '目标指示', 'hud.distance': '{m} 米' },
  en: { 'module.hud': 'objective markers', 'hud.distance': '{m} m' },
};
const MARKER_KEYS = ['label', 'icon', 'offscreen', 'distance', 'height'], ITEM_KEYS = ['label', 'icon', 'value', 'max', 'anchor', 'ttl', 'fade'], BAR_KEYS = ['label', 'value', 'max', 'anchor'], BUTTON_KEYS = ['label', 'icon', 'run', 'anchor', 'action'], HINT_KEYS = ['label', 'action', 'anchor', 'ttl', 'fade'];
const KIND_KEYS = { counter: ITEM_KEYS, bar: BAR_KEYS, button: BUTTON_KEYS, hint: HINT_KEYS, marker: ['target', ...MARKER_KEYS] };
const FADE = 0.5;   // seconds a ttl counter / hint takes to fade out when fade is not given
const _size = new THREE.Vector2();
const EDGE = 28;   // how far the arrow sits from the screen edge (px)

const HUD_PARAMS = keysSchema(['questMarkers']);
/** Where a counter / bar column sits on screen (anchor option); default top-left */
const ANCHORS = ['top-left', 'top', 'top-right', 'left', 'right', 'bottom-left', 'bottom', 'bottom-right'];

/**
 * Objective markers (the `marker` world part), counters, progress bars, buttons, key hints -> engine.hud
 * @param {HudOptions} [opts]
 * @returns {ModuleDef<Hud>}
 */
export function hud(opts = {}) {
  readParams('hud', HUD_PARAMS, opts);
  let e = null, parts = null;
  const items = new Map();       // counters, bars, buttons, hints: id -> { kind, o, part, handle }
  const markers = [];            // every marker on screen: quest, content and record markers
  const quest = new Map();       // quest id -> auto marker
  const v = new THREE.Vector3();

  // { nearest: itemId } -> the nearest not-yet-picked pickup (world data, so it is found even when far away with no model)
  const nearest = id => e.pickups?.nearest(id, e.control?.position())?.position ?? null;
  // Target -> world position (written into v); null if not found
  const resolve = (target, height) => {
    if (typeof target === 'function') target = target();
    if (target?.nearest != null) target = nearest(target.nearest);
    if (target == null) return null;
    if (typeof target === 'string') {
      const p = e.content?.placeOf(target) ?? e.level?.marker(target)?.position;
      if (!p) return null;
      return v.set(p.x, surfaceOr(e, p.x, p.z, p.y, p.y ?? 0) + height, p.z);   // a level marker's own height picks its storey
    }
    const obj = target.root?.isObject3D ? target.root : target;
    if (obj.isObject3D) { obj.getWorldPosition(v); v.y += height; return v; }
    vec3(target, v);
    if (target.y === undefined) v.y = surfaceOr(e, v.x, v.z);
    v.y += height;
    return v;
  };

  const hideMarker = m => { m.screen = null; if (m.visible) { m.visible = false; m.part?.hide(); } };
  const updateMarker = m => {
    const p = resolve(m.target, m.o.height ?? 2.2);
    if (!p) { hideMarker(m); return; }
    const from = e.control?.position() ?? e.view.focus;   // distance from whoever the user controls (the local player)
    m.dist = Math.round(p.distanceTo(from));
    const s = worldToScreen(e, p), { x: W, y: H } = e.renderer.getSize(_size);   // the canvas box, not the window
    m.onScreen = s.onScreen;
    if (!s.onScreen && m.o.offscreen === 'hide') { hideMarker(m); return; }
    m.visible = true;
    let x = s.x, y = s.y, angle = 0;
    m.arrow = !s.onScreen;
    m.screen = null;
    if (m.arrow) {
      // Point from the screen center to the target (the projection is mirrored when behind, so flip it), clamped to the screen edge
      let dx = x - W / 2, dy = y - H / 2;
      if (s.behind) { dx = -dx; dy = -dy; }
      if (!dx && !dy) dy = 1;
      const k = Math.min((W / 2 - EDGE) / Math.abs(dx || 1e-6), (H / 2 - EDGE) / Math.abs(dy || 1e-6));
      x = W / 2 + dx * k; y = H / 2 + dy * k; angle = Math.atan2(dy, dx);
    }
    m.screen = [Math.round(x), Math.round(y)];
    if (!m.part) return;
    const o = m.o, label = typeof o.label === 'function' ? o.label() : o.label ?? '';
    let distance = '';
    if (o.distance !== false && m.dist != null) {
      if (m._distFor !== m.dist) { m._distFor = m.dist; m._distText = e.i18n.t('hud.distance', { m: m.dist }); }
      distance = m._distText;
    }
    m.part.update({ x, y, onScreen: s.onScreen, arrow: m.arrow, angle, label, icon: o.icon ?? '', distance });
  };

  /** The options of one element checked and completed (the shown key text); the same rules for add and for set. prev = the options it has now (set), so a hint keeps the action it was made with */
  const checked = (kind, id, o, prev) => {
    if (o.anchor !== undefined && !ANCHORS.includes(o.anchor)) throw codedError('hud-option', `hud.add({ kind: '${kind}', id: '${id}' }): anchor '${o.anchor}' is not one of ${ANCHORS.join(' | ')}`, TypeError);
    if (kind === 'counter' && o.value != null && typeof o.value !== 'number' && typeof o.value !== 'string') throw codedError('hud-option', `hud.add({ kind: 'counter', id: '${id}' }): value is a number (a count) or text (a time, a quest step); got ${typeof o.value}`, TypeError);
    if (kind === 'button' && typeof o.run !== 'function' && typeof prev?.run !== 'function') throw codedError('hud-option', `hud.add({ kind: 'button', id: '${id}' }): run is the function a click calls`, TypeError);
    if (kind === 'hint' && o.action == null && prev?.action == null) throw codedError('hud-option', `hud.add({ kind: 'hint', id: '${id}' }): action is the input action whose key is shown`, TypeError);
    if (o.action !== undefined) {   // the shown key is input.label(action): it follows rebinding and keyboard / pad switching (see frame())
      if (!e.input.actions.has(o.action)) throw codedError('hud-option', `hud.add({ kind: '${kind}', id: '${id}' }): action '${o.action}' is not an input action (engine.input.define declares it)`, TypeError);
      o = { ...o, key: hintKey(e.input, o.action) };
    }
    for (const k of ['ttl', 'fade']) if (o[k] !== undefined && !(o[k] >= 0)) throw codedError('hud-option', `hud.add({ kind: '${kind}', id: '${id}' }): ${k} is seconds (a number >= 0), got ${JSON.stringify(o[k])}`, TypeError);
    return o;
  };
  /** Write options into an element and redraw it; a call that changes nothing leaves the part alone (cheap even when called every frame) */
  const change = (it, id, o) => {
    if (Object.keys(o).every(k => it.o[k] === o[k])) return;
    Object.assign(it.o, o);
    it.opacity = 1; it.fade = null; it.ttl?.remove(); it.ttl = null;   // a changed set shows the text again and restarts its ttl
    // ttl is a timer on the 'real' view, so it counts fixed steps like any cooldown; the fade after it is a picture animation and stays in frame()
    if (it.o.ttl != null) it.ttl = e.time.schedule('real', it.o.ttl, () => { it.ttl = null; if ((it.o.fade ?? FADE) > 0) it.fade = 0; else api._remove(id); });
    it.part?.update({ id, ...it.o, opacity: it.opacity });
  };

  // The current quest step's target -> marker; a parallel step marks each part not yet done (key 'quest#part')
  const syncQuests = () => {
    if (opts.questMarkers === false || !e.quests) return;
    const want = new Map();
    for (const q of e.quests.list()) {
      const s = q.steps.find(x => x.current);
      if (s?.parts) s.parts.forEach((p, k) => { if (!p.done && p.target != null) want.set(`${q.id}#${k}`, { target: p.target, label: p.text }); });
      else if (s?.target != null) want.set(q.id, { target: s.target, label: q.title });
    }
    for (const [id, m] of quest) if (want.get(id)?.target !== m.target) { m.remove(); quest.delete(id); }
    for (const [id, w] of want) {
      const cur = quest.get(id);
      if (!cur) quest.set(id, makeMarker(w.target, { label: w.label }));
      else cur.set({ label: w.label });
    }
  };

  /** A marker drawn on screen: the common core of record, quest and content markers. target as resolve() reads it */
  const makeMarker = (target, o = {}) => {
    readParams('hud marker', keysSchema(MARKER_KEYS), o);
    const part = e.ui.create('hud.marker');
    const m = {
      target, o: { offscreen: 'arrow', distance: true, ...o }, part, el: part?.el ?? null, dist: null, onScreen: false, arrow: false, visible: false,
      set(p) { readParams('hud marker set', keysSchema(MARKER_KEYS), p); Object.assign(m.o, p); },
      setTarget(t) { m.target = t; },
      remove() { const i = markers.indexOf(m); if (i < 0) return; markers.splice(i, 1); part?.dispose(); },
    };
    markers.push(m);
    return m;
  };

  /** The `marker` part's check, run when a record carrying it is added or its field is set (world.definePart): wrong values stop here, not at the first frame */
  const checkPart = (rec, d) => {
    if (!isPlainObject(d)) throw codedError('module-params', `marker part of '${rec.id}': { label?, icon?, offscreen?, distance?, height? } expected, got ${JSON.stringify(d)}`, TypeError);
    readParams(`marker part of '${rec.id}'`, keysSchema(MARKER_KEYS), d);
    if (d.offscreen != null && d.offscreen !== 'arrow' && d.offscreen !== 'hide') throw codedError('module-params', `marker part of '${rec.id}': offscreen is 'arrow' (default) or 'hide', got ${JSON.stringify(d.offscreen)}`, TypeError);
    if (d.label != null && typeof d.label !== 'string') throw codedError('module-params', `marker part of '${rec.id}': label is text (the field is saved with the record), got ${typeof d.label}`, TypeError);
  };
  /** A record starts to carry a marker, or its field changed: make the marker that follows it, or update it (old = the marker made before) */
  const attachMarker = (rec, old) => {
    const d = rec.marker, o = { offscreen: 'arrow', distance: true, ...d };
    if (old) { old.o = o; return old; }
    const id = rec.id;
    // the record is the authority for where it is (its position, not a model); a record of another zone has no marker, like it has no model
    const m = makeMarker(() => { const r = e.world.records.get(id); return r && e.world.inZone(r) ? r.position : null; }, d);
    m.o = o;
    return m;
  };

  const api = {
    /**
     * Put one element on the HUD: { kind, id, ...options }; returns { id, kind, set(patch), remove() }. kind 'counter': { label, icon, value, max, anchor, ttl, fade }; ttl: seconds it stays, then it fades out over
     * `fade` (default 0.5) and is removed (a set() shows it again); value: a number (with max: '2 / 5') or text (a clock, a quest step); no value = the label alone; anchor: 'top-left' (default) | 'top' |
     * 'top-right' | 'left' | 'right' | 'bottom-left' | 'bottom' | 'bottom-right', the screen corner / edge its column sits at.
     * kind 'bar': { value, max = 1, label, anchor }. kind 'button': { label, icon, run, anchor, action }; label is plain text or an i18n key; run() is called on a click or tap. The press never reaches the game
     * (no shot, no look-drag, no pointer lock) and focus goes back to it; in a pointer-locked view the cursor is hidden, so the player frees the mouse first (Esc).
     * kind 'hint': { action, label, anchor, ttl, fade }: "E · Talk", the key is engine.input.label(action), so it follows rebinding and keyboard / pad switching.
     * kind 'marker': { target, label, icon, offscreen, distance, height } for a target that is no record (a place name, { nearest: itemId }, a function, an object); set({ target }) retargets it. A record's marker is its `marker` part.
     * An id on screen throws (hud-duplicate): one id, one owner. Added after boot, it ends with the playthrough (see the header).
     * @example engine.input.define('jump', { label: 'Jump', keys: ['Space'] }); engine.hud.add({ kind: 'hint', id: 'jump', action: 'jump', label: 'hint.jump', anchor: 'bottom-left' });
     */
    add(spec) {
      if (!isPlainObject(spec)) throw codedError('hud-option', `hud.add({ kind, id, ... }): an object expected, got ${JSON.stringify(spec)}`, TypeError);
      const { kind, id, ...o } = spec;
      if (!KIND_KEYS[kind]) throw codedError('hud-option', `hud.add({ kind }): kind is ${Object.keys(KIND_KEYS).map(k => `'${k}'`).join(' | ')}, got ${JSON.stringify(kind)}`, TypeError);
      if (typeof id !== 'string' || !id) throw codedError('hud-option', `hud.add({ kind: '${kind}', id }): id is the element's name (a non-empty string), got ${JSON.stringify(id)}`, TypeError);
      readParams(`hud.add({ kind: '${kind}' })`, keysSchema(KIND_KEYS[kind]), o);
      if (items.has(id)) throw codedError('hud-duplicate', `hud.add({ kind: '${kind}', id: '${id}' }): '${id}' is already on the HUD (a ${items.get(id).kind}). Change it with its handle's set(), or remove() it first`, Error);
      if (kind === 'marker' && o.target == null) throw codedError('hud-option', `hud.add({ kind: 'marker', id: '${id}' }): target is what it points at (an object, { x, z }, a place name, { nearest: itemId } or a function); a world record's marker is its \`marker\` part`, TypeError);
      const opts = kind === 'marker' ? o : checked(kind, id, o, null);
      const it = { kind, o: {}, part: kind === 'marker' ? null : e.ui.create('hud.' + kind) };
      items.set(id, it);
      const handle = {
        id, kind,
        set(patch) {
          if (items.get(id) !== it) return;   // taken off already (ttl, the playthrough ended): nothing to change
          readParams(`hud element '${id}' set()`, keysSchema(KIND_KEYS[kind]), patch);
          if (!it.marker) { change(it, id, checked(kind, id, patch, it.o)); return; }
          const { target, ...rest } = patch;
          if (target != null) it.marker.setTarget(target);
          it.marker.set(rest);
        },
        remove() { if (items.get(id) === it) api._remove(id); },
      };
      it.handle = handle;
      if (kind === 'marker') { const { target, ...rest } = opts; it.marker = makeMarker(target, rest); } else change(it, id, opts);
      adoptTransient(e, handle);   // made after boot: ends with the playthrough
      return handle;
    },
    /** @internal Take an element off the screen: the handle's remove(), the ttl, dispose */
    _remove(id) { const it = items.get(id); if (!it) return; it.ttl?.remove(); it.part?.dispose(); it.marker?.remove(); items.delete(id); releaseTransient(e, it.handle); },
  };

  return {
    name: 'hud', skipKind: 'none', type: 'ui', params: HUD_PARAMS, options: opts, label: 'Objective markers', optional: ['pickups', 'content', 'level', 'quests', 'world'], stage: 'effects', after: ['particles', 'settings'],
    install(engine, ctx) {
      e = engine;
      e.i18n.set(STRINGS);
      parts = defineHudParts(e, ctx);
      // a record's marker is made when it starts to carry the part and goes with it (removal, field gone, load): world.definePart keeps who carries it
      if (e.world) ctx.track(e.world.definePart('marker', { check: checkPart, attach: attachMarker, detach: (id, m) => m.remove() }));
      for (const ev of ['quest:start', 'quest:step', 'quest:part', 'quest:done', 'quest:fail', 'state:replaced', 'op:rolledBack', 'session:failed']) ctx.track(e.events.on(ev, syncQuests));
      ctx.track(e.events.on('i18n:change', () => { for (const [id, it] of items) it.part?.update({ id, ...it.o, opacity: it.opacity ?? 1 }); for (const m of markers) m._distFor = null; syncQuests(); }));
      return api;
    },
    // quest markers are derived from the quests save part: they belong to the old quests, and session:start / save:loaded rebuild them; session:failed too, the quests stayed
    sessionEnd() { for (const m of quest.values()) m.remove(); quest.clear(); },
    frame(dt) {
      parts?.beginFrame();
      for (const m of markers) updateMarker(m);
      parts?.endFrame();
      // after the ttl timer fired: fade out for `fade` seconds (default 0.5), then removed like the handle's remove()
      for (const [id, it] of items) {
        if (it.fade == null) continue;
        const fade = it.o.fade ?? FADE;
        if ((it.fade += dt) >= fade) api._remove(id); else { it.opacity = 1 - it.fade / fade; it.part?.update({ id, ...it.o, opacity: it.opacity }); }
      }
      // input has no event for a device switch or bind(), so a hint compares its key text each frame and redraws only on a change. Not through change():
      // an action removed since (its module left, a failed content load put the actions back) must read as no key here, not throw every frame
      for (const [id, it] of items) if (it.o.action) { const key = hintKey(e.input, it.o.action); if (key !== it.o.key) { it.o.key = key; it.part?.update({ id, ...it.o, opacity: it.opacity ?? 1 }); } }
    },
    // unloaded: nothing updates these any more, so they leave the screen too
    dispose() {
      for (const m of [...markers]) m.remove();
      for (const id of [...items.keys()]) api._remove(id);
      quest.clear(); parts?.dispose(); parts = null;
    },
    describe() {
      return {
        // screen: where the part was told to draw, CSS px in the canvas box (the edge arrow's spot when off screen): proves a marker's place without a picture
        markers: markers.map(m => ({ label: typeof m.o.label === 'function' ? m.o.label() : m.o.label ?? null, distance: m.dist, onScreen: m.onScreen, visible: m.visible, screen: m.screen ?? null })),
        counters: Object.fromEntries([...items].filter(([, it]) => it.kind !== 'marker').map(([id, it]) => [id, it.o.value ?? null])),
      };
    },
  };
}

export const handRolled = [{ kind: 'hud', seen: 'projecting a world point to place a DOM marker / bar by hand', use: "a `marker` part on a world record (engine.world.add({ ..., marker: { label } })), or engine.hud.add({ kind: 'counter' | 'bar', id, ... })", code: /\.project\(\s*(?:e\.|engine\.)?camera\b/, gameplayOnly: true, quiet: /\bhud\.add\b|\bmarker\s*:/, docRef: 'recipes/10-items-quests.md#11-write-data-recommended' }];
