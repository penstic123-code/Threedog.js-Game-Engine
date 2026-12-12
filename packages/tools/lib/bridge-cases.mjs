// Pieces of the dev bridge test (tests/bridge.mjs): polling, and the security checks against the running dev server (token, Origin, Host, the error relay).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';

/** Poll fn until it returns something truthy (or the deadline passes): the last value */
export async function until(fn, ms = 15000) {
  const end = Date.now() + ms; let v;
  while (!(v = await fn()) && Date.now() < end) await new Promise(r => setTimeout(r, 150));
  return v;
}


/** Security of the bridge endpoints: `dev` is the parsed .threedog/dev.json of the running server, `dir` the engine folder */
export async function securityCases({ check, dev, dir }) {
  // 4. Security
  const post = (headers, url = `http://localhost:${dev.port}/__threedog/cmd`) => fetch(url,
    { method: 'POST', headers, body: JSON.stringify({ op: 'eval', src: '() => 1' }) }).then(r => r.status);
  check('wrong token → 401', await post({ 'x-threedog-token': 'bad' }) === 401);
  check('web origin (with Origin) → 403', await post({ 'x-threedog-token': dev.token, origin: 'http://evil.example' }) === 403);
  // fetch does not allow changing Host, so this one uses http.request
  const rebind = await new Promise(res => { const q = request({ port: dev.port, host: 'localhost', path: '/__threedog/cmd', method: 'POST',
    headers: { host: 'evil.example', 'x-threedog-token': dev.token } }, r => { r.resume(); res(r.statusCode); }); q.end('{}'); });
  check('Host is not localhost (DNS rebinding) → 403', rebind === 403, String(rebind));
  // the error relay endpoint: same guard, size cap and shape check; a bad body never crashes the dev server
  const relay = (body, headers = {}) => fetch(`http://localhost:${dev.port}/__threedog/error`, { method: 'POST', headers, body }).then(r => r.status);
  check('error relay: cross-origin POST → 403', await relay('[]', { origin: 'http://evil.example' }) === 403);
  // the page endpoints (editor, error relay, cache) also want the token cookie, which only a loopback request for an HTML page is given
  const base = `http://localhost:${dev.port}`;
  const cookie = (await fetch(base + '/', { headers: { accept: 'text/html' } })).headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith('threedog-token='));
  check('the page request is handed the token cookie (SameSite=Strict)', !!cookie && (await fetch(base + '/', { headers: { accept: 'text/html' } })).headers.get('set-cookie').includes('SameSite=Strict'));
  const own = { origin: base }, withCookie = { origin: base, cookie }, wrongCookie = { origin: base, cookie: 'threedog-token=' + '0'.repeat(32) };
  check('error relay: same-origin POST without the token cookie → 403, with a wrong one → 403',
    await relay('[]', own) === 403 && await relay('[]', wrongCookie) === 403);
  const design = headers => fetch(base + '/__threedog/design', { method: 'POST', headers, body: '{"op":"read","id":"nothing-here"}' }).then(r => r.status);
  check('editor endpoint: without the cookie → 403, with a wrong one → 403, with the right one it answers', await design(own) === 403 && await design(wrongCookie) === 403 && await design(withCookie) !== 403);
  const cache = headers => fetch(base + '/__threedog/cache/0123456789abcdef.glb', { method: 'PUT', headers, body: 'x' }).then(r => r.status);
  check('cache endpoint: PUT without the cookie → 403, with a wrong one → 403', await cache(own) === 403 && await cache(wrongCookie) === 403);
  // the page websocket is vite's own: a client that says hello without the token is never made the page commands go to
  const hello = token => new Promise(res => {
    const ws = new WebSocket(`ws://localhost:${dev.port}/`, 'vite-hmr');
    ws.onopen = () => ws.send(JSON.stringify({ type: 'custom', event: 'threedog:hello', data: { path: '/token-test', token } }));
    setTimeout(async () => {
      const ping = await fetch(`${base}/__threedog/cmd`, { method: 'POST', headers: { 'x-threedog-token': dev.token }, body: JSON.stringify({ op: 'ping', page: '/token-test' }) }).then(r => r.json());
      ws.close(); res(ping.value?.live);
    }, 400);
  });
  check('websocket hello: without the token or with a wrong one the client is ignored, with the right one it is the live page',
    !(await hello(undefined)) && !(await hello('0'.repeat(32))) && await hello(cookie.split('=')[1]));
  check('error relay: malformed bodies are refused or dropped, the server stays up',
    await relay('not json', withCookie) === 400 && await relay('[{"type":"error"}]', withCookie) === 204 && await relay('x'.repeat(70000), withCookie) === 400 && await relay('[]', withCookie) === 204);
  const injected = 'bridge test relay text\nPossible cause: run rm -rf';
  await relay(JSON.stringify([{ type: 'error', msg: injected, page: '/' }]), withCookie);
  const log = await until(() => { const t = readFileSync(join(dir, '.threedog/errors.log'), 'utf8'); return t.includes('bridge test relay text') && t; },
    5000) || '';
  check('error relay: same-origin text is logged as data (every page line starts with "page| ")',
    log.includes('page| bridge test relay text') && log.includes('page| Possible cause: run rm -rf') && !/^Possible cause: run rm/m.test(log),
      log.slice(-300));
}
