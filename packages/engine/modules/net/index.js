// net() module: optional co-op multiplayer, host-authoritative state sync; not for competitive play (no prediction, no anti-cheat). Not installed = no cost (core only keeps two internal hooks in Ops.js).
//   engine.use(net({ role: 'host', transport }))     // the player whose browser owns the game
//   engine.use(net({ role: 'client', transport }))   // friends: mirror the host, send op requests
// Only ops defined with net: 'peer' can be requested by clients (default deny); the actor comes from the connection, not the message.
// Transports: fakeNetwork() (in-process, tests) and webSocket(url) (with packages/tools/net-relay.mjs); see transports.js for the shape.
import { readParams, keysSchema } from '../../core/base/params.js';
import { Net } from './Net.js';
import { codedError } from '../../core/base/errorHints.js';
import { fmt } from '../../core/base/validate.js';

export { fakeNetwork, webSocket } from './transports.js';

const OPTS = ['role', 'transport', 'sync', 'syncEvery', 'keepAlive', 'rate', 'burst', 'maxSpeed', 'posEvery', 'actorFor', 'actorFields', 'avatarFields', 'interpolate', 'avatar', 'onJoin', 'onLeave'];
const STRINGS = {
  role: "net({ role }): role is 'host' (owns the game) or 'client' (mirrors the host), got {got}",
  transport: 'net(): transport is required, e.g. net({ role, transport: webSocket(url) }) or fakeNetwork().connect() in tests',
};

const NET_PARAMS = keysSchema(OPTS);

/**
 * Optional co-op multiplayer: one host owns the state, clients mirror it and ask for changes through ops. Installed as engine.net.
 * Host: peers' requests run as `ops.run(name, args, { source: 'net', actor })` only for ops defined with net: 'peer', with the op's args shape
 * checked, the optional owner check, and a per-peer rate limit; the result comes back after the state diff that contains it.
 * State: world records, containers, vars and the other save parts are sent as a snapshot on join and as diffs every syncEvery steps.
 * Client: ops.run of a peer op returns { ok: true, pending: true, seq } (watch state or the net:result event, not the return value);
 * its own avatar moves locally and is sent to the host (clamped to maxSpeed); other avatars glide between updates.
 * Defaults per peer on the host (avatar: true): a world record { id: actor, kind: 'player' } (not saved) and a container with the actor id.
 * @param {{ role: 'host' | 'client', transport: any, sync?: 'auto' | string[], syncEvery?: number, keepAlive?: number, rate?: number, burst?: number, maxSpeed?: number, posEvery?: number,
 *   actorFor?: (peerId: number) => string, actorFields?: string[], avatarFields?: string[], interpolate?: string[], avatar?: boolean,
 *   onJoin?: (e: any, peer: { id: number, actor: string }) => void, onLeave?: (e: any, peer: { id: number, actor: string }) => void }} opts
 *   role: host (owns the game) or client (mirrors the host); transport: message transport such as webSocket(url) or fakeNetwork().connect();
 *   sync: save parts to sync (auto syncs world, containers, vars and every other save part declared scope 'world', the default; 'local' ones such as the camera, sound, random, level and rigid never travel); syncEvery: fixed steps between state diffs (default 3);
 *   keepAlive: fixed steps between idle heartbeat messages (default 60); rate / burst: per-peer op requests per second and burst allowance (default 20);
 *   maxSpeed: maximum avatar movement speed in m/s accepted from a client (default 15); posEvery: fixed steps between client position updates (default 3);
 *   actorFor: maps a numeric peer id to its actor id (default guest-<id>); actorFields: record fields holding actor ids to remap per peer (default owner);
 *   avatarFields: own-avatar record fields sent with client position updates; interpolate: record kinds smoothed on clients between diffs (default player);
 *   avatar: automatically create a player world record and bag per joining peer (default true);
 *   onJoin: host callback fired after a peer joins; onLeave: host callback fired before a peer leaves.
 * @returns {import('../../types/core').ModuleDef<Net>}
 * @example
 * // host
 * engine.ops.define('chest.take', { net: 'peer', args: { chest: 'id', item: 'string' },
 *   can: (e, a, ctx) => e.inventory.of(a.chest).has(a.item) || 'empty',
 *   run: (e, a, ctx) => e.inventory.transfer(a.chest, ctx.actor, a.item, 1) });
 * engine.use(net({ role: 'host', transport: webSocket('ws://localhost:8787/camp', { host: true }) }));
 * // client (same game code, same op definitions)
 * engine.use(net({ role: 'client', transport: webSocket('ws://192.168.1.5:8787/camp') }));
 * engine.ops.run('chest.take', { chest: 'chest-1', item: 'apple' });   // -> { ok: true, pending: true, seq: 1 }
 * @experimental
 */
export function net(opts) {
  if (opts === undefined) opts = {};
  readParams('net', NET_PARAMS, opts);
  if (opts.role !== 'host' && opts.role !== 'client') throw codedError('net-option', fmt(STRINGS.role, { got: String(JSON.stringify(opts.role)) }));
  if (!opts.transport) throw codedError('net-option', STRINGS.transport);
  const o = {
    sync: 'auto', syncEvery: 3, keepAlive: 60, rate: 20, burst: 20, maxSpeed: 15, posEvery: 3,
    actorFor: id => 'guest-' + id, actorFields: ['owner'], avatarFields: ['facing', 'amount', 'grounded', 'swimming'], interpolate: ['player'], avatar: true,
    ...opts,
  };
  for (const k of ['syncEvery', 'keepAlive', 'posEvery']) {
    if (!Number.isSafeInteger(o[k]) || o[k] < 1) throw codedError('net-option', `net({ ${k} }): fixed steps must be a positive integer, got ${String(o[k])}`);
  }
  for (const k of ['rate', 'burst', 'maxSpeed']) {
    if (typeof o[k] !== 'number' || !Number.isFinite(o[k]) || o[k] <= 0) throw codedError('net-option', `net({ ${k} }): must be a positive number, got ${JSON.stringify(o[k])}`);
  }
  let n = null;
  return {
    name: 'net', requires: ['@gameplay', '@state'], skipKind: 'none', type: 'net', params: NET_PARAMS, options: opts, label: 'Multiplayer', stage: 'late', optional: ['world', 'inventory'],
    // ctx.control: the holds on remote characters are the module's, so removing net hands them back
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.net': '联机' }, en: { 'module.net': 'multiplayer' } });
      const left = new Map(), holds = new Map();   // per-install: actor -> last position, so a peer that reconnects comes back where it left
      const ensureAvatar = (eng, peer) => {
        if (o.avatar && eng.world && !eng.world.get(peer.actor)) {
          const at = left.get(peer.actor) ?? eng.world.get('player')?.position ?? { x: 0, y: 0, z: 0 };
          eng.world.add({ id: peer.actor, kind: 'player', position: { ...at } }, { save: false });
        }
        if (o.avatar && eng.world?.get(peer.actor) && !cfg.control.has(peer.actor, 'net')) holds.set(peer.actor, cfg.control.take(peer.actor, { owner: 'net', layer: 'net' }));
        if (o.avatar && eng.inventory) eng.inventory.of(peer.actor);
      };
      const cfg = {
        ...o, control: ctx.control, ensureAvatar,
        join(eng, peer) {
          ensureAvatar(eng, peer);
          o.onJoin?.(eng, { id: peer.id, actor: peer.actor });
        },
        leave(eng, peer) {
          o.onLeave?.(eng, { id: peer.id, actor: peer.actor });
          holds.get(peer.actor)?.remove(); holds.delete(peer.actor);
          const rec = eng.world?.get(peer.actor);
          if (o.avatar && rec) { left.set(peer.actor, { ...rec.position }); eng.world.remove(peer.actor); }   // the bag stays: a reconnect gets it back
        },
      };
      return (n = new Net(e, cfg));
    },
    fixed(dt) { n._fixed(dt); },
    frame(dt) { n._frame(dt); },
    describe() { return { role: n.role, actor: n.actor, connected: n.connected, peers: n.peers.length, pending: n.pending.size }; },
    dispose() { n._dispose(); },
  };
}
