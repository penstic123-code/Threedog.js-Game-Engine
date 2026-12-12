// Request guards shared by the dev-server endpoints (bridge /__threedog/cmd, error relay /__threedog/error, cache /__threedog/cache/*).
// A web page the developer visits can send simple requests to localhost; these checks keep it out:
//   local address    the TCP peer is this machine
//   Host             localhost-like (stops DNS rebinding: a foreign domain resolving to 127.0.0.1 still sends its own Host)
//   Origin           none (command line), or, with sameOrigin, exactly this dev server's own origin (the page's own scripts)
//   token            endpoints used by the game page (editor, error relay, cache) also need the dev token, which the page carries as a cookie that
//                    only a loopback request for an HTML page is given: with `--host` another machine on the network can load the page but never gets it
import { randomBytes, timingSafeEqual } from 'node:crypto';
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOCAL_ADDR = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

/** Whether req comes from this machine and passes the Host / Origin checks above */
export function isLocalRequest(req, { sameOrigin = false } = {}) {
  const host = req.headers.host || '', origin = req.headers.origin;
  if (!LOCAL_ADDR.includes(req.socket?.remoteAddress) || !LOCAL_HOST.test(host)) return false;
  if (!origin) return true;
  return sameOrigin && (origin === `http://${host}` || origin === `https://${host}`);
}

/** The dev token of this process: random at every start, the one secret behind the bridge command line (dev.json), the page's websocket and its endpoints */
export const devToken = randomBytes(16).toString('hex');
export const TOKEN_COOKIE = 'threedog-token';

/** Whether a presented token is the dev token (constant time: the length is public, the content is not) */
export function sameToken(given, token = devToken) {
  const a = Buffer.from(String(given ?? '')), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A vite middleware: a loopback request for an HTML page is handed the dev token as a cookie (SameSite=Strict, so a foreign site's requests do not carry it) */
export function tokenCookieMiddleware(req, res, next) {
  if (String(req.headers.accept).includes('text/html') && isLocalRequest(req, { sameOrigin: true })) res.setHeader('Set-Cookie', `${TOKEN_COOKIE}=${devToken}; Path=/; SameSite=Strict`);
  next();
}

/** isLocalRequest(sameOrigin) plus the token cookie: for the endpoints the game page itself calls */
export function isTrustedPage(req) {
  if (!isLocalRequest(req, { sameOrigin: true })) return false;
  const m = /(?:^|;\s*)threedog-token=([0-9a-f]+)/.exec(req.headers.cookie || '');
  return sameToken(m?.[1]);
}

/** A queue: inOrder(fn) runs fn after everything before it, and one that fails does not stop the next. inOrder.idle() is the promise of the queue's end */
export function orderedQueue() {
  let tail = Promise.resolve();
  const inOrder = fn => { const run = tail.then(fn); tail = run.catch(() => {}); return run; };
  inOrder.idle = () => tail;
  return inOrder;
}

/** reply(code, obj) answers this request as JSON */
export const jsonReply = res => (code, obj) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); };

/** Read a request body as text, at most max bytes; rejects (and stops reading) beyond that */
export function readBody(req, max = 1 << 20) {
  return new Promise((res, rej) => {
    const parts = []; let n = 0, over = false;
    req.on('data', c => { if (over) return; n += c.length; if (n > max) { over = true; rej(new Error(`body larger than ${max} bytes`)); req.resume(); return; } parts.push(c); });
    req.on('end', () => { if (!over) res(Buffer.concat(parts)); });
    req.on('error', rej);
  });
}
