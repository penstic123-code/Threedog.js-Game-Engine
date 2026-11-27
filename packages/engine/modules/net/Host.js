// Host side of net(): the host owns the state. Peers only send requests; the host decides who they are, what they may do and how often.
// Order of checks for a peer request { name, args, seq } (why each one lives here and not in every op's can):
//   rate limit -> op exists -> op says net: 'peer' (default deny) -> args match the op's shape (always, not only in dev: peers are untrusted)
//   -> owner (op.owner(args) names a world record whose owner must be this peer's actor) -> ops.run with source 'net' and the actor
//      taken from the connection, never from the message.
// Replies (op results) go out after the next state diff, so a client sees the new state before it hears "done".
import { checkArgs } from '../../core/ops/opsCheck.js';
import { partKeys, diffParts, snapshotParts } from './sync.js';

const STEP = 1 / 60;
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const plainScalar = v => v === null || typeof v === 'string' || typeof v === 'boolean' || isNum(v);

/** @internal */
export class NetHost {
  constructor(e, t, o) {
    this.e = e; this.t = t; this.o = o;
    /** peer id -> { id, actor, tokens, results, posTick } */ this.peers = new Map();
    /** [message, from] of ops and positions received since the last fixed step (see receive) */ this.inbox = [];
    this.n = 0;                  // diff counter: a client that sees a gap asks for a snapshot
    this.base = new Map();       // shared baseline (sync.js)
    this.keys = null;
    this.trackers = null;        // incremental dirty-set watchers for world / containers (attached while peers > 0)
    this.steps = 0; this.lastSent = 0;
    this.stats = { in: 0, out: 0, rejected: 0, diffs: 0, snapshots: 0 };
    const markAll = () => this._markAll();
    this.subs = [
      t.on('join', id => this.join(id)), t.on('leave', id => this.leave(id)), t.on('message', (m, from) => this.receive(m, from)),
      e.events.on('state:replaced', markAll), e.events.on('op:rolledBack', markAll),
    ];
  }
  send(msg, peer) { this.stats.out++; this.t.send(msg, peer.id); }
  _startTrackers() {
    if (this.trackers) return;
    this.trackers = { world: this.e.world?.trackDirty?.() ?? null, containers: this.e.inventory?.trackDirty?.() ?? null };
  }
  _stopTrackers() {
    if (!this.trackers) return;
    this.trackers.world?.remove(); this.trackers.containers?.remove();
    this.trackers = null;
  }
  _markAll() {
    if (!this.trackers) return;
    if (this.trackers.world) { this.trackers.world.all = true; this.trackers.world.dirty.clear(); }
    if (this.trackers.containers) { this.trackers.containers.all = true; this.trackers.containers.dirty.clear(); }
  }
  flushDiff(exclude = null) {
    this.keys ??= partKeys(this.e, this.o.sync);
    const parts = diffParts(this.e, this.keys, this.base, this.trackers);
    if (!parts) return false;
    this.n++; this.stats.diffs++; this.lastSent = this.steps;
    for (const p of this.peers.values()) if (p !== exclude) this.send({ t: 'd', n: this.n, tick: this.e.time.tick, parts }, p);
    return true;
  }

  join(id) {
    const e = this.e, o = this.o, first = this.peers.size === 0;
    if (first) this._startTrackers();
    const peer = { id, actor: o.actorFor(id), tokens: o.burst, results: [], posTick: e.time.tick, needResync: false, lastResyncTick: null };
    this.peers.set(id, peer);
    e.ops.allow(() => o.join(e, peer));   // setting up the peer's avatar / bag is host bookkeeping, not a gameplay action
    e.events.emit('net:join', { peer: id, actor: peer.actor });
    if (first) { this.base.clear(); this._markAll(); }
    else this.flushDiff(peer);   // broadcast pending changes (and the new peer's avatar/bag) to existing peers before the snapshot refreshes base
    this.snapshot(peer);
  }
  leave(id) {
    const e = this.e, peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    e.ops.allow(() => this.o.leave(e, peer));
    e.events.emit('net:leave', { peer: id, actor: peer.actor });
    if (!this.peers.size) { this.base.clear(); this._stopTrackers(); }
  }
  snapshot(peer) {
    this.keys ??= partKeys(this.e, this.o.sync);
    if (!this.base.size) diffParts(this.e, this.keys, this.base, this.trackers);
    this.stats.snapshots++;
    this.send({ t: 's', n: this.n, tick: this.e.time.tick, you: peer.actor, every: this.o.syncEvery, parts: snapshotParts(this.e, this.keys) }, peer);
  }

  receive(m, from) {
    const peer = this.peers.get(from);
    if (!peer || !m || typeof m !== 'object') return;
    this.stats.in++;
    // ops and positions wait for the next fixed step (game logic only in fixed steps); resync is coalesced and rate-limited in fixed()
    if (m.t === 'op' || m.t === 'p') this.inbox.push([m, from]);
    else if (m.t === 'resync') peer.needResync = true;
  }
  /** @internal start of the fixed step: apply what arrived since the last one, in arrival order (only the last position per peer; a peer that left meanwhile is skipped) */
  drain() {
    const box = this.inbox; this.inbox = [];
    const lastPos = new Map();
    for (let i = 0; i < box.length; i++) if (box[i][0].t === 'p') lastPos.set(box[i][1], i);
    for (let i = 0; i < box.length; i++) {
      const [m, from] = box[i];
      const peer = this.peers.get(from); if (!peer) continue;
      if (m.t === 'op') this.request(peer, m);
      else if (lastPos.get(from) === i) this.position(peer, m);
    }
  }

  request(peer, m) {
    const e = this.e, seq = isNum(m.seq) ? m.seq : 0, name = typeof m.name === 'string' ? m.name : '';
    const reply = (ok, code, value) => peer.results.push({ t: 'r', seq, name, ok, code: code ?? null, value: plain(value), tick: e.time.tick });
    const d = e.ops.defs.get(name), args = m.args ?? {};
    const reason = this.gate(peer, d, args);
    if (reason) {
      this.stats.rejected++;
      if (d) e.ops.refused(name, args, { reason, actor: peer.actor });   // keep refusals in the op history too
      reply(false, reason);
      return;
    }
    const r = e.ops.run(name, args, { source: 'net', actor: peer.actor });
    reply(r.ok, r.code, r.value);
  }
  /** returns a reason string when the request is refused at the door */
  gate(peer, d, args) {
    if (peer.tokens < 1) return 'rateLimited';
    peer.tokens--;
    if (!d) return 'unknownOp';
    if (d.net !== 'peer') return 'notAllowed';
    try { checkArgs(this.e, d, args); } catch { return 'badArgs'; }
    if (d.owner) {
      let id; try { id = d.owner(args); } catch { return 'notOwner'; }
      if (this.e.world?.get(id)?.owner !== peer.actor) return 'notOwner';
    }
    return null;
  }

  /** the peer's own movement (client-driven): clamp to maxSpeed so a hacked client cannot teleport */
  position(peer, m) {
    const e = this.e, rec = e.world?.get(peer.actor), p = m.p;
    if (!rec || !Array.isArray(p) || p.length !== 3 || !p.every(isNum)) return;
    const ticks = e.time.tick - peer.posTick;
    if (ticks <= 0) return;
    const dt = Math.min(0.25, ticks * STEP);   // idle time earns no long jump
    peer.posTick = e.time.tick;
    const c = rec.position, dx = p[0] - c.x, dy = p[1] - c.y, dz = p[2] - c.z, d = Math.hypot(dx, dy, dz), max = this.o.maxSpeed * dt + 0.5;
    const k = d > max ? max / d : 1;
    e.ops.allow(() => {
      e.world.move(peer.actor, { x: c.x + dx * k, y: c.y + dy * k, z: c.z + dz * k });
      const f = m.f && typeof m.f === 'object' ? m.f : null;
      if (!f) return;
      let patch = null;
      for (const key of this.o.avatarFields) {
        if (Object.hasOwn(f, key) && plainScalar(f[key]) && rec[key] !== f[key]) (patch ||= {})[key] = f[key];
      }
      if (patch) e.world.set(peer.actor, patch);
    });
  }

  fixed(dt) {
    const o = this.o;
    this.drain();
    if (!this.peers.size) return;
    const cool = Math.max(30, o.syncEvery * 5);
    for (const p of this.peers.values()) {
      p.tokens = Math.min(o.burst, p.tokens + o.rate * dt);
      if (p.needResync && (p.lastResyncTick == null || this.e.time.tick - p.lastResyncTick >= cool)) {
        p.needResync = false;
        p.lastResyncTick = this.e.time.tick;
        this.snapshot(p);
      }
    }
    if (++this.steps % o.syncEvery) return;
    const sent = this.flushDiff();
    if (!sent && this.steps - this.lastSent >= o.keepAlive) { this.lastSent = this.steps; for (const p of this.peers.values()) this.send({ t: 'k', n: this.n }, p); }   // lets a client notice a lost last diff
    for (const p of this.peers.values()) { for (const r of p.results) this.send(r, p); p.results.length = 0; }
  }
  // leave connected peers so their guest-* records are removed, then drop listeners and close the transport so other players see the host leave
  dispose() {
    for (const id of [...this.peers.keys()]) this.leave(id);
    this._stopTrackers();
    for (const s of this.subs) s.remove();
    this.t.close?.();
  }
}

/** op return values travel as plain data; anything else (a three.js object, a function) is dropped */
function plain(v) {
  if (v === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(v)); } catch { return null; }
}
