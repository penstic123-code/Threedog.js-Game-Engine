// The shipped pack of generated outputs (core/gen/pack.js): region files written by `threedog bake --gen` and read back through ranged fetches; the `auto` ship rule; which kinds a
// changed generator makes the bake write again (the fingerprint of a kind's keys); far stand-ins simplified for the pack.
import { packKind, PackReader, autoShip, fingerprint, regionOf } from 'threedog/gen-pack';
import { encodeBin } from 'threedog/gen-store';
import { buildPack, simplifyProxyOut } from '../lib/genPack.mjs';
import { createRequire } from 'node:module';

export const name = 'gen pack: region files round-trip through ranged reads, the auto rule picks by cost per byte, a kind\'s fingerprint moves only with its own keys, stand-ins are simplified';

/** A static file server in a Map: GET with an optional Range header, answering 206 as a file server does, or 200 with the whole file when `noRange` */
function server(files, { noRange = false, down = 0 } = {}) {
  const log = [];
  const fetch = async (url, init = {}) => {
    if (fetch.down > 0) { fetch.down--; log.push('503 ' + url); return new Response('', { status: 503 }); }
    const f = files.get(url.replace(/^.*gen\/pack\//, ''));
    if (!f) return new Response('', { status: 404 });
    const m = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range ?? '');
    log.push(m ? `${url} ${m[1]}-${m[2]}` : url);
    if (!m || noRange) return new Response(f, { status: 200 });
    return new Response(f.slice(+m[1], +m[2] + 1), { status: 206 });
  };
  fetch.down = down;
  return { fetch, log };
}
const rec = (key, cell, n, extra = {}) => ({ key, cell, outHash: 'h' + key, bytes: n, ms: 3, data: n ? new Uint8Array(n).fill(key.length).buffer : null, ...extra });

export async function run({ check }) {
  // region files
  const records = [rec('k1', [0, 0], 24), rec('k2', [3, 15], 16), rec('k3', [16, 0], 8), rec('k4', [-1, 0], 0)];
  const { files, regions } = packKind('lots', records);
  check('one file per region: cells 0..15 together, 16 and -1 apart', Object.keys(regions).sort().join(' ') === '-1,0 0,0 1,0', Object.keys(regions).join());
  check('a cell\'s region id is its floor division', regionOf([-1, 15]) === '-1,0' && regionOf([16, -17]) === '1,-2' && regionOf(null) === '*');
  const served = new Map([...files].map(([n, b]) => [n, b]));
  const index = { v: 1, kinds: { lots: { ship: 'pack', prints: fingerprint(records), regions } } };
  const s = server(served), got = [];
  const reader = new PackReader(s.fetch, '/gen/pack/', index, e => got.push(...Object.keys(e)));
  const r0 = reader.region('lots', [2, 2]);
  check('a region not read yet is a promise, read by one ranged request for its header', r0 instanceof Promise && (await r0, s.log.length === 1 && /bytes|\d+-\d+/.test(s.log[0])), s.log.join(' | '));
  check('its records reached the store callback, the ones of other regions did not', got.sort().join() === 'k1,k2', got.join());
  check('the same region again is already there (no promise, no request)', reader.region('lots', [5, 5]) === undefined && s.log.length === 1);
  check('a kind or region that is not packed is nothing', reader.region('houses', [0, 0]) === undefined && reader.region('lots', [99, 99]) === undefined);
  check('a blob is read by its own range and is the bytes written', new Uint8Array(await reader.blob('hk1')).join() === new Uint8Array(24).fill(2).join() && reader.has('hk2') && !reader.has('hk3'));
  check('a record without bytes has no blob', !reader.has('hk4'));
  const plain = server(served, { noRange: true }), r2 = new PackReader(plain.fetch, '/gen/pack/', index, () => {});
  await r2.region('lots', [0, 0]);
  check('a server that ignores Range (answers 200) still gives the same bytes', new Uint8Array(await r2.blob('hk2')).join() === new Uint8Array(16).fill(2).join());
  await r2.blob('hk1');
  check('without Range the file is downloaded once and every later read is cut from it', plain.log.length === 1 && r2.stats.bytes === served.get(regions['0,0'][0]).byteLength, plain.log.join(' | '));

  // a failed request (5xx) is asked again later, a bounded number of times; a missing file (404) is not
  const flaky = server(served, { down: 1 }), fr = new PackReader(flaky.fetch, '/gen/pack/', index, () => {}), file00 = regions['0,0'][0];
  await fr.region('lots', [0, 0]);
  check('a 503 does not mark the region read: the next read waits, then asks again', fr.region('lots', [0, 0]) === undefined && fr.stats.failed === 1 && !fr.has('hk1'), JSON.stringify(fr.stats));
  fr._fails.get(file00).at = 0;   // the retry wait is over
  await fr.region('lots', [0, 0]);
  check('the retry reads the region', fr.has('hk1') && fr.stats.regions === 1 && fr.region('lots', [0, 0]) === undefined, flaky.log.join(' | '));
  const dead = server(served, { down: 99 }), dr = new PackReader(dead.fetch, '/gen/pack/', index, () => {});
  for (let i = 0; i < 10; i++) { await dr.region('lots', [0, 0]); dr._fails.get(file00) && (dr._fails.get(file00).at = 0); }
  check('a file that keeps failing is given up after a few tries (no request after that)', dr.stats.failed === 4 && dead.log.length === 4 && dr.region('lots', [0, 0]) === undefined, dead.log.length + ' requests');
  let asked = 0;
  const gone = server(new Map()), gr = new PackReader((u, i) => (asked++, gone.fetch(u, i)), '/gen/pack/', index, () => {});
  await gr.region('lots', [0, 0]);
  check('a missing file (404) counts as bad and is not asked again', gr.stats.bad === 1 && gr.region('lots', [0, 0]) === undefined && asked === 1, `${asked} requests`);
  const g = packKind('roads', [rec('r1', null, 40)]);
  check('a kind without cells is one file with region id *', Object.keys(g.regions).join() === '*');

  // the auto rule: global kinds and dear-and-small kinds go in the pack, cheap or huge ones are made on the player's machine
  check('auto: a global kind within the limit is packed even when cheap', autoShip({ global: true, count: 1, bytes: 40_000, ms: 1 }) === 'pack');
  check('auto: a kind that takes long per KB and is small in all is packed', autoShip({ global: false, count: 100, bytes: 2_000_000, ms: 4000 }) === 'pack');
  check('auto: a cheap-per-byte kind (houses of a town) is generated', autoShip({ global: false, count: 100, bytes: 20_000_000, ms: 1400 }) === 'generate');
  check('auto: a dear kind whose total is over the pack limit is generated', autoShip({ global: false, count: 100000, bytes: 900_000_000, ms: 9e6 }) === 'generate');

  // fingerprint: only a kind's own keys
  const f0 = fingerprint(records), f1 = fingerprint([...records].reverse());
  check('the fingerprint does not depend on the order of the records', f0 === f1);
  check('a different key set (a generator changed) is another fingerprint', fingerprint([rec('k9', [0, 0], 24), ...records.slice(1)]) !== f0);

  // stand-ins: simplified with the meshoptimizer functions, then the output hashes again
  const { MeshoptSimplifier } = createRequire(import.meta.url)('meshoptimizer');
  await MeshoptSimplifier.ready;
  const N = 17, position = new Float32Array(N * N * 3), uv = new Float32Array(N * N * 2), index2 = [];   // a flat grid: simplifies to a few triangles
  for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) { position.set([x, 0, z], (z * N + x) * 3); uv.set([x / N, z / N], (z * N + x) * 2); }
  for (let z = 0; z < N - 1; z++) for (let x = 0; x < N - 1; x++) { const a = z * N + x; index2.push(a, a + N, a + 1, a + 1, a + N, a + N + 1); }
  const out = { meshes: [{ material: 'plaster', position, uv, index: new Uint32Array(index2) }] };
  const data = encodeBin(out), bake = (proxy, old) => buildPack({
    records: [{ kind: 'wall', key: 'grid', cell: [0, 0], target: true, data, bytes: data.byteLength, ms: 3, outHash: 'grid' }],
    kinds: { wall: { ship: 'pack', proxy } }, S: MeshoptSimplifier, old: old?.index,
  });
  for (const mode of [true, false]) {
    const baked = bake(mode);
    check('proxy mode ' + mode + ' reuses only an equivalent pack', bake(mode, baked).keep.includes('wall') && bake(!mode, baked).write.size > 0);
  }
  const small = simplifyProxyOut(MeshoptSimplifier, out);
  check('a stand-in has fewer triangles and fewer vertices after, with its uv kept in step', small.out.meshes[0].index.length < index2.length / 3 && small.out.meshes[0].uv.length / 2 === small.out.meshes[0].position.length / 3, JSON.stringify([index2.length, small.out.meshes[0].index.length]));
  check('and a new output hash', small.outHash && small.outHash !== undefined && /^[0-9a-f]{16}$/.test(small.outHash));
}
