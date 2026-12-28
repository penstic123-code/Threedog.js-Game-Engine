// Trigger zones: who enters, stays, leaves. The `trigger` part of world records: a record that carries it is an invisible region around its own position that
// notifies you when the player, another actor or any position enters, leaves or stays inside. The zone moves with its record (a trap on a cart, an aura around an NPC).
// Use for: auto-opening a door, showing a place name on entering a village, traps, starting dialogue at a story spot, stopping music when leaving an area...
//
// engine.world.define('trap', { parts: { trigger: { onEnter: (rec, { actor }) => hurt(actor) } } });   // functions live in the kind (they cannot be saved)
// const t = engine.world.add({ id: 'trap-1', kind: 'trap', position: [4, 0, -2], trigger: { shape: 'box', size: [3, 3, 2], once: true, onEnter: 'music.tense', cooldown: 60 } });
// t.set({ trigger: undefined });  t.remove();                       // the record is the zone: removing it removes the zone (occupied zones send exit first)
// engine.events.on('trigger:enter', ({ zone, tag, actor }) => ...);   // or listen to the events globally
//
// The record's `trigger` field (plain saved data):
//   shape      'sphere' | 'box' (can rotate) | 'cylinder' (vertical, default). For box and cylinder the record's y is the bottom of the zone, for a sphere its center
//   radius     sphere/cylinder radius (default 1.5); size [width, height, depth] (box, default [2,2,2]); height cylinder height (default 3)
//   offset     [x, y, z] from the record's position to the zone (a zone centered on a marker: the marker is the record, offset y is minus half the height)
//   rotation   box rotation around the Y axis in radians (default 0)
//   onEnter / onExit   what happens on enter / leave: an event name (string, emitted as { zone, tag, who, actor }) or effect data ({ setFlag }, { op }, an array...: the
//              same form content uses, run by content.run for whoever crossed the zone). A record that names none falls back to the content `triggers` section's
//              effect for its tag (this covers level-marker zones). The kind's function does the same in code
//   once       fire on the first enter only (default false; exit follows at once); `used` is true afterwards. The record is the save: a load brings it back,
//              a new game re-arms it
//   enabled    false pauses detection
//   tag        name carried in events, for shared handling (and the audio rule condition { zone: tag })
//   who        what can trigger: default is engine.players.local.id and every seat's actor (engine.control.position()); or an actor id / array of actor ids
//   cooldown   seconds after leaving during which enter will not fire again (stops edge jitter from re-triggering), default 0. Runs as the saved timer
//              `<record id>/trigger` (engine.time.left), so it survives save, load and time.skip
//   occupancy  'zone' (default: one enter when the first actor arrives, one exit when the last leaves) or 'each' (an enter and an exit per actor)
//   used       state: a once zone that fired
// The kind's part definition world.define(kind, { parts: { trigger } }) holds what functions can say: onEnter(rec, { actor, who }), onExit(rec, { actor, who }),
// onStay(rec, { actor, who, dt }) (who: the position that entered, null when the zone emptied by removal; actor: its world record id, null for a bare position),
// who(rec) -> array of actor ids / Vector3 / Object3D (your own list), volume (rec => { contains({x,y,z}) -> boolean }, or that object) for any shape.
// A zone with its own who or a volume is checked every step; the rest are found around the actors through the world's spatial index and cost nothing while far.
// Zones of another level (world.zone) are off. Level markers trigger_xxx become records `<level>/trigger_xxx` (kind 'trigger', tag xxx) when the level loads.
//
// Events: trigger:enter / trigger:exit with { zone, tag, who, actor }. Occupied zones send exit first when their record goes, and on any load or new game.
//
// Debug display: engine.dev.viewMode('triggers') draws all trigger zones as wireframes, engine.dev.viewMode('off') clears them. It is a debug view mode
//   (core/inspect/debugView.js) and not a triggers option, so it works like every other "show me the hidden thing": one call, owner-scoped, said in describe().render.
//   The debug lines take their color from triggers({ debugColor, debugOpacity }); neutral gray if absent.
//   The action triggersDebug toggles that view; it has no key of its own (presets.bindings.debug binds F4 with the debug panel's F3).
import { engineOwned } from '../../core/scene/things.js';
import { freeParts } from '../../core/base/freeParts.js';
import * as THREE from 'three/webgpu';
import { readParams, keysSchema } from '../../core/base/params.js';
import { StepTrack } from '../../core/base/stepTrack.js';
import { segHitsSphere, segHitsBox, segHitsCylinder } from '../../core/base/sweep.js';
import { codedError } from '../../core/base/errorHints.js';
import { placeY } from '../../core/scene/ground.js';
import { reportError } from '../../core/base/errors.js';
import { isPlainObject } from '../../core/base/util.js';

// A zone is found through the world's xz index (world.forEachNear around the actor, or around the segment it travelled) by its record's position, so the query
// reaches as far as the widest zone does; a zone wider than MAX_REACH is checked every step like one with its own `who`.
const MAX_REACH = 128;
const DEBUG_GRAY = 0x9a9a9a;
const ANY = Symbol('any');   // the one occupancy key of a 'zone' trigger (see _visitEach)
const bySeqDesc = (a, b) => b._seq - a._seq;   // the order zones have always run in: newest first

const PART_KEYS = ['shape', 'radius', 'size', 'height', 'offset', 'rotation', 'onEnter', 'onExit', 'once', 'enabled', 'tag', 'who', 'cooldown', 'occupancy', 'used'];

const STRINGS = {
  'zh-CN': { 'module.triggers': '触发区', 'triggers.debug': '显示触发区' },
  en: { 'module.triggers': 'triggers', 'triggers.debug': 'Show triggers' },
};

const offsetOf = o => Array.isArray(o) ? o : o ? [o.x ?? 0, o.y ?? 0, o.z ?? 0] : null;

/** The trigger part's check, run when a record carrying it is added or its field is set (world.definePart) */
function checkPart(e, rec, d) {
  const bad = what => { throw codedError('module-params', `trigger part of '${rec.id}': ${what}`, TypeError); };
  if (!isPlainObject(d)) bad(`{ shape?, radius?, size?, ... } expected, got ${JSON.stringify(d)}`);
  readParams(`trigger part of '${rec.id}'`, keysSchema(PART_KEYS), d);
  const def = e.world.partOf(rec.kind, 'trigger'), volume = typeof def?.volume === 'function' ? def.volume(rec) : def?.volume;
  if (volume && typeof volume.contains !== 'function') bad(`the kind's volume needs contains({ x, y, z }) -> boolean, got ${JSON.stringify(volume)}`);
  if (!volume && d.shape != null && !['sphere', 'box', 'cylinder'].includes(d.shape)) bad(`shape is 'sphere', 'box' or 'cylinder' (default), got ${JSON.stringify(d.shape)}`);
  if (d.size != null && !(Array.isArray(d.size) && d.size.length === 3 && d.size.every(Number.isFinite))) bad(`size is [width, height, depth] in meters, got ${JSON.stringify(d.size)}`);
  if (d.radius != null && !(d.radius >= 0 && Number.isFinite(d.radius))) bad(`radius must be a finite number >= 0, got ${d.radius}`);   // NaN never matched and sat in the index
  if (d.occupancy != null && d.occupancy !== 'zone' && d.occupancy !== 'each') bad(`occupancy is 'zone' (default: one enter when the first actor arrives, one exit when the last leaves) or 'each' (an enter and an exit per actor); got ${JSON.stringify(d.occupancy)}`);
  if (d.offset != null && !(offsetOf(d.offset).length === 3 && offsetOf(d.offset).every(Number.isFinite))) bad(`offset is [x, y, z] in meters, got ${JSON.stringify(d.offset)}`);
  if (d.cooldown != null && !(d.cooldown >= 0 && Number.isFinite(d.cooldown))) bad(`cooldown is seconds >= 0, got ${d.cooldown}`);
  for (const k of ['onEnter', 'onExit']) if (d[k] != null && typeof d[k] !== 'string' && !isPlainObject(d[k]) && !Array.isArray(d[k])) bad(`${k} in the record is an event name or effect data ({ setFlag: 'x' }, [...]); a function goes in the kind: world.define('${rec.kind}', { parts: { trigger: { ${k}: (rec, { actor }) => ... } } })`);
  if (d.who != null && !(typeof d.who === 'string' || (Array.isArray(d.who) && d.who.every(x => typeof x === 'string')))) bad(`who in the record is an actor id or a list of them; a function goes in the kind: world.define('${rec.kind}', { parts: { trigger: { who: rec => [...] } } })`);
}

export class Triggers {
  constructor(engine, { action = 'triggersDebug', debugColor = DEBUG_GRAY, debugOpacity = 0.8 } = {}, ctx, tagEffects = {}) {
    const track = ctx.track;
    this.engine = engine;
    this.action = action;
    /** @internal the debug wireframe's line color and opacity */ this._debugLine = { color: debugColor, opacity: debugOpacity, transparent: true, depthTest: false };
    this._one = [null];           // by default "who" is a single position: reuse this array to avoid per-frame allocation
    this._custom = [null];
    this._cps = []; this._cids = [];   // positions / ids of a custom who, resolved each visit
    this._ids = [null];            // id of each entry of the who list being checked (parallel to it; reused like _one)
    this._near = new Set();        // the zones around the actors found this step (a set: two actors near one zone find it once)
    this._global = new Set();      // zones checked every step (custom who, a volume, or too wide for the index)
    this._busy = new Set();        // zones that need a visit even when nobody is near: occupied
    this._reach = 0; this._reachDirty = false;   // the widest indexed zone: how far from an actor a record can sit and still be touched
    this._seq = 0;
    /** @internal the content `triggers` section's tag -> { onEnter, onExit } effect data: the fallback of a zone whose record names no effect (see _call) */ this.tagEffects = tagEffects;
    this._find = rec => { const z = this.engine.world.partState('trigger', rec.id); if (z && !z.global) this._near.add(z); };
    this._track = new StepTrack(engine, track);   // each actor's step segment: a fast one is judged on the line it travelled, not the point it ended at
    /** @internal the wireframe group while the debug view 'triggers' is on (null otherwise) */ this._view = null;
    engine.i18n.set(STRINGS);
    track(engine.input.define(action, { label: 'triggers.debug', optional: true, owner: 'triggers' }));   // a dev tool: silent while unbound
    /** @internal */ this._viewDef = engine.dev?.defineViewMode('triggers', { what: 'every trigger zone drawn as a wireframe over the real picture (triggers({ debugColor }))', apply: scene => this._drawView(scene) });
    const w = engine.world;
    // the zones are read from the records that carry the part: the world keeps who carries it and calls attach / detach (a load replaces every record, so every zone exits and is read again)
    track(w.definePart('trigger', { check: (rec, d) => checkPart(engine, rec, d), attach: (rec, old) => this._read(rec, old), detach: (id, z) => this._drop(z) }));
  }

  /** @internal every zone: the state the part's attach returned for each record that carries it */
  *_zones() { for (const it of this.engine.world.partItems('trigger').values()) yield it.state; }

  /** @internal the part's attach: a record starts to carry a trigger or its field changed: read the zone from it again (old = the zone made before, its occupancy stays) */
  _read(rec, old) {
    const d = rec.trigger, id = rec.id;
    const z = old ?? { id, _seq: this._seq++, _gone: false, _in: null, _now: null, inside: false, _mesh: null };
    const def = this.engine.world.partOf(rec.kind, 'trigger');
    z.rec = rec; z.d = d; z.def = def;
    const volume = typeof def?.volume === 'function' ? def.volume(rec) : def?.volume ?? null;
    z.volume = volume;
    z.shape = volume ? 'volume' : d.shape ?? 'cylinder';
    const size = d.size ?? [2, 2, 2], rotation = d.rotation ?? 0;
    z.radius = d.radius ?? 1.5; z.height = d.height ?? 3; z.rotation = rotation;
    z.hx = size[0] / 2; z.hz = size[2] / 2; z.sy = size[1];
    z.c = Math.cos(rotation); z.s = Math.sin(rotation);
    z.off = offsetOf(d.offset);
    z.occupancy = d.occupancy ?? 'zone';
    this._place(z);
    // how far from the record the zone reaches in xz, with the offset: the query around an actor must be this wide to find it
    const box = z.shape === 'box' || z.shape === 'volume';
    const ex = (box ? z.hx * Math.abs(z.c) + z.hz * Math.abs(z.s) : z.radius) + Math.abs(z.off?.[0] ?? 0), ez = (box ? z.hx * Math.abs(z.s) + z.hz * Math.abs(z.c) : z.radius) + Math.abs(z.off?.[2] ?? 0);
    z.reach = Math.hypot(ex, ez);
    z.global = !!(d.who || def?.who || volume) || z.reach > MAX_REACH;
    if (z.global) { this._global.add(z); this._near.delete(z); } else this._global.delete(z);
    this._reachDirty = true;
    return z;
  }
  /** @internal the zone's place from its record, now: the record is the authority for where a zone is (y: the bottom of a box or cylinder, the center of a sphere) */
  _place(z) {
    const p = z.rec.position, o = z.off;
    z.x = p.x + (o?.[0] ?? 0); z.y = p.y + (o?.[1] ?? 0); z.z = p.z + (o?.[2] ?? 0);
  }
  /** @internal the record is gone or lost the field: leave the books first (onExit may add or remove zones), then the zone sends exit if occupied */
  _drop(z) {
    if (!z || z._gone) return;
    z._gone = true;
    this._global.delete(z); this._busy.delete(z); this._near.delete(z); this._reachDirty = true;
    try { if (z.inside) this._exit(z, null, false); }
    finally { this._freeMesh(z); }   // an onExit that throws still frees the debug mesh
  }
  _contains(z, p) {
    if (z.volume) return !!z.volume.contains(p);
    const dx = p.x - z.x, dy = p.y - z.y, dz = p.z - z.z;
    if (z.shape === 'sphere') return dx * dx + dy * dy + dz * dz <= z.radius * z.radius;
    if (z.shape === 'box') {
      if (dy < 0 || dy > z.sy) return false;
      const lx = dx * z.c - dz * z.s, lz = dx * z.s + dz * z.c;    // same rotation convention as the collision module's rectangle
      return Math.abs(lx) <= z.hx && Math.abs(lz) <= z.hz;
    }
    return dy >= 0 && dy <= z.height && dx * dx + dz * dz <= z.radius * z.radius;
  }

  /**
   * Is p touching the zone: inside it, or (when it came from outside this step) did the segment prev -> p cross it. A mover starting inside and leaving
   * is not touching: that is an exit, and only a crossing from outside is an enter. A zone with a custom `volume` only has a point test
   */
  _touches(z, p, seg) {
    if (this._contains(z, p)) return true;
    if (!seg.has || z.volume) return false;
    const a = seg.prev, b = seg.last;
    if (this._contains(z, a)) return false;
    if (z.shape === 'sphere') return segHitsSphere(a.x, a.y, a.z, b.x, b.y, b.z, z.x, z.y, z.z, z.radius);
    if (z.shape === 'box') return segHitsBox(a.x, a.y, a.z, b.x, b.y, b.z, z.x, z.z, z.c, z.s, z.hx, z.hz, z.y, z.y + z.sy);
    return segHitsCylinder(a.x, a.y, a.z, b.x, b.y, b.z, z.x, z.z, z.radius, z.y, z.y + z.height);
  }

  _defaultWho() {
    const e = this.engine, actors = e.localActors();
    this._one.length = this._ids.length = actors.length;
    for (let i = 0; i < actors.length; i++) { this._ids[i] = actors[i]; this._one[i] = e.control.position(actors[i]); }
    return this._one;
  }

  /** The widest indexed zone, derived again after zones came or went (a mover's query must be that wide to find them) */
  _widest() {
    if (this._reachDirty) {
      let r = 0;
      for (const z of this._zones()) if (!z.global && z.reach > r) r = z.reach;
      this._reach = r; this._reachDirty = false;
    }
    return this._reach;
  }

  /** @internal Fixed step: enter / stay / exit for the zones that can change: those near the actor, always-checked ones, occupied ones */
  update(dt) {
    this._track.begin();
    const w = this.engine.world;
    if (!w.partItems('trigger').size) return;
    const def = this._defaultWho(), near = this._near, reach = this._widest();
    near.clear();
    for (let k = 0; k < def.length; k++) {
      const p = def[k]; if (!p) continue;
      const seg = this._track.segment(this._ids[k] ?? p, p);
      // every record a zone of this reach could be touching the actor from: around the step's whole segment, not only where it ended
      if (seg.has) { const a = seg.prev, b = seg.last; w.partNear('trigger', { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 }, Math.hypot(b.x - a.x, b.z - a.z) / 2 + reach, this._find); }
      else w.partNear('trigger', p, reach, this._find);
    }
    // one list, each zone once (a set: occupied and global zones may also be near); a callback removing an earlier zone must not make a later one run twice:
    // the list is a snapshot, removed zones are skipped
    const order = [...new Set([...this._busy, ...this._global, ...near])].sort(bySeqDesc);
    /** @internal how many zones the last step tested (the work the index saves; the grid spec counts it) */ this._tested = order.length;
    for (const z of order) {
      if (z._gone) continue;
      this._visit(z, dt, def);
      if (z._gone) continue;
      if (z.inside) this._busy.add(z); else this._busy.delete(z);
    }
  }
  _visit(z, dt, def) {
    const e = this.engine, d = z.d;
    this._place(z);   // the record may have moved since the last step
    if (d.enabled === false || d.used || !e.world.inZone(z.rec)) { if (z.inside) this._exit(z, null); return; }
    let ps = def, ids = this._ids, list = null;
    if (z.def?.who) list = z.def.who(z.rec) ?? [];
    else if (d.who) list = typeof d.who === 'string' ? (this._custom[0] = d.who, this._custom) : d.who;
    if (list) {
      // a custom who names positions, objects or actor ids: resolve each to (position, id), so callbacks always say who it was, not only where
      ps = this._cps; ids = this._cids; ps.length = 0; ids.length = 0;   // reused: no allocation per zone per step
      for (const x of list) {
        if (typeof x === 'string') { ps.push(e.control.position(x)); ids.push(x); }
        else if (x?.isObject3D) { ps.push(x.position); ids.push(x.userData?.id ?? null); }
        else { ps.push(x); ids.push(null); }
      }
    }
    this._visitEach(z, dt, ps, ids);
  }
  /**
   * @internal the one enter / stay / exit decision for both occupancies; z.inside is true while anyone is in. Cooldown runs from when the zone empties.
   * 'each': every actor in the zone is tracked under its own key. 'zone' (default): only the first actor found counts and it is always filed under the
   * one key ANY, so a different actor taking over is a stay, not an exit plus an enter (a door or music zone must not fire onEnter again)
   */
  _visitEach(z, dt, ps, ids) {
    const e = this.engine, inn = z._in ??= new Map(), now = z._now ??= new Map(), name = `${z.id}/trigger`;
    now.clear();
    try {
      const each = z.occupancy === 'each';
      if (ps) for (let k = 0; k < ps.length; k++) {
        const p = ps[k];
        if (!p || !this._touches(z, p, this._track.segment(ids[k] ?? p, p))) continue;
        const id = ids[k] ?? null, key = each ? id ?? p : ANY, rec = inn.get(key);
        if (rec) { rec.p = p; rec.id = id; now.set(key, rec); }
        else now.set(key, { p, id, from: id });
        if (!each) break;
      }
      for (const [key, o] of inn) if (!now.has(key)) {
        inn.delete(key);
        if (z.inside && !inn.size) { z.inside = false; this._cool(z); }
        this._left(z, null, o.from);   // from: who entered, even if another actor has since taken over a 'zone' occupancy
        if (z._gone) return;
      }
      for (const [key, o] of now) {
        if (inn.has(key)) { z.def?.onStay?.(z.rec, { actor: o.id, who: o.p, dt }); if (z._gone) return; continue; }
        if (!inn.size && e.time.left(name) > 0) return;   // cooling down: the zone stays quiet, the timer is the clock
        inn.set(key, o); z.inside = true;
        if (z.d.once) this._write(z, { used: true });   // spent before any callback (see _visit)
        this._call(z, 'onEnter', o.p, o.id);
        if (z._gone) return;   // as _visit: no enter event after the record was removed
        e.events.emit('trigger:enter', { zone: z.id, tag: z.d.tag, who: o.p, actor: o.id });
        if (z._gone) return;
        if (z.d.once) { this._exit(z, null); return; }
      }
    } finally { now.clear(); }
  }
  /** @internal the cooldown starts: a saved named timer on the calendar, so it survives save / load and a time skip covers it (time.left reads it) */
  _cool(z) {
    const cd = z.d.cooldown;
    if (cd > 0 && !z.d.used) this.engine.time.after(cd, 'trigger:ready', { name: `${z.id}/trigger`, data: { zone: z.id } });
  }
  /** @internal write state on the record (the save has it); the zone reads it back through world:change */
  _write(z, patch) { this.engine.world.set(z.id, { trigger: { ...z.d, ...patch } }); }
  /**
   * @internal one actor entered or left: the kind's function, then what the record says (an event name, or effect data run by content.run for whoever crossed
   * the zone; a zone emptied by removal has no actor: the local player). A record that names nothing falls back to the content section's effect for its tag
   */
  _call(z, name, who, actor) {
    z.def?.[name]?.(z.rec, { actor, who });
    const what = z.d[name] ?? (z.d.tag != null ? this.tagEffects[z.d.tag]?.[name] : undefined);
    if (what == null) return;
    if (typeof what === 'string') this.engine.events.emit(what, { zone: z.id, tag: z.d.tag, who, actor });
    else if (!this.engine.content) throw codedError('module-params', `trigger '${z.id}' ${name} is effect data, which content runs: engine.use(content())`, Error);
    else this.engine.content.run(what, { actor: actor ?? this.engine.players.localId });
  }
  /** @internal one actor left: the callback and the event */
  _left(z, who, actor) {
    this._call(z, 'onExit', who, actor);
    this.engine.events.emit('trigger:exit', { zone: z.id, tag: z.d.tag, who, actor });
  }
  /** @internal everyone leaves, each in its own try (the first throw is raised after the last exit has run); o.from: who was inside (remembered at enter), so an exit says who left even though the position that left is gone */
  _exit(z, who, cool = true) {
    const all = z._in ? [...z._in.values()] : [];
    z.inside = false;
    if (cool) this._cool(z);
    if (z._in) z._in.clear();
    this._busy.delete(z);
    let first, bad = false;
    for (const o of all) { try { this._left(z, who, o.from); } catch (err) { if (!bad) { bad = true; first = err; } } }
    if (bad) throw first;
  }
  /** @internal is some zone with this tag occupied (the audio rule condition { zone }) */
  _occupied(tag) { for (const z of this._zones()) if (z.d.tag === tag && z.inside) return true; return false; }

  // ---------- debug view 'triggers' ----------
  /**
   * @internal apply() of the debug view: build the wireframes from scratch and return the undo that removes and disposes all of them.
   * Added to the scene directly, not engine.add: a debug overlay is not a game thing (describe().scene and saves must not count it).
   */
  _drawView(scene) {
    const g = this._view = new THREE.Group();
    g.name = 'triggers-debug';
    this._mat = new THREE.LineBasicMaterial(this._debugLine);   // debug overlay only
    scene.add(engineOwned('triggers', g));
    this._syncView();
    return () => {
      for (const z of this._zones()) z._mesh = null;
      freeParts(g, x => x.isBufferGeometry);   // each debug mesh's geometry is this overlay's; the one line material goes below
      g.removeFromParent(); this._mat.dispose();
      if (this._view === g) this._view = null;
    };
  }
  /** @internal while the view is on, every frame: a zone that came, changed or moved shows at once */
  _syncView() {
    for (const z of this._zones()) {
      if (z._mesh && z._mesh.userData.d !== z.d) this._freeMesh(z);
      if (!z._mesh) this._addDebugMesh(z);
      if (z._mesh) { this._place(z); z._mesh.position.set(z.x, z.y, z.z); }
    }
  }
  _freeMesh(z) { if (z._mesh) { z._mesh.parent?.remove(z._mesh); z._mesh.geometry.dispose(); z._mesh = null; } }
  _addDebugMesh(z) {
    if (z.volume) return;   // a volume is code: nothing to draw
    let geo;
    if (z.shape === 'sphere') geo = new THREE.SphereGeometry(z.radius, 12, 8);
    else if (z.shape === 'box') geo = new THREE.BoxGeometry(z.hx * 2, z.sy, z.hz * 2).translate(0, z.sy / 2, 0);
    else geo = new THREE.CylinderGeometry(z.radius, z.radius, z.height, 16, 1, true).translate(0, z.height / 2, 0);
    const lines = new THREE.LineSegments(new THREE.WireframeGeometry(geo), this._mat);
    geo.dispose();
    lines.position.set(z.x, z.y, z.z); lines.rotation.y = z.rotation; lines.renderOrder = 999;
    lines.userData.d = z.d;
    this._view.add(lines);
    z._mesh = lines;
  }
}

const TRIGGER_PARAMS = {
  action: { type: 'string', default: 'triggersDebug', desc: "input action that toggles the debug view 'triggers' (engine.dev.viewMode)" },
  debugColor: { type: 'color', default: DEBUG_GRAY, desc: "line color of the debug view 'triggers'" },
  debugOpacity: { type: 'number', default: 0.8, desc: "line opacity of the debug view 'triggers'" },
};

/**
 * The triggers section of content data: fromLevel = the level's trigger_<tag> marker (the level makes that record), otherwise a record `trigger:<tag>` placed by
 * position. Its enter / exit effects are kept per tag in Triggers.tagEffects and run by the part's one path (Triggers._call) when the record names none itself
 */
function triggerContent(table) {
  return {
    desc: 'trigger zones (tag -> position / from level, enter/exit effects)',
    undo() {
      const was = { ...table };
      return () => { for (const tag of Object.keys(table)) delete table[tag]; Object.assign(table, was); };
    },
    commit(d, { engine: e, where, zone, origin }) {
      for (const [tag, t] of Object.entries(d)) {
        table[tag] = { onEnter: t.onEnter, onExit: t.onExit };
        if (t.fromLevel) continue;
        const { x, y, z } = where(t.position), z0 = zone(t.position), id = `trigger:${tag}`;
        const { position, fromLevel, onEnter, onExit, ...own } = t;
        e.world.add({ id, kind: 'trigger', position: [x, y ?? placeY(e, `triggers.${tag}`, x, z), z], ...(z0 != null && { zone: z0 }), trigger: { ...own, tag } }, { initial: true });
        origin(id, d, tag);
      }
    },
  };
}

/** Trigger zone module: the `trigger` part of world records. Provides engine.triggers (no methods: the zones are records) once installed. Needs world() */
export function triggers(opts = {}) {
  const o = readParams('triggers', TRIGGER_PARAMS, opts);
  let tr = null;
  const tagEffects = {};   // the content section's per-tag effects, shared with the Triggers instance made at install
  return {
    content: { triggers: triggerContent(tagEffects) },
    name: 'triggers', skipKind: 'none', type: 'rules', label: 'Triggers', params: TRIGGER_PARAMS, options: o, noSkip: 'zone enter/exit is re-evaluated on the next fixed step; a cooldown is a saved timer, so a skip covers it', requires: ['world', '@gameplay'], optional: ['content'], stage: 'gameplay', after: ['interactions'],
    install(e, ctx) {
      tr = new Triggers(e, o, ctx, tagEffects);
      // audio rule condition { zone: 'cave' | ['cave', 'mine'] }: some trigger zone with that tag is occupied
      if (e.audio) ctx.track(e.audio.condition('zone', v => [].concat(v).some(tag => tr._occupied(tag))));
      return tr;
    },
    fixed(dt) { tr.update(dt); },
    // the key toggles the same debug view an AI calls: no second display path to keep in step
    frame(dt, e) {
      if (e.dev && e.input.pressed(tr.action)) e.dev.viewMode(e.dev.viewMode().mode === 'triggers' ? 'off' : 'triggers');
      if (tr._view) tr._syncView();
    },
    // turns the view off when it is the triggers one and drops the mode; the part's removal sends exit for every occupied zone as a record's removal does
    dispose() { tr._viewDef?.remove(); },
    describe(e, ctx) {
      const zs = [...tr._zones()];
      for (const z of zs) if (z.d.enabled !== false && !z.d.used) ctx.near({ x: z.x, y: z.y, z: z.z }, { name: z.d.tag || z.id, kind: 'trigger', inside: z.inside });
      return { inside: zs.filter(z => z.inside).map(z => z.d.tag || z.id), used: zs.filter(z => z.d.used).map(z => z.d.tag || z.id) };
    },
  };
}

export const handRolled = 'none: a zone check by hand is the same maths as any distance or box test';
