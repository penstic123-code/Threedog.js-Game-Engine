#!/usr/bin/env node
// Minimal WebSocket relay for net() (modules/net): one host and its peers per room; the relay only forwards, the host's browser runs the game.
//   node packages/tools/net-relay.mjs [port]        (default 8787; no dependencies, Node 18+)
//   host:   webSocket('ws://localhost:8787/my-room', { host: true })
//   guests: webSocket('ws://<host machine ip>:8787/my-room')     (same room name)
// What it does: assigns each guest a peer id and a secret key (a guest that reconnects with ?key=... gets the same id, so the same actor
// and bag on the host); tells the host about join / leave; wraps messages as { from, msg } (to the host) and { msg } (to a guest).
// Limits: at most MAX_CONNS connections in all and MAX_PER_ADDR from one address (a connection past either is closed at once), 1 MB per message.
// Token (optional): with THREEDOG_RELAY_TOKEN set, a connection must carry it in its URL (ws://host:8787/room?token=...) or it is refused with 401 before the
// handshake; the token is compared in constant time. Unset = anyone who can reach the port may use it (the room name is then the only "password").
// What it does not do: no TLS, no accounts. Put it behind a TLS proxy (wss://) for anything public: without TLS the token travels in clear text.
// The host still validates every request (net: 'peer', args, owner, rate).
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { parseOptions } from './lib/cli-args.mjs';
import { sameToken } from './vite/local.js';

// [port] only: anything else (an option, a second argument, a port that is not a number) fails instead of starting on the default port
let ARGS;
try { ({ rest: ARGS } = parseOptions(process.argv.slice(2), { positional: true })); } catch (e) { console.error('✗ ' + e.message); process.exit(1); }
const PORT = Number(ARGS[0] || process.env.PORT || 8787);
if (ARGS.length > 1 || !Number.isInteger(PORT) || PORT < 1 || PORT > 65535) { console.error(`✗ usage: threedog relay [port] (got ${ARGS.join(' ') || process.env.PORT})`); process.exit(1); }
const MAX = 1 << 20;   // 1 MB per message: a snapshot of a big world fits; anything larger is likely abuse
// A co-op game is a handful of players per room: 256 connections is dozens of rooms at a few KB each (the buffers cap at MAX per connection, so ~256 MB worst case);
// 32 per address leaves a household or an office behind one NAT room to play, and stops one machine from taking every slot
const MAX_CONNS = 256, MAX_PER_ADDR = 32;
const TOKEN = process.env.THREEDOG_RELAY_TOKEN || '';
const perAddr = new Map();   // remote address -> open connections
const rooms = new Map();   // room -> { host, peers: Map id -> socket, keys: Map key -> id, next }

// the room count (never the names: a room name is its only password) lets an operator see that rooms close again
const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`threedog net relay: connect with WebSocket (${rooms.size} room(s) open)\n`); });
server.maxConnections = MAX_CONNS;   // node refuses the next connection itself: no handler runs for it
server.on('connection', socket => {
  const addr = socket.remoteAddress, n = (perAddr.get(addr) ?? 0) + 1;
  if (n > MAX_PER_ADDR) return socket.destroy();
  perAddr.set(addr, n);
  socket.on('close', () => { const left = perAddr.get(addr) - 1; if (left > 0) perAddr.set(addr, left); else perAddr.delete(addr); });
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }   // a bad target throws here, and one stray request must not end every room
  if (TOKEN && !sameToken(url.searchParams.get('token'), TOKEN)) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const name = url.pathname.slice(1) || 'default';
  const conn = wrap(socket);
  // only a host creates a room: a guest knocking on an empty name must not leave an entry behind (every random name would stay in memory forever)
  if (url.searchParams.has('host')) {
    const room = rooms.get(name) ?? rooms.set(name, { host: null, peers: new Map(), keys: new Map(), next: 0 }).get(name);
    if (room.host) { conn.send({ closed: 'roomTaken' }); return conn.close(); }
    room.host = conn;
    conn.send({ hello: { id: 0 } });
    conn.onMessage = d => { const p = room.peers.get(d?.to); if (p) p.send({ msg: d.msg }); };
    conn.onClose = () => { room.host = null; for (const p of room.peers.values()) { p.send({ closed: 'hostLeft' }); p.close(); } rooms.delete(name); };
    return;
  }
  const room = rooms.get(name);
  if (!room?.host) { conn.send({ closed: 'noHost' }); return conn.close(); }
  const asked = url.searchParams.get('key');
  const id = room.keys.get(asked) ?? ++room.next, secret = room.keys.has(asked) ? asked : randomBytes(12).toString('hex');
  room.keys.set(secret, id);
  room.peers.get(id)?.close();   // the same key twice: the newer connection wins
  room.peers.set(id, conn);
  conn.send({ hello: { id, key: secret } });
  room.host.send({ join: id });
  conn.onMessage = d => room.host?.send({ from: id, msg: d?.msg });   // the relay stamps `from`; whatever the guest wrote is only `msg`
  conn.onClose = () => { if (room.peers.get(id) !== conn) return; room.peers.delete(id); room.host?.send({ leave: id }); };
});
// silent sockets: the host learns about a guest whose link died (leave) instead of waiting minutes for TCP; only sockets that use the heartbeat
const live = new Set(), SILENT = 15000;
setInterval(() => { const t = Date.now(); for (const c of live) if (c.beats && t - c.seen > SILENT) { live.delete(c); c.close(); } }, SILENT / 3).unref();
server.listen(PORT, () => console.log(`threedog net relay on ws://localhost:${PORT}/<room>`));

/** A tiny RFC 6455 connection: text frames, ping / pong, close. Enough for JSON messages between browsers. */
function wrap(socket) {
  let buf = Buffer.alloc(0), parts = [], partsLen = 0, closed = false;
  const c = {
    onMessage: null, onClose: null, seen: Date.now(), beats: false,
    send(obj) { if (!closed) socket.write(frame(0x1, Buffer.from(JSON.stringify(obj)))); },
    close() { if (closed) return; closed = true; live.delete(c); socket.end(frame(0x8, Buffer.alloc(0))); c.onClose?.(); },
  };
  socket.on('data', chunk => {
    if (closed) return;   // close() only half closes: what the other side still writes is no message any more
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (len > MAX || !masked) return c.close();   // browsers always mask; an unmasked or huge frame is not a browser
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 0x8) return c.close();
      if (op === 0x9) { socket.write(frame(0xA, data)); continue; }
      if (op === 0xA) continue;
      // the cap is per message, not per frame: without it endless continuation frames (each under MAX) would grow parts without bound
      partsLen += data.length;
      if (partsLen > MAX) return c.close();
      parts.push(data);
      if (!fin) continue;
      const text = Buffer.concat(parts).toString('utf8'); parts = []; partsLen = 0;
      let d; try { d = JSON.parse(text); } catch { continue; }
      c.seen = Date.now();
      // heartbeat (transports.js): answered here, never forwarded; a socket that pinged once and then went silent is dropped by the sweep below
      if (d?.ping) { c.beats = true; c.send({ pong: 1 }); continue; }
      c.onMessage?.(d);
    }
  });
  // the http server's sockets stay half open by default: a peer that sends FIN with no close frame was still a guest of the room, and the host never heard it leave
  socket.on('end', () => { c.close(); socket.destroy(); });
  socket.on('close', () => { if (!closed) { closed = true; live.delete(c); c.onClose?.(); } });
  live.add(c);
  socket.on('error', () => socket.destroy());
  return c;
}

function frame(op, data) {
  const n = data.length, head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (n >= 126 && n < 65536) { head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
  else if (n >= 65536) { head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
}
