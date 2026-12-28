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
    /** [message, peer at receipt] of ops and positions received since the last fixed step (see receive) */ this.inbox = [];
    this.n = 0;                  // diff counter: a client that sees a gap asks for a snapshot
    this.base = new Map();       // shared baseline (sync.js)
    this.keys = null; this._provCount = -1;
    this.trackers = null;        // incremental dirty-set watchers for world / containers (attached while peers > 0)
    this.steps = 0; this.lastSent = 0;
    this.stats = { in: 0, out: 0, rejected: 0, diffs: 0, snapshots: 0 };
    this.connected = true;       // until the transport closes (relay link lost); a host has no 'open', it is up once it exists
    this.subs = [
      t.on('join', id => this.join(id)), t.on('leave', id => this.leave(id)), t.on('message', (m, from) => this.receive(m, from)), t.on('close', () => this.lost()),
      e.events.on('state:replaced', () => this.replaced()), e.events.on('op:rolledBack', () => this._markAll()),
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
  _keys() {
    const n = this.e.saves?.providers?.size ?? 0;
    if (!this.keys || (this.o.sync === 'auto' && n !== this._provCount)) { this._provCount = n; this.keys = partKeys(this.e, this.o.sync); }
    return this.keys;
  }
  flushDiff(exclude = null) {
    const parts = diffParts(this.e, this._keys(), this.base, this.trackers);
    if (!parts) return false;
    this.n++; this.stats.diffs++; this.lastSent = this.steps;
    for (const p of this.peers.values()) if (p !== exclude) this.send({ t: 'd', n: this.n, tick: this.e.time.tick, parts }, p);
    return true;
  }

  join(id) {
    if (this.peers.has(id)) this.leave(id);
    const e = this.e, o = this.o, first = this.peers.size === 0;
    if (first) this._startTrackers();
    const peer = { id, actor: o.actorFor(id), tokens: o.burst, results: [], posStep: this.steps, needResync: false, lastResyncStep: null };
    this.peers.set(id, peer);
    e.ops.allow(() => o.join(e, peer));   // setting up the peer's avatar / bag is host bookkeeping, not a gameplay action
    e.events.emit('net:join', { peer: id, actor: peer.actor });
    if (first) { this.base.clear(); this._markAll(); }
    else this.flushDiff(peer);   // broadcast pending changes (and the new peer's avatar/bag) to existing peers before the snapshot refreshes base
    this.snapshot(peer);
  }
  /** the transport closed under the host (relay link dropped or timed out): no per-peer leave comes, so every peer leaves here */
  lost() {
    this.leaveAll();
    this.connected = false;
    this.e.events.emit('net:close', {});
  }
  leaveAll() { for (const id of [...this.peers.keys()]) this.leave(id); }
  /**
   * A load (or any state replacement) swapped the world under the peers: guest avatars are not saved, so they come back at their spawn.
   * A diff cannot say that, because a client keeps its own avatar's position from diffs (it drives it); a full snapshot to every peer does, own record included.
   */
  replaced() {
    if (!this.peers.size) return;
    this.e.ops.allow(() => { for (const p of this.peers.values()) this.o.ensureAvatar?.(this.e, p); });
    this.base.clear(); this._markAll();   // snapshot() rebuilds the shared baseline from the new state, so the next diff is relative to it
    for (const p of this.peers.values()) this.snapshot(p);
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
    const keys = this._keys();
    if (!this.base.size) diffParts(this.e, keys, this.base, this.trackers);
    this.stats.snapshots++;
    this.send({ t: 's', n: this.n, tick: this.e.time.tick, you: peer.actor, every: this.o.syncEvery, parts: snapshotParts(this.e, keys) }, peer);
  }

  receive(m, from) {
    const peer = this.peers.get(from);
    if (!peer || !m || typeof m !== 'object') return;
    this.stats.in++;
    // ops and positions wait for the next fixed step (game logic only in fixed steps); resync is coalesced and rate-limited in fixed()
    if (m.t === 'op' || m.t === 'p') this.inbox.push([m, peer]);
    else if (m.t === 'resync') peer.needResync = true;
  }
  /** @internal start of the fixed step: apply what arrived since the last one, in arrival order (only the last position per peer; a peer that left meanwhile is skipped) */
  drain() {
    const box = this.inbox; this.inbox = [];
    const lastPos = new Map();
    for (let i = 0; i < box.length; i++) if (box[i][0].t === 'p') lastPos.set(box[i][1], i);
    for (let i = 0; i < box.length; i++) {
      const [m, peer] = box[i];
      if (this.peers.get(peer.id) !== peer) continue;
      if (m.t === 'op') this.request(peer, m);
      else if (lastPos.get(peer) === i) this.position(peer, m);
    }
  }

  request(peer, m) {
    const e = this.e, seq = isNum(m.seq) ? m.seq : 0, name = typeof m.name === 'string' ? m.name : '';
    const reply = (ok, code, value) => peer.results.push({ t: 'r', seq, name, ok, code: code ?? null, value: plain(value), tick: e.time.tick });
    const d = e.ops.defs.get(name), args = m.args ?? {};
    const reason = this.gate(peer, d, args);
    if (reason) {
      this.stats.rejected++;
      if (d) e.ops.noteRefusal(name, args, { reason, actor: peer.actor });   // keep refusals in the op history too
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
    const ticks = this.steps - peer.posStep;
    if (ticks <= 0) return;
    const dt = Math.min(0.25, ticks * STEP);   // idle time earns no long jump
    peer.posStep = this.steps;
    const c = rec.position, dx = p[0] - c.x, dy = p[1] - c.y, dz = p[2] - c.z, d = Math.hypot(dx, dy, dz), max = this.o.maxSpeed * dt + 0.5;
    if (!Number.isFinite(d) || !Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return;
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
    this.steps++;
    this.drain();
    if (!this.peers.size) return;
    const cool = Math.max(30, o.syncEvery * 5);
    for (const p of this.peers.values()) p.tokens = Math.min(o.burst, p.tokens + o.rate * dt);
    if (this.steps % o.syncEvery === 0) {
      const sent = this.flushDiff();
      if (!sent && this.steps - this.lastSent >= o.keepAlive) { this.lastSent = this.steps; for (const p of this.peers.values()) this.send({ t: 'k', n: this.n }, p); }   // lets a client notice a lost last diff
      for (const p of this.peers.values()) { for (const r of p.results) this.send(r, p); p.results.length = 0; }
    }
    for (const p of this.peers.values()) {
      if (p.needResync && (p.lastResyncStep == null || this.steps - p.lastResyncStep >= cool)) {
        p.needResync = false;
        p.lastResyncStep = this.steps;
        this.flushDiff(p);
        this.snapshot(p);
      }
    }
  }
  // leave connected peers so their guest-* records are removed, then drop listeners and close the transport so other players see the host leave
  dispose() {
    this.leaveAll();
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
