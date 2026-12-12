// Net relay test: npm test -- net relay
// Starts packages/tools/net-relay.mjs on a spare port and talks to it through the engine's webSocket() transport (Node's built-in WebSocket client):
// join / leave reach the host, the relay stamps `from` itself (a guest cannot claim another id), big messages survive framing, a key gets the old id back,
// and the abuse limits hold: no room entries left by guests or closed rooms, the size cap counts a whole fragmented message.
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOOLS, ENGINE } from '../paths.mjs';

export const name = 'net relay: WebSocket relay forwards between host and guests';
const wait = ms => new Promise(r => setTimeout(r, ms));
const PORT = 8799;

export async function run({ check }) {
  if (typeof WebSocket === 'undefined') { check('Node has a built-in WebSocket client (Node 22+)', false, process.version); return; }
  const relay = spawn(process.execPath, [join(TOOLS, 'net-relay.mjs'), String(PORT)], { stdio: 'pipe' });
  try {
    await new Promise((res, rej) => { relay.stdout.once('data', res); relay.once('exit', rej); });
    // [guard] a request target URL cannot parse threw in the handler and ended the relay with every room in it
    await new Promise(res => { const s = connect(PORT, '127.0.0.1', () => s.write('GET //[ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')); s.on('close', res); s.on('error', res); });
    await wait(100);
    check('[guard] one bad request does not end the relay', relay.exitCode === null);
    const { webSocket } = await import(pathToFileURL(join(ENGINE, 'modules/net/transports.js')).href);
    // [guard] a guest whose side sent FIN with no close frame stayed in the room: the raw socket half closes and keeps reading
    {
      const raw = (path, on) => new Promise(res => { const s = connect({ port: PORT, host: '127.0.0.1', allowHalfOpen: true }, () => { s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`); res(s); }); s.on('data', on); s.on('error', () => {}); });
      let heard = '';
      const host = await raw('/half?host=1', d => heard += d.toString('latin1'));
      await wait(150);
      const guest = await raw('/half', () => {});
      await wait(200);
      guest.end();
      await wait(300);
      check('[guard] a half-closed guest leaves: the host hears it', /"join":1/.test(heard) && /"leave":1/.test(heard), heard.slice(-120));
      // [guard] a connection the relay closed only half closes, and what the other side still wrote went on to the host under the peer's id
      const text = o => { const b = Buffer.from(JSON.stringify(o)); return Buffer.concat([Buffer.from([0x81, 0x80 | b.length, 0, 0, 0, 0]), b]); };   // a zero mask leaves the bytes as they are
      let hello = '';
      const old = await raw('/half', d => hello += d.toString('latin1'));
      await wait(200);
      const fresh = await raw(`/half?key=${/"key":"(\w+)"/.exec(hello)?.[1]}`, () => {});
      await wait(200);
      old.write(text({ msg: 'stale' })); fresh.write(text({ msg: 'current' }));
      await wait(200);
      check('[guard] the newer connection of a key speaks, the replaced one no longer reaches the host', heard.includes('current') && !heard.includes('stale'), heard.slice(-120));
      old.destroy(); fresh.destroy(); host.destroy(); guest.destroy();
    }
    const url = `ws://localhost:${PORT}/test-room`, log = [];
    const H = webSocket(url, { host: true });
    H.on('join', id => { log.push('join ' + id); H.send({ big: 'x'.repeat(70000) }, id); });
    H.on('leave', id => log.push('leave ' + id));
    H.on('message', (m, from) => log.push(`from ${from}: ${m.name}`));
    await wait(200);
    const C = webSocket(url);
    let big = 0;
    C.on('open', () => C.send({ t: 'op', name: 'chest.take', from: 99 }));
    C.on('message', m => { big = m.big?.length ?? big; });
    await wait(400);
    const key = C.key, id = C.id;
    C.close(); await wait(300);
    const C2 = webSocket(url, { key });
    await wait(400);
    check('host hears join and the guest message, stamped by the relay', log.includes('join 1') && log.includes('from 1: chest.take'), log.join(' | '));
    check('a 70 KB message arrives whole (extended frame length)', big === 70000, big);
    check('host hears leave', log.includes('leave 1'), log.join(' | '));
    check('reconnect with the key gets the same peer id', id === 1 && C2.id === 1 && log.filter(x => x === 'join 1').length === 2, `${id} ${C2.id}`);
    // a reconnecting guest whose host closes the room stops: the relay says closed, and retrying an empty room would go on forever
    const C3 = webSocket(url, { reconnect: true });
    let closes = 0;
    C3.on('close', () => closes++);
    await wait(300);
    H.close(); C2.close();
    await wait(1800);   // retries would come at 0.5 s and 1.5 s
    check('a reconnect: true guest stops after the host closed the room (one close, no retries)', closes === 1, `closes ${closes}`);
    C3.close();
    await wait(100);
    // guests knocking on names nobody hosts must not leave rooms behind (memory that grows with every random name)
    for (let i = 0; i < 5; i++) webSocket(`ws://localhost:${PORT}/nobody-${i}`);
    await wait(400);
    const status = await (await fetch(`http://localhost:${PORT}/`)).text();
    check('guests on empty rooms and a closed room leave no room entries', /\(0 room\(s\) open\)/.test(status), status);
    check('one message split into many frames is capped as a whole (relay closes the socket)', await fragmentFlood(PORT), 'socket stayed open');
  } finally { relay.kill(); }
  await limitsAndToken({ check });
}

/** Handshake by hand: resolves the first answer line ('HTTP/1.1 101 ...' / '401 ...') or 'closed' when the relay hung up without one */
const handshake = (port, path) => new Promise(res => {
  const s = connect(port, '127.0.0.1');
  const t = setTimeout(() => { s.destroy(); res('timeout'); }, 2000);
  s.on('data', d => { clearTimeout(t); res({ line: String(d).split('\r\n')[0], socket: s }); });
  s.on('close', () => { clearTimeout(t); res('closed'); });
  s.on('error', () => {});
  s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
});

/** A relay started with THREEDOG_RELAY_TOKEN: missing / wrong token refused, right one through; and the per-address connection cap (32) refuses the 33rd */
async function limitsAndToken({ check }) {
  const port = PORT + 1;
  const relay = spawn(process.execPath, [join(TOOLS, 'net-relay.mjs'), String(port)], { stdio: 'pipe', env: { ...process.env, THREEDOG_RELAY_TOKEN: 'secret-token-1' } });
  const open = [];
  try {
    await new Promise((res, rej) => { relay.stdout.once('data', res); relay.once('exit', rej); });
    const none = await handshake(port, '/t?host=1'), bad = await handshake(port, '/t?host=1&token=wrong'), short = await handshake(port, '/t?host=1&token=secret');
    check('token set: a connection without the token gets 401 and no handshake', /401/.test(none.line), JSON.stringify(none.line ?? none));
    check('token set: a wrong token (also a prefix of the right one) gets 401', /401/.test(bad.line) && /401/.test(short.line), `${bad.line} ${short.line}`);
    const { webSocket } = await import(pathToFileURL(join(ENGINE, 'modules/net/transports.js')).href);
    const H = webSocket(`ws://localhost:${port}/t?token=secret-token-1`, { host: true });
    let id = null; const C = webSocket(`ws://localhost:${port}/t?token=secret-token-1`);
    C.on('open', () => { id = C.id; });
    await wait(500);
    check('token set: the right token (in the url) reaches the room as host and guest', id === 1, String(id));
    H.close(); C.close();
    // the cap: 32 sockets from this address fit (the sockets above are gone), the 33rd is closed before any answer
    const held = [];
    for (let i = 0; i < 32; i++) held.push(await handshake(port, `/cap${i}?host=1&token=secret-token-1`));
    open.push(...held.map(h => h.socket));
    const extra = await handshake(port, '/cap-extra?host=1&token=secret-token-1');
    check('connection cap: 32 from one address are served, the 33rd is closed', held.every(h => /101/.test(h.line)) && extra === 'closed', `${held.filter(h => /101/.test(h.line)).length} served, extra: ${extra.line ?? extra}`);
  } finally { for (const s of open) s.destroy(); relay.kill(); }
  // without the variable the relay is open as before (the local default flow)
  const plain = spawn(process.execPath, [join(TOOLS, 'net-relay.mjs'), String(port)], { stdio: 'pipe' });
  try {
    await new Promise((res, rej) => { plain.stdout.once('data', res); plain.once('exit', rej); });
    const r = await handshake(port, '/t?host=1');
    check('no token configured: a connection without a token is accepted', /101/.test(r.line), JSON.stringify(r.line ?? r));
    r.socket?.destroy();
  } finally { plain.kill(); }
}

/** Raw client: handshake, then 1.5 MB of continuation frames of 64 KB each (every frame under the 1 MB cap); resolves true when the relay hangs up */
async function fragmentFlood(port) {
  const { connect } = await import('node:net');
  return new Promise(res => {
    const s = connect(port, '127.0.0.1');
    const t = setTimeout(() => { s.destroy(); res(false); }, 3000);
    s.on('close', () => { clearTimeout(t); res(true); });
    s.on('error', () => {});
    s.once('data', () => {
      const chunk = Buffer.alloc(65536, 0x20);
      for (let i = 0; i < 24 && !s.destroyed; i++) {
        const head = Buffer.from([i ? 0x00 : 0x01, 0x80 | 127, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);   // FIN 0, text/continuation, masked, 64-bit length
        head.writeBigUInt64BE(BigInt(chunk.length), 2);   // mask key stays 0, so the payload is sent as is
        s.write(Buffer.concat([head, chunk]));
      }
    });
    s.write(`GET /flood?host HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}
