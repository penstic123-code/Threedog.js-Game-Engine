// The dev server half of the generator hot swap (vite-threedog-cache.js threedogGen): saving a generator file, or a helper one imports, sends 'threedog:gen' { url, files } to the page
// instead of reloading it, and the url is the virtual module built again with the changed modules stamped ?t= (so the page and the gen worker import the new code, the unchanged
// kinds the cached modules). A save that changes no kind's code hash sends nothing. Runs in Node with a real vite dev server over a temp game (no browser).
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, viteOptions } from '../paths.mjs';

export const name = 'gen hot (server): a changed generator or helper file sends the rebuilt virtual module to the page, no reload; a file no kind imports sends nothing';

/** what vite's middleware does to a /@id/ url before it asks the plugins */
const unwrap = u => u.replace('/@id/', '').replace('__x00__', String.fromCharCode(0));
const until = async (cond, ms = 6000) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise(r => setTimeout(r, 25)); return cond(); };

export async function run({ check }) {
  const dir = mkdtempSync(join(ROOT, 'zz-gen-hot-'));
  let server = null;   // not under .threedog: the hash of a kind follows the files it imports, and that folder is skipped when files are traced
  try {
    writeFileSync(join(dir, 'index.html'), '<!doctype html><script type="module" src="./main.js"></script>\n');
    writeFileSync(join(dir, 'main.js'), "import gens from 'virtual:threedog-gen';\nconsole.log(Object.keys(gens));\n");
    mkdirSync(join(dir, 'picture/gen'), { recursive: true });
    writeFileSync(join(dir, 'picture/gen/streets.js'), "export const streetTag = () => 'one';\n");
    writeFileSync(join(dir, 'picture/gen/district.js'), "import { streetTag } from './streets.js';\nexport default { name: 'district', cell: 64, run: ctx => ({ tag: streetTag(), x0: ctx.cell.x0 }) };\n");
    writeFileSync(join(dir, 'picture/gen/other.js'), "export default { name: 'other', run: () => ({ v: 1 }) };\n");
    writeFileSync(join(dir, 'elsewhere.js'), 'export const x = 1;\n');
    const { createServer } = await import('vite');
    server = await createServer(await viteOptions(dir, { logLevel: 'silent', server: { port: 0, host: '127.0.0.1' }, optimizeDeps: { noDiscovery: true } }));
    await server.listen();
    const sent = [], send = server.ws.send.bind(server.ws);
    server.ws.send = (...a) => { sent.push(a[0]); return send(...a); };
    const gens = () => sent.filter(m => m.event === 'threedog:gen'), reloads = () => sent.filter(m => m.type === 'full-reload');
    const client = server.environments.client;
    // the page loads the virtual module (and so the kinds and the helper) once: that is what puts them in the module graph
    const first = await client.transformRequest(unwrap('/@id/__x00__virtual:threedog-gen'));
    check('the virtual module lists the kinds', /district\.js/.test(first.code) && /other\.js/.test(first.code), first.code.slice(0, 200));
    const hashes = code => code.match(/"[0-9a-f]{16}"/g) ?? [];

    // 1. the helper a kind imports changes
    writeFileSync(join(dir, 'picture/gen/streets.js'), "export const streetTag = () => 'two';\n");
    check('the server sends threedog:gen for a changed helper', await until(() => gens().length >= 1), JSON.stringify(sent).slice(0, 700));
    const msg = gens()[0]?.data;
    check('the message names the kind file whose code changed and a url with a timestamp', msg?.files?.some(f => /district\.js$/.test(f)) && /\?t=\d+$/.test(msg.url), JSON.stringify(msg));
    check('the page is not reloaded', reloads().length === 0, JSON.stringify(reloads()));
    const url = new URL(msg.url, 'http://x').pathname + new URL(msg.url, 'http://x').search;
    const fresh = await client.transformRequest(unwrap(url));
    check('the rebuilt virtual module imports the changed kind with a timestamp and the unchanged one without', /district\.js\?t=\d+/.test(fresh.code) && !/other\.js\?t=/.test(fresh.code), fresh.code.slice(0, 400));
    check('the district code hash is new, the other kind code hash is the same', hashes(first.code)[0] !== hashes(fresh.code)[0] && hashes(first.code)[1] === hashes(fresh.code)[1], hashes(first.code) + ' vs ' + hashes(fresh.code));

    // 2. a file no kind imports, and a save that changes nothing
    const n = gens().length;
    writeFileSync(join(dir, 'elsewhere.js'), 'export const x = 2;\n');
    writeFileSync(join(dir, 'picture/gen/other.js'), "export default { name: 'other', run: () => ({ v: 1 }) };\n");   // same text: same hash
    await new Promise(r => setTimeout(r, 700));
    check('a file no kind imports, and a rewrite with the same text, send no swap', gens().length === n, String(gens().length));

    // 3. the second kind changes: a second message
    appendFileSync(join(dir, 'picture/gen/other.js'), '// edited\n');
    check('another kind\'s change sends its own message', await until(() => gens().length === n + 1) && /other\.js$/.test(gens()[n].data.files.join()), JSON.stringify(gens().map(m => m.data.files)));
  } finally { await server?.close(); rmSync(dir, { recursive: true, force: true }); }
}
