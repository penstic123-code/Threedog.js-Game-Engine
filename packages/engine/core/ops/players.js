// engine.players: the people playing. A player is an input source (engine.input or a seat), one body, one bag (its id) and an id; the body is a world record id
// (a character, a boat, a car, a unit) or nothing (a strategy view). An AI character has no player: its body is its own record, its bag the container of that id.
//   const me = engine.players.add({ id: 'player', body: { ...presets.player.thirdPerson, spawn }, drive });   // an object body makes a character
//   const h = me.possess('boat_1', { drive: boatDrive });   // another body; h.remove() goes back to the one before
//   engine.inventory.of(me)   // the bag follows the person, not the body: boarding a boat does not change it
// Why a person and a body are two things: keys, bag and "who acts" belong to the person, position and model to the body; a boat, a second seat or a
// squad member is then another body or another player, not something bolted on beside one global character.
// The keys drive the body through the control slot (core/ops/control.js): the player's drive is the 'player-input' hold on layer 'base' of the body's
// character, so a walkTo or a cutscene still pauses it. A body that is no character (a boat from characters.addVehicle) is driven from here, once per
// fixed step, by the same drive; its result goes to the vehicle's drive(throttle, steer, brake).
// What a character body is made of (record, camera follow, the hold, jump button) is the characters module's: it joins through makeWith, so the kernel
// names no module (the same way control.resolveWith joins).
// Saved: the 'players' part { [id]: { body, home } } of the local players. Input and drive are code, rebuilt by the game's start code; a new game
// returns every body to `home`, and a load whose body is gone falls back to home and says possess-gone.
import { codedError, coded } from '../base/errorHints.js';
import { readParams, keysSchema } from '../base/params.js';
import { warnOnce } from '../base/validate.js';

/** The id a player gets by default, and the id readers fall back to while no player was added */
import { DEFAULT_PLAYER_ID } from '../scene/viewDefaults.js';

const ADD_PARAMS = keysSchema(['id', 'input', 'body', 'drive']);
const POSSESS_PARAMS = keysSchema(['drive']);

/** One player. The fields are the only public state; the rest is the Players class's bookkeeping */
export class Player {
  /** @internal */
  constructor(players, id, input, drive) {
    /** @internal */ this._players = players;
    /** The player's id: also the id of its bag (inventory.of(player)) and what ops see as ctx.actor @readonly @type {string} */ this.id = id;
    /** The input source: engine.input, or a seat from engine.input.addSeat() @readonly */ this.input = input;
    /** The body this player started in (what a new game returns to; to leave a boat: possess(me.home)) @readonly @type {string | null} */ this.home = null;
    /** @internal */ this._body = null;
    /** @internal (body, input, dt) => intent; null = the characters module's walk */ this._drive = drive ?? null;
    /** @internal identity of the current possession. Another ride can return to the same id. */ this._possession = null;
    /** @internal the body's hold: { remove() } while a character body is driven by the keys */ this._hold = null;
    /** @internal body entry this player made: only its owner may dispose it */ this._made = null;
    /** @internal body id -> the drive it had, so a load that returns to a body drives it with that drive */ this._drives = new Map();
    /** @internal the vehicle a non-character body is, driven from the fixed step */ this._ride = null;
    /** @internal the stream source at the body (loads and simulates around it); null while there is no body */ this._src = null;
    /** @internal the camera the vehicle asks for (vehicle.camera), added while this player drives it */ this._rideCam = null;
  }
  /** @internal The object of the vehicle this player's body is (a vehicle record), null otherwise: what a camera of this player follows */
  get rideObject() { return this._ride?.object ?? null; }
  /** The body: a world record id, or null (no body) @type {string | null} */
  get body() { return this._body; }
  /** The Character that is the body now, or null when the body is no character (a boat) or there is none @type {import('../../types/gameplay').Character | null} */
  get character() { return this._body == null ? null : this._players.engine.control.characterOf(this._body); }
  /**
   * Take another body. The keys and the camera move to it; the bag stays. Returns { remove() }: it goes back to the body before, unless something else
   * took this player since.
   * drive: (body, input, dt) => intent for that body (a character: { x, z, run? } | null; a vehicle: { throttle, steer, brake? }); left out, the drive the
   * player had, else walking.
   * @param {string | null} body a world record id, or null to let go of the body
   * @param {{ drive?: (body: any, input: any, dt: number) => any }} [o]
   * @returns {{ remove(): void }}
   * @example const h = me.possess('boat_1', { drive: (boat, i) => ({ throttle: i.axis.y, steer: i.axis.x }) });   // later: h.remove()
   */
  possess(body, o = {}) { return this._players._possess(this, body, o); }
  /** Take the player out: its keys and body hold go, a body it made is removed with its world record; a body that was already there stays */
  remove() { this._players._remove(this); }
}

export class Players {
  /** @param {any} engine */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** @type {Map<string, Player>} */ this._by = new Map();
    /** @internal what the characters module makes bodies with */ this._maker = null;
    this._part = null;
    this._ridesHook = null;
  }
  /**
   * Add a player. body: an object makes a character (the characters module: presets.player.thirdPerson and the other Character options, spawn);
   * a string is a world record that exists; null is no body. input: engine.input (default) or a seat. drive: (body, input, dt) => intent, how the input
   * moves the body; default walking (movement keys, jump, leaving a vehicle), so a game with other controls passes its own and owns jump too.
   * An id that is already a player is replaced.
   * @param {{ id?: string, input?: any, body: object | string | null, drive?: (body: any, input: any, dt: number) => any }} opts
   * @returns {Player}
   * @example const me = engine.players.add({ id: 'player', body: { ...presets.player.thirdPerson, spawn: engine.characters.findSpawn() } })
   * @example engine.players.add({ id: 'p1', body: 'car1', drive: (car, i) => ({ throttle: i.axis.y, steer: i.axis.x }) })
   */
  add(opts = {}) {
    const e = this.engine;
    readParams('players.add()', ADD_PARAMS, opts);
    const { id = DEFAULT_PLAYER_ID, input = e.input, body, drive } = opts;
    if (typeof id !== 'string' || !id) throw codedError('player-add', `players.add({ id }): id is a non-empty string like 'player' or 'p1', got ${JSON.stringify(id)}`);
    if (body === undefined) throw codedError('player-add', `players.add({ body }): body is required. An object makes a character ({ ...presets.player.thirdPerson, spawn }), a string is the id of a world record, null is no body (a strategy view)`);
    if (body !== null && typeof body !== 'string' && (typeof body !== 'object' || Array.isArray(body))) throw codedError('player-add', `players.add({ body }): body is an object (a new character), a world record id or null, got ${typeof body}`);
    if (input !== e.input && !e.input.seats.includes(input)) throw codedError('input-seat', 'players.add(): input is engine.input or a seat from engine.input.addSeat({ pad, keys })');
    if (drive !== undefined && typeof drive !== 'function') throw codedError('player-add', `players.add({ drive }): drive is (body, input, dt) => intent, got ${typeof drive}`);
    for (const [other, q] of this._by) if (other !== id && q.input === input && input !== e.input) throw codedError('input-seat', `players.add(): this seat already drives player '${other}'`);
    const old = this._by.get(id), make = body !== null && typeof body === 'object';
    if (make) {
      if (!this._maker) throw codedError('module-needs', "players.add({ body: { ... } }) makes a character: install characters() (openWorld() does), or pass the id of a world record");
      this._maker.check(body);
    } else if (body != null && !this._exists(body)) {
      throw codedError('player-body', `players.add({ body: '${body}' }): no world record or character has that id. Add it first (engine.world.add), or pass an object to make a character`);
    }
    const p = new Player(this, id, input, drive);
    p.home = p._body = make ? body.id ?? id : body;
    const same = old?._made && old._made.id === p._body;
    // Replace in place so local input does not jump to the next seat. Body placement already needs the new lookup.
    if (old) this._unbind(old);
    this._by.set(id, p);
    try {
      if (make) p._made = this._maker.make(p, body, p._body, same ? old._made : null);
      this._defineSave();
      this._bind(p);
    } catch (err) {
      try {
        this._unbind(p); p._src?.remove();
        p._made?.dispose(p._made.existing, same ? old._made : null);
      } finally {
        if (old) { this._by.set(id, old); this._bind(old); }
        else this._by.delete(id);
      }
      throw err;
    }
    if (old) {
      old._src?.remove(); old._src = null;
      if (same && !make) { p._made = old._made; p._made.owner = p; }
      else old._made?.dispose(!!same);
      old._made = old._body = null;
    }
    return p;
  }
  /** The first player: the one whose input is the local user's; null when there is none @type {Player | null} */
  get local() { return this._by.values().next().value ?? null; }
  /** The id actions and bags default to: the first player's, or 'player' while there is none (readers that need an id and not a Player) @internal */
  get localId() { return this.local?.id ?? DEFAULT_PLAYER_ID; }
  /** A player by id, or undefined @param {string} id @returns {Player | undefined} */
  get(id) { return this._by.get(id); }
  /** Every player, in the order they were added @returns {Player[]} */
  list() { return [...this._by.values()]; }

  /** @internal The characters module says how a character body is made, held and driven; null when it goes (the keys let go of every body) @param {{ check: Function, make: Function, hold: Function, follow: (p, vehicle) => ({ remove(): void } | null), vehicle: Function, drive: Function } | null} maker */
  makeWith(maker) {
    if (!maker) for (const p of this._by.values()) { this._unbind(p); p._made = null; }
    this._maker = maker;
    if (maker) for (const p of this._by.values()) if (!p._hold && p._body != null) this._bind(p);   // a player made before the module came up
  }
  /** @internal Is there something to be: a character (live model or not) or any record */
  _exists(id) { return !!(this.engine.control.characterOf(id) || this.engine._things.source(id)); }

  /** Give the keys to the body: a hold on a character, the vehicle step on a vehicle, nothing on a record that moves by itself */
  _bind(p) {
    const e = this.engine, body = p._body;
    this._unbind(p);
    this._source(p);
    if (body == null) return;
    const ch = e.control.characterOf(body);
    if (ch && this._maker) p._hold = this._maker.hold(p, ch);
    else if (this._maker) {
      const v = this._maker.vehicle(body);
      if (v) { p._ride = v; this._startRides(); if (this._isLocal(p)) p._rideCam = this._maker.follow(p, v); }
    }
  }
  /** The body is a stream source: the world loads (models, colliders) and simulates around it, whatever it is (character, boat). No body, no source: the player's camera stands in (core/scene/cameras.js) */
  _source(p) {
    if (p._body == null) { p._src?.remove(); p._src = null; return; }
    p._src ??= this.engine.stream?._addSource(() => this.engine.control.position(p.id) ?? this.engine.view.focus, { name: `player:${p.id}`, simulate: true });
  }
  _unbind(p) {
    p._hold?.remove(); p._hold = null; p._ride = null;
    p._rideCam?.remove(); p._rideCam = null;
  }
  _isLocal(p) { return this.local === p; }
  /** Vehicles driven by the keys: one fixed hook for all players, made on the first need */
  _startRides() {
    if (this._ridesHook) return;
    const e = this.engine;
    this._ridesHook = e.onFixed(() => {
      for (const p of this._by.values()) {
        const v = p._ride; if (!v) continue;
        const out = (p._drive ?? this._maker.drive)(v, p.input, e.time.dt('player', p.id));
        if (p._ride !== v) continue;   // drive may itself dismount or replace this player
        if (out && typeof out === 'object' && ('throttle' in out || 'steer' in out)) v.drive(out.throttle ?? 0, out.steer ?? 0, out.brake ?? 0);
      }
    }, { phase: 'late' });
  }

  _possess(p, body, o) {
    readParams('player.possess()', POSSESS_PARAMS, o);
    if (this._by.get(p.id) !== p) throw codedError('player-add', `player '${p.id}' was removed: it cannot possess`);
    if (body !== null && typeof body !== 'string') throw codedError('player-body', `player.possess(body): body is a world record id or null, got ${typeof body}`);
    if (typeof body === 'string' && !this._exists(body)) throw codedError('player-body', `player.possess('${body}'): no world record or character has that id`);
    if (o.drive !== undefined && typeof o.drive !== 'function') throw codedError('player-add', `player.possess(body, { drive }): drive is (body, input, dt) => intent, got ${typeof o.drive}`);
    const before = p._body, beforeDrive = p._drive, previous = p._possession, identity = {};
    this._switch(p, body, o.drive, identity);
    return { remove: () => {
      if (this._by.get(p.id) !== p || p._possession !== identity) return;
      if (before === null || this._exists(before)) this._switch(p, before, beforeDrive, previous);
      else this._switch(p, p.home != null && this._exists(p.home) ? p.home : null);
    } };
  }
  /** A remembered null drive is the normal walk, including after a ride with custom controls. */
  _switch(p, body, drive, identity = null) {
    const before = p._body, previous = p._drive;
    p._drive = drive !== undefined ? drive : p._drives.has(body) ? p._drives.get(body) : previous;
    if (before !== body) {
      p._body = body;
      try { this._bind(p); }
      catch (err) { p._body = before; p._drive = previous; this._bind(p); throw err; }
      if (before != null) p._drives.set(before, previous);
    }
    p._possession = identity;
  }
  _remove(p) {
    if (this._by.get(p.id) !== p) return;
    this._unbind(p);
    p._src?.remove(); p._src = null;
    this._by.delete(p.id);
    if (this._by.size === 0 && this._ridesHook) { this._ridesHook.remove(); this._ridesHook = null; }
    p._made?.dispose(); p._made = null;
    p._body = null;
  }

  /** The part 'players': the local players' body and home. Defined by the first player, so it loads after the world records the bodies are in */
  _defineSave() {
    if (this._part || !this.engine.saves) return;
    this._part = this.engine.saves.define('players', {
      scope: 'local', atomic: true, version: 1,
      initial: () => Object.fromEntries(this.list().map(p => [p.id, { body: p.home, home: p.home }])),
      save: () => Object.fromEntries(this.list().map(p => [p.id, { body: p._body, home: p.home }])),
      load: d => {
        for (const p of this._by.values()) {
          const s = d && Object.hasOwn(d, p.id) ? d[p.id] : null;
          if (!s) continue;
          const gone = s.body != null && !this._exists(s.body);
          if (gone) warnOnce(coded('possess-gone', `player '${p.id}' was saved in '${s.body}', which does not exist now: back in its home '${p.home}'`));
          const next = gone ? (p.home != null && this._exists(p.home) ? p.home : null) : s.body;
          if (next === p._body) { this._bind(p); p._possession = null; }
          else this._switch(p, next);
        }
      },
    });
  }
}
