// [guard] On a machine where ::1 refuses connections (seen with a TUN proxy / security suite running), vite's default 'localhost' bound ::1 only:
// every bridge command failed, and the message said the server was busy. So the preset binds 127.0.0.1, and only a ping that timed out is called busy.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gameConfig } from '../vite/gameConfig.js';
import { probe, diagnose } from '../threedog/diagnose.mjs';

export const name = '[guard] dev server on 127.0.0.1; a refused connection is not reported as busy';

export async function run({ check }) {
  const dir = mkdtempSync(join(tmpdir(), 'td-loopback-'));
  const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const record = port => writeFileSync(join(dir, '.threedog', 'dev.json'), JSON.stringify({ port, token: 't', pid: process.pid }));
  try {
    const cfg = gameConfig(dir);
    check('the preset binds the dev server to 127.0.0.1', cfg.server?.host === '127.0.0.1', JSON.stringify(cfg.server));
    mkdirSync(join(dir, '.threedog'));

    const gone = createServer(), dead = await listen(gone);
    await new Promise(r => gone.close(r));
    record(dead);
    const refused = await diagnose(dir, new Error('x'), await probe(dir));
    check('nothing accepts the port: the message says it could not connect, with the system code', refused?.kind === 'unreachable' && /(E[A-Z]+)/.test(refused.text) && !/probably busy/.test(refused.text), JSON.stringify(refused));

    let body = '<html>preview</html>';
    const web = createServer((_req, res) => res.end(body));
    record(await listen(web));
    try {
      check('a reused port serving HTML is not a ready bridge', (await probe(dir)).state === 'missing');
      body = '{"ok":true,"value":{"live":false,"headless":false}}';
      check('a ready bridge need not have an attached page', (await probe(dir)).state === 'ok');
    } finally { web.closeAllConnections(); web.close(); }

    const slow = createServer(() => {}), held = await listen(slow);   // accepts and never answers
    record(held);
    const busy = await diagnose(dir, new Error('x'), await probe(dir));
    slow.closeAllConnections(); slow.close();
    check('connected but no answer in time: still reported as busy', busy?.kind === 'busy', JSON.stringify(busy));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
