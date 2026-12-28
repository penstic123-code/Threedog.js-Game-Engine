// Pickups: ground items any actor takes.
// A pickup is a world record that carries the part field `pickup` (plain data, saved with the record): { give: 'berry', count: 2, respawn: 120, auto?, radius?, bob? }.
// Installed as engine.pickups; needs world() (the records live in engine.world), interactions() for the key prompt (every non-auto pickup implies the interact part), inventory() only for pickups that give an item.
//
// engine.use(world(), interactions({ ...presets.interactions.nearest }), inventory(), pickups());
// engine.world.add({ kind: 'pickup', position: [3, 0, 5], pickup: { give: 'berry', count: 2, respawn: 120 } });        // into the picker's bag (inventory.of(actor))
// engine.world.define('medkit', { present: rec => mesh(), parts: { pickup: { give: (e, { actor }) => heal(actor, 25) } } });   // instant effect: a function lives in the kind
// engine.world.add({ kind: 'medkit', position: [8, 0, 2], name: 'Medkit', pickup: { auto: true } });
// A kind of your own taken with the key needs nothing more: a pickup that is not auto gets the take prompt whatever its kind (define an interact part on the kind to replace it).
//
// Why its own module (not part of inventory): a coin, a health pack or a power-up is "something on the ground that does a thing to who touches it"; only
// some games turn that into a bag entry. And who touches it is any actor: the local user, a net peer on the host, an NPC; the item goes into that actor's
// container, never a fixed 'player' bag. Taking is the op pickup.take (net: 'peer'), so a client's press is sent to the host and the host decides.
// Respawn is a saved named timer `<id>/respawn` (time.after) plus `pickup.gone` on the record, so it runs with nobody near, follows time.skip and survives a load.
//
// Picture: kind 'pickup' draws a model name from an asset pack: the record's model, the item's define(id, { model }), else a model named 'pickup:<item>', else 'pickup',
// else a gray box; pickups({ color, size, lift }) for the plain values; engine.pickups.material is the three.js material the box and geometry-only models draw with.
// A kind of the game's own (world.define) draws itself.
import * as THREE from 'three/webgpu';
import { neutralMaterial } from '../../render/neutral.js';
import { cloneMaterial, isEngineMade, markEngineMade } from '../../render/patches.js';
import { warnOnce, needMaterial, fmt } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { placeY } from '../../core/scene/ground.js';
import { failure } from '../../core/ops/opsFail.js';
import { protoOf, holdProtos, copyLeft, protoLease, clonePlacement, placementDrawable } from '../../core/assets/namedModel.js';
import { freeParts, keepPart } from '../../core/base/freeParts.js';
import { shadowDefaults } from '../../core/assets/assetEntry.js';
import { codedError } from '../../core/base/errorHints.js';
import { StepTrack } from '../../core/base/stepTrack.js';
import { segHitsSphere } from '../../core/base/sweep.js';

const STRINGS = { 'zh-CN': { 'module.pickups': '拾取物', 'pickups.take': '捡起 {name}' }, en: { 'module.pickups': 'pickups', 'pickups.take': 'Pick up {name}' } };
const PART_KEYS = ['give', 'count', 'data', 'respawn', 'bob', 'radius', 'auto', 'left', 'gone'];
const NO_ACTORS = [];
const NO_SEG = { has: false };
const DEFAULT_COLOR = 0xcccccc;
// A net host measures peers at the position they last sent (a few steps old): pickup.take allows this much beyond the radius so a fair press is not refused
const NET_SLACK = 1;

export class Pickups {
  /** @internal ctx: the module's ctx */
  constructor(engine, { radius, showDistance, takers, color, size, lift }, { track }) {
    this.engine = engine;
    /** Edge of the placeholder box (meters), read when one is built */ this.size = size;
    /** Height above the ground new pickups float at (meters) */ this.lift = lift;
    /** @internal */ this._material = neutralMaterial('pickup', { color });
    /** @internal */ this._matHold = keepPart(this._material);
    /** @internal copies of the material for a pickup's own color or a vertex-colored geometry: 'color' or 'color:vc' -> material */ this._copies = new Map();
    /** @internal */ this._copyHolds = [];
    /** Reach of pickups that set no radius (meters); auto pickups are taken within it */ this.radius = radius;
    /** @internal pickups float, spin and have a model only within this distance of the stream sources */ this.showDistance = showDistance;
    /**
     * Who can walk into auto pickups: () => actor ids. Default: every local player's id, plus every net peer on a host; none on a net client (the host takes them for it,
     * from the positions it is sent). A game with NPCs that collect coins returns their ids too.
     * @type {(e: any) => string[]}
     */
    this.takers = takers ?? (e => e.net?.role === 'client' ? NO_ACTORS : [...e.localActors(), ...(e.net?.peers.map(p => p.actor) ?? NO_ACTORS)]);
    // the reach query around each taker uses the largest auto radius in the world, read from the records: auto pickups loaded from a save in a fresh page must be reached too
    /** @internal largest radius of the auto pickups in the world (0 = none), derived from the part's records again when one came, changed or went */ this._autoR = 0;
    /** @internal */ this._autoDirty = true;
    /** @internal each taker's step segment: auto pickups are taken along the line it travelled, so a fast taker cannot jump over one */ this._track = new StepTrack(engine, track);
    /** @internal the segment of the auto take under way (null otherwise) */ this._seg = null;
    this._mid = { x: 0, y: 0, z: 0 };   // centre of the query around a taker's step (reused)
    // respawn due (the saved timer `<id>/respawn`): back on the ground at its full count
    track(engine.events.on('pickup:respawn', ({ pickup }) => { const rec = engine.world.get(pickup); if (rec?.pickup?.gone) engine.world.set(pickup, { pickup: without(rec.pickup, 'gone', 'left') }); }));
    engine.i18n.set(STRINGS);
    present(this, track);
  }

  /**
   * The three.js material of every placeholder box and geometry-only model. Set it to swap the look of all of them at once; it is used as given, with no patches added.
   * A pickup with a color of its own (spawn({ color }), inventory.define(id, { color })) or a vertex-colored geometry draws with a copy of it carrying that color.
   * A file model and a generator's own Object3D keep their materials.
   * @example engine.pickups.material = new THREE.MeshStandardMaterial({ color: 0xffd24a, metalness: 0.8, roughness: 0.3 });
   * @type {THREE.Material}
   */
  get material() { return this._material; }
  set material(m) {
    needMaterial('pickup-misuse', 'engine.pickups.material', m, '. Example: engine.pickups.material = new THREE.MeshStandardMaterial({ color: 0xffd24a })');
    const old = this._material;
    if (m === old) return;
    this._material = m;
    this._matHold.remove();
    for (const h of this._copyHolds) h.remove();
    this._copyHolds.length = 0;
    for (const c of this._copies.values()) c.dispose();
    this._copies.clear();
    if (isEngineMade(old)) old.dispose();   // a material the game gave stays the game's
    this._matHold = keepPart(m);
    const w = this.engine.world;
    // only what is built now: a pickup out of reach has no model, and one built later asks for the current material
    for (const r of w.query({ kind: 'pickup' })) w.view(r.id)?.traverse(o => {
      const paint = assignedPaint(o);
      if (paint) drawnBy(this, o, paint.color);
    });
  }

  /** @internal Pickup record still on the ground nearest to from (default engine.control.position()), of one item id or any (item omitted); null if none. hud's { nearest } target and quest markers read it */
  nearest(item, from) {
    const w = this.engine.world, f = from ?? this.engine.control.position();
    if (!f) return null;
    let best = null, bd = Infinity;
    for (const { rec: r } of w.partItems('pickup').values()) {
      if (!w.inZone(r) || r.pickup.gone || (item != null && itemOf(r) !== item)) continue;
      const dx = r.position.x - f.x, dy = r.position.y - (f.y ?? 0), dz = r.position.z - f.z, d = dx * dx + dy * dy + dz * dz;
      if (d < bd) { bd = d; best = r; }
    }
    return best;
  }

  /** @internal The shown name of a record: its own name, else the item's name */
  _name(rec) { const item = itemOf(rec); return rec.name ?? (item ? this.engine.inventory?.item(item).name ?? item : 'pickup'); }

  /**
   * @internal pickup.take's run: give to actor, then off the ground. Returns { ok: true, value } or the failure that keeps it on the ground.
   * The item goes into the actor's own container (inventory.of(actor)): the local user's bag, a net peer's bag on the host, an NPC's.
   */
  _take(rec, actor) {
    const e = this.engine, W = e.world, d = rec.pickup, item = itemOf(rec), had = d.left ?? d.count ?? 1;   // W.set changes rec in place, so the count taken is read before it
    if (!validCount(d)) return failure('invalidCount');   // old saves can bypass the part check
    let value, left = 0;
    if (item) {
      if (!e.inventory) return failure('noInventory');
      const put = e.inventory.of(actor).change(item, had, d.data && { data: d.data });
      if (!put.ok) return put;
      value = put.key; left = had - (put.added ?? had);   // a bag with room for part of it: the rest stays on the ground
    } else {
      value = W.partOf(rec.kind, 'pickup').give(e, { actor, pickup: rec });   // a pickup of a kind without a give function never got in (the part's check)
      if (value && value.ok === false) return value;
    }
    // what is left stays; else gone for good (record deleted) or gone until the saved timer brings it back at its full count (count is the definition, left the rest)
    if (left > 0) W.set(rec.id, { pickup: { ...d, left } });
    else if (d.respawn > 0) { W.set(rec.id, { pickup: { ...without(d, 'left'), gone: true } }); e.time.after(d.respawn, 'pickup:respawn', { name: `${rec.id}/respawn`, data: { pickup: rec.id } }); }
    else W.remove(rec.id);
    e.events.emit('pickup:take', { pickup: rec.id, item: item ?? null, count: had - left, actor, x: rec.position.x, z: rec.position.z });
    return { ok: true, value };
  }

  /** @internal Fixed step: every taker walks into the auto pickups in its reach (any actor, not only the local player) */
  _auto() {
    const e = this.engine, w = e.world;
    if (this._autoDirty) {
      this._autoDirty = false; this._autoR = 0;
      for (const { rec: r } of w.partItems('pickup').values()) if (r.pickup.auto) this._autoR = Math.max(this._autoR, r.pickup.radius ?? this.radius);
    }
    this._track.begin();
    if (!this._autoR) return;
    for (const actor of this.takers(e)) {
      const p = e.liveActorPosition(actor);   // no player body: the camera focus is not someone walking
      if (!p) continue;
      const seg = this._track.segment(actor, p), a = seg.prev, b = seg.last, m = this._mid;
      // the query circle covers the whole step: centred on the middle of the segment, widened by half of it
      let c = p, reach = this._autoR;
      if (seg.has) { m.x = (a.x + b.x) / 2; m.y = (a.y + b.y) / 2; m.z = (a.z + b.z) / 2; c = m; reach += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) / 2; }
      const near = [];   // nearest first, as a take order the player can predict
      w.partNear('pickup', c, reach, (r, d2) => { if (r.pickup.auto && !r.pickup.gone && w.inZone(r)) near.push([d2, r]); });
      near.sort((a, b) => a[0] - b[0]);
      // can first: one that does not fit stays in reach every step, and only a real take belongs in the op history
      this._seg = seg;   // pickup.take's reach check reads it: the same op judges the swept reach (a press never has one)
      try { for (const [, rec] of near) if (swept(rec, p, seg, rec.pickup.radius ?? this.radius) && e.ops.can('pickup.take', { id: rec.id }, { actor }).ok) e.ops.run('pickup.take', { id: rec.id }, { actor }); }
      finally { this._seg = null; }
    }
  }
}

/** The item id a pickup gives (a string `give`), or undefined when a function of its kind gives @internal */
const itemOf = rec => typeof rec.pickup.give === 'string' ? rec.pickup.give : undefined;
/** The part data without the named fields (JSON-safe: a field set to undefined would be written as is) @internal */
const without = (d, ...keys) => Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k)));

/** Is the auto pickup within r of where the taker stands, or of the line it travelled this step */
const swept = (rec, p, seg, r) => inReach(rec, p, r) || (seg.has && segHitsSphere(seg.prev.x, seg.prev.y, seg.prev.z, seg.last.x, seg.last.y, seg.last.z, rec.position.x, rec.position.y, rec.position.z, r));
const inReach = (rec, p, r) => { const dx = rec.position.x - p.x, dy = rec.position.y - (p.y ?? 0), dz = rec.position.z - p.z; return dx * dx + dy * dy + dz * dz <= r * r; };

/**
 * The key prompt of a pickup that is not auto, for every kind (the part's `implies`): the interact part, so it works far from any model. The op, not a direct take: on a net client
 * it is sent to the host (which puts the item into this peer's bag); its result is interaction.use's value, and a failure ('full') fails interaction.use with that code. A kind that
 * defines its own interact part keeps it
 * @internal
 */
function takePrompt(e, pk) {
  return pk._prompt ??= {
    radius: rec => rec.pickup?.radius ?? pk.radius,
    label: rec => e.i18n.t('pickups.take', { name: pk._name(rec) }),
    enabled: rec => !!rec.pickup && !rec.pickup.auto && !rec.pickup.gone,
    onUse: (rec, { actor }) => e.ops.run('pickup.take', { id: rec.id }, { actor }),
  };
}

/** Register how pickups picture and respawn (once, on install) @internal */
function present(pk, track) {
  const e = pk.engine, w = e.world;
  track(w.define('pickup', {
    present: {
    distance: pk.showDistance,
    show: rec => rec.pickup != null && !rec.pickup.gone,   // waiting to respawn: no model
    build: rec => model(pk, rec),
    update: (rec, o) => {   // bobbing spin: world places the model at the data position each frame first, this adds the bob on top
      const t = e.time.now('real'), x = rec.position.x, bob = rec.pickup.bob !== false;
      o.position.y = rec.position.y + pk.lift + (bob ? Math.sin(t * 2 + x) * 0.08 : 0);   // the record is on the ground, the model floats lift above it
      if (bob) o.rotation.y = t * 1.5 + x;
    },
    // a game's own mesh is only detached so it stays the game's (and can return when streaming back in);
    // a holder this module built goes through engine.remove so its placeholder BoxGeometry and ray/thing registrations are freed while shared assets and kept pickup materials stay
    dispose: (rec, o) => {
      if (o.userData.copyOpen) {
        o.userData.copyOpen = false; e.assets.dropCopy(o);
        e.remove(o);
      } else {
        o.removeFromParent();
        const own = new Set(); o.traverse(c => { if (c.userData.ownGeometry) own.add(/** @type {any} */ (c).geometry); });
        freeParts(o, x => own.has(x));
      }
      copyLeft(e);   // copyLeft: a retired prototype's material this copy drew may go now
    },
  } }));
}

// A pickup's shape goes one way only: a model name from assets (same protoOf as content props / templates: file or code-generated, cache, bake and shadow rules are identical).
// Name order: the pickup's own model -> the item definition's model -> 'pickup:<item id>' in assets -> 'pickup' -> neutral grey-box placeholder (warns once).
const NO_PICKUP = "pickups: no model for '{item}', so it lies on the ground as a gray box (a placeholder). Register a model in an asset pack and name it: "
  + "world.add({ kind: 'pickup', model: 'gem', ... }) / inventory.define('{item}', { model: 'gem' }), or call the model 'pickup:{item}' (this item) / 'pickup' (every pickup without its own)";
const NO_NAME = "pickups: '{item}' has model '{model}', but no asset pack registers a model of that name (engine.assets.manifest({ models: { {model}: fn | '/models/{model}.glb' } })); using the gray placeholder box";
/** Which model name a pickup shows (its own model, else the item's, else 'pickup:<item>' / 'pickup'), or null for the placeholder @internal */
function pickupModelName(e, item, model) {
  const has = n => { const x = e.assets.entries.get(n); return !!x?.named && x.type === 'model'; };
  const what = item ?? 'pickup';
  if (typeof model === 'string') { if (has(model)) return model; warnOnce(fmt(NO_NAME, { item: what, model })); return null; }
  for (const n of item ? ['pickup:' + item, 'pickup'] : ['pickup']) if (has(n)) return n;
  warnOnce(fmt(NO_PICKUP, { item: what }));
  return null;
}
/**
 * The model (built when near) for this pickup record @internal
 * Returns an empty group that is usable at once (floating and world placement are ready synchronously); the model arrives from protoOf asynchronously and is attached then:
 * file models must download and generators may read the dev cache, and none of that should make "a pickup nearby" appear a frame late.
 */
function model(pk, rec) {
  const e = pk.engine, item = itemOf(rec), def = item && e.inventory ? e.inventory.item(item) : {};
  const color = rec.color ?? def.color ?? null, name = pickupModelName(e, item ?? null, rec.model ?? def.model), holder = new THREE.Group();
  holder.name = name ?? 'pickup'; holder.userData.name = holder.name; holder.userData.copyOpen = true;
  const box = () => {   // the neutral placeholder: also what a model that failed to build falls back to
    const size = pk.size, m = shadowDefaults(new THREE.Mesh(new THREE.BoxGeometry(size, size, size)), {});
    m.userData.ownGeometry = true; drawnBy(pk, m, color); holder.add(m);
  };
  if (!name) box();
  else protoOf(e, pk, name).then(proto => {
    if (!holder.userData.copyOpen) return;   // torn down while the model downloaded: nothing is cloned, nothing needs freeing
    const o = clonePlacement(proto.obj);   // own bones if it is skinned; geometry / materials stay the prototype's (shadow flags were settled once there, as for content props)
    // generator gave only geometry: draw it with the pickups material in the item's own color (same color shares one); generators that return a full Object3D / file models stay as they are
    const prepare = (copy, source) => {
      const mesh = placementDrawable(copy);
      if (!mesh?.isMesh) return;
      const owned = assignedPaint(mesh);
      if (mesh.geometry !== source.obj.geometry) return;
      if (source.fromGeometry) {
        if (!owned && mesh.material !== source.obj.material) return;
        drawnBy(pk, mesh, color);
        // onModel can supply a vertex-colored geometry or take over paint.
        return () => {
          if (assignedPaint(mesh) && mesh.geometry !== source.obj.geometry) drawnBy(pk, mesh, color);
        };
      } else if (owned) {
        assigned.delete(mesh);
        const paint = source.obj.material;
        mesh.material = Array.isArray(paint) ? paint.slice() : paint;
      }
    };
    const finishSetup = prepare(o, proto);
    e.assets.handOut(o, name);
    finishSetup?.();
    holder.add(o);
    // a file model's copy holds a lease of its own, on the load its prototype came from (a hot swap that fails to build the new model returns the prototype's); generated copies hold their live meshes
    holder.userData.lease = protoLease(e, proto, 'pickups', o, prepare);
  }).catch(err => { if (!holder.userData.copyOpen) return; warnOnce(`pickups: model '${name}' of '${item ?? rec.id}' failed to build (${err?.message ?? err}); showing the gray placeholder box`); box(); });
  return holder;
}

// A project may replace the paint in onModel or later. Only the exact
// material we assigned follows future pickup palette changes.
const assigned = new WeakMap();
function assignedPaint(mesh) {
  const paint = assigned.get(mesh);
  if (!paint || paint.material === mesh.material) return paint;
  assigned.delete(mesh);
}
function drawnBy(pk, mesh, color) {
  mesh.material = pickupMaterial(pk, mesh, color);
  assigned.set(mesh, { material: mesh.material, color });
}

/** The material of one marked mesh: pk.material itself, or a copy shared by every pickup of that color (and vertex colors or not) @internal */
function pickupMaterial(pk, mesh, color) {
  const vc = !!mesh.geometry.attributes.color, base = pk.material;
  if (color == null && !vc) return base;
  const key = color + (vc ? ':vc' : '');
  if (!pk._copies.has(key)) {
    const m = cloneMaterial(base);
    if (color != null) /** @type {any} */ (m).color?.set(color);
    if (vc) m.vertexColors = true;
    if (isEngineMade(base)) markEngineMade(m);
    pk._copies.set(key, m);
    pk._copyHolds.push(keepPart(m));
  }
  return pk._copies.get(key);
}

/** The op pickup.take { id }: the interact key, auto pickups, a net peer's request, the dev bridge and tests all run it, as ctx.actor @internal */
function defineTake(e, ctx, pk) {
  ctx.ops.define('pickup.take', {
    desc: "Take a pickup off the ground: its item goes into the actor's container (or its give function runs for the actor)",
    args: { id: 'string' },
    net: 'peer',   // a client's press is sent to the host, which runs it as that peer: the item lands in the peer's bag there and syncs back
    can(e, { id }, ctx) {
      const rec = e.world.get(id);
      if (!rec?.pickup || !e.world.inZone(rec)) return 'unknown';
      if (rec.pickup.gone) return 'respawning';
      const p = e.control.position(ctx.actor);
      if (!p) return 'noPosition';
      const item = itemOf(rec), bag = item && e.inventory?.of(ctx.actor);   // room is optional on a replacement inventory's containers: without it, add() decides
      if (bag && typeof bag.room === 'function' && bag.room(item, rec.pickup.data) < 1) return 'full';
      const r = (rec.pickup.radius ?? pk.radius) + (ctx.source === 'net' ? NET_SLACK : 0), r1 = v => Math.round(v * 10) / 10;
      // the same facts as interaction.use's tooFar: how far, the radius, where the pickup is
      return swept(rec, p, pk._seg ?? NO_SEG, r) ? true : { code: 'tooFar', facts: { distance: r1(Math.hypot(rec.position.x - p.x, rec.position.y - (p.y ?? 0), rec.position.z - p.z)), radius: r, at: { x: r1(rec.position.x), z: r1(rec.position.z) } } };
    },
    run(e, { id }, ctx) { return pk._take(e.world.get(id), ctx.actor); },
    reasons: { unknown: 'No world record with this id carries a pickup part', respawning: 'Taken; waiting to respawn', noPosition: 'The actor has no position', tooFar: 'Actor is outside its radius',
      invalidCount: 'Invalid pickup count or remaining amount', full: "It does not fit in the actor's container", noInventory: 'An item pickup needs inventory()' },
  });
}

function validCount({ count = 1, left = count }) {
  return Number.isSafeInteger(count) && Number.isSafeInteger(left) && left > 0 && left <= count;
}

/**
 * The pickup part's check, run when a record carrying it is added or its field is set (world.definePart): the mistakes spawn() used to catch. The part needs no per-step
 * run: reach is checked on take and around the takers, and respawn is a saved timer.
 * @internal
 */
function checkPart(e, rec, d) {
  const what = rec.id;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw codedError('pickup-misuse', `pickup part of '${what}': { give?: 'itemId', count?, respawn?, auto?, radius? } expected, got ${JSON.stringify(d)}`);
  readParams(`pickup part of '${what}'`, keysSchema(PART_KEYS), d);
  const item = typeof d.give === 'string' ? d.give : null;
  if (d.give != null && !item) throw codedError('pickup-misuse', `pickup part of '${what}': give is an item id ('berry'); a function goes in the kind: world.define('${rec.kind}', { parts: { pickup: { give: (e, { actor }) => result } } })`);
  if (item && !e.inventory) throw codedError('pickup-misuse', `pickup part of '${what}' gives '${item}', which goes into the picker's container, so it needs inventory() installed; for an instant effect define the kind's give function`);
  if (!item && typeof e.world.partOf(rec.kind, 'pickup')?.give !== 'function') throw codedError('pickup-misuse', `pickup part of '${what}': an item id in give, or a give function on its kind (world.define('${rec.kind}', { parts: { pickup: { give } } }) before adding it)`);
  if (d.radius != null && !(d.radius > 0)) throw codedError('pickup-misuse', `pickup part of '${what}': radius must be a positive number of meters, got ${d.radius}`);
  if (!validCount(d)) throw codedError('pickup-misuse', `pickup part of '${what}': count and left must be positive safe integers with left <= count, got ${d.count} and ${d.left}`);
}

const PICKUP_PARAMS = {
  radius: { type: 'number', default: 2, min: 0, desc: 'reach of pickups that set no radius (meters); auto pickups are taken within it' },
  showDistance: { type: 'number', default: 60, min: 0, desc: 'pickups have a model, float and spin only within this distance of the stream sources (meters)' },
  takers: { type: 'any', optional: true, desc: 'e => actor ids that walk into auto pickups (default engine.players.localId and the seats, plus net peers on a host)' },
  color: { type: 'any', default: DEFAULT_COLOR, desc: 'color of the placeholder box and geometry-only models when the pickup and its item set none' },
  size: { type: 'number', default: 0.25, min: 0, desc: 'edge of the placeholder box (meters)' },
  lift: { type: 'number', default: 0.4, desc: 'height above the ground a pickup floats at (meters)' },
};

/**
 * The pickups section of content data: data goes into world (kind 'pickup'). Without a written id: `pickup:<item>:<index in the pickups array>`, stable for the
 * same content (when inserting in the middle, give existing entries an id). Taken / respawning is state
 */
const PICKUP_CONTENT = {
  desc: 'pickups on the ground (list)',
  live: true,
  references: d => d.filter(p => typeof p.item === 'string').map((p, i) => ({ section: 'items', id: p.item, at: `pickups[${i}]` })),
  validate(d, { ids, pickupId }) {
    d.forEach((p, i) => { const label = `pickups[${i}] (${p.item})`; if (p.id != null) ids.claim(pickupId(p, i), label); else ids.unnamed(pickupId(p, i), label); });
  },
  commit(d, { engine: e, where, zone, origin, pickupId }) {
    d.forEach((p, i) => {
      const id = pickupId(p, i);
      const { x, y, z } = where(p), z0 = zone(p);
      e.world.add({ id, kind: 'pickup', position: [x, y ?? placeY(e, `pickups[${i}] (${p.item})`, x, z), z], ...(z0 != null && { zone: z0 }),
        pickup: { give: p.item, count: p.count ?? 1, ...(p.data !== undefined && { data: p.data }), ...(p.radius != null && { radius: p.radius }), ...(p.auto && { auto: true }), ...(p.respawn > 0 && { respawn: p.respawn }) } }, { initial: true });
      origin(id, d, i);
    });
  },
};

/**
 * Pickups module: things on the ground that give whoever takes them an item (into that actor's container) or an instant effect. Installs engine.pickups and
 * the op pickup.take. Needs world() first; interactions() for the key prompt (auto: true pickups need none); inventory() only for give: itemId.
 * Options: radius (default reach, 2 m), showDistance (60 m), takers (who walks into auto pickups), color, size, lift (the placeholder's plain values); engine.pickups.material for the picture.
 * Default toast: when the local player takes an item pickup, `inventory.of(actor).change(...)` automatically shows an `inventory.got` toast (or `inventory.full` when it does not fit). Pickup items have no `silent` option; if you also toast inside a `pickup:take` listener you will get duplicate toasts. To control the toast yourself, do not emit a second one or pass `{ silent: true }` to `inventory.of(actor).change(...)` inside a custom `give` function.
 * @example engine.use(openWorld(), interactions({ ...presets.interactions.nearest }), inventory(), pickups())
 * @example engine.use(world(), pickups({ radius: 1 }))   // coins and health packs only: auto pickups with give functions, no inventory, no prompt
 */
export function pickups(opts = {}) {
  const o = readParams('pickups', PICKUP_PARAMS, opts);
  let pk = null;
  return {
    content: { pickups: PICKUP_CONTENT },
    name: 'pickups', skipKind: 'exact', type: 'rules', label: 'Pickups', params: PICKUP_PARAMS, options: o, requires: ['world', '@gameplay'], optional: ['interactions', 'inventory', 'net'], stage: 'gameplay',
    noSkip: 'auto pickups are taken by position on the next fixed step; a respawn is a saved timer, so a skip covers it',
    install(e, ctx) {
      pk = new Pickups(e, o, ctx); defineTake(e, ctx, pk);   // o: the schema defaults are filled in, the class repeats none
      const stale = () => { pk._autoDirty = true; };
      ctx.track(e.world.definePart('pickup', { check: (rec, d) => checkPart(e, rec, d), attach: stale, detach: stale, implies: { interact: rec => rec.pickup.auto ? undefined : takePrompt(e, pk) } }));
      ctx.track(holdProtos(e, pk));   // the model prototypes its pickups clone (namedModel.js): unloading pickups gives them back
      return pk;
    },
    fixed() { pk._auto(); },
    // after a load: a runtime record of kind 'pickup' without the part has no data to run on and is dropped (an authored one stays, so no tombstone hides the
    // content's pickup); a pickup marked gone whose respawn timer is not in the save (migrated from the old format, or a hand-edited save) would stay hidden forever: it is restored
    worldLoad(e) {
      const W = e.world;
      pk._autoDirty = true;
      for (const r of W.query({ kind: 'pickup', where: r => r.pickup == null && !W.authored(r.id) })) W.remove(r.id);
      for (const r of W.query({ kind: 'pickup', where: r => r.pickup?.gone && !e.time.left(`${r.id}/respawn`) })) W.set(r.id, { pickup: without(r.pickup, 'gone', 'left') });
    },
    describe(e, ctx) {   // use the model if present (same object the interactions module reports, merged into one entry); far away only data
      const w = e.world;
      const near = [];
      w.partNear('pickup', ctx.center, ctx.radius, (r, d2) => { if (!r.pickup.gone) near.push([d2, r]); });
      for (const [, r] of near.sort((a, b) => a[0] - b[0])) ctx.near(w.view(r.id) ?? r.position, { name: pk._name(r), kind: 'pickup', id: itemOf(r) ?? r.id });
    },
    dispose() {
      pk._matHold?.remove();
      for (const h of pk._copyHolds) h.remove();
      pk._copyHolds.length = 0;
      for (const c of pk._copies.values()) c.dispose();
      pk._copies.clear();
      if (isEngineMade(pk._material)) pk._material.dispose();
    },
  };
}

export const handRolled = 'none: a pickup by hand is a distance check with no word that sets it apart';
