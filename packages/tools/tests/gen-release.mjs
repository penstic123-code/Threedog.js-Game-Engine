// A real built game, served as static files (vite preview, no dev server): the second entry makes nothing, and a changed generator makes only its own kind again.
// The game is a small fixture with four kinds: roads (global, ships 'pack'), lots (cells, reads roads, 'pack'), trees (cells, 'pack') and houses (cells, reads lots, made on the player's machine).
// Flow: build, `bake --gen` against that build (gen-pack.mjs), build again with public/gen/pack in it. Entry 1 (a fresh browser profile): pack kinds come from the pack, houses are made and go
// to the player-machine cache (Cache Storage). Entry 2 (same profile): nothing is made. Then trees.js changes and the game is built again (the pack is the old one): only trees are made.
// A bake after that rewrites only the trees files, and entry 4 makes nothing again.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../paths.mjs';
import { withBrowser, buildAndPreview } from '../browser.mjs';
import { bakeGenPack } from '../lib/genPack.mjs';

export const name = 'gen release: a built game served statically makes nothing on its second entry (pack + player-machine cache), and a changed generator is made again alone';

const KINDS = {
  'roads.js': "export default { name: 'roads', ship: 'pack', run(ctx) { const r = ctx.rng; return { xs: Float32Array.from({ length: 64 }, (_, i) => i * 8 + r()) }; } };\n",
  'lots.js': "export default { name: 'lots', cell: 32, ship: 'pack', pack: { cells: [0, 0, 2, 2] }, inputs: { roads: 'roads' }, run(ctx) { const r = ctx.rng; return { n: ctx.in.roads.xs.length, v: Float32Array.from({ length: 200 }, () => r()) }; } };\n",
  'houses.js': "export default { name: 'houses', cell: 32, ship: 'generate', inputs: { lots: 'lots' }, run(ctx) { const r = ctx.rng; return { v: Float32Array.from({ length: 3000 }, () => r() + ctx.in.lots.n) }; } };\n",
  'trees.js': v => `export default { name: 'trees', cell: 32, ship: 'pack', pack: { cells: [0, 0, 2, 2] }, run(ctx) { const r = ctx.rng; return { v: Float32Array.from({ length: 300 }, () => r() * ${v}) }; } };\n`,
};
const MAIN = `import gens from 'virtual:threedog-gen';
import { createEngine, gen } from 'threedog';
const E = createEngine({ canvas: document.getElementById('view'), headless: false, ui: { loading: false }, urlState: false, pauseOnBlur: false, saveKey: 'gen-release' });
E.use(gen({ seed: 3 }));
E.assets.store.cacheMinMs = 0;   // the fixture's instances are all cheap: keep every one in the player-machine cache
E.gen.add(gens);
window.walk = async () => {
  await E.gen.get('roads');
  for (let z = 0; z < 2; z++) for (let x = 0; x < 2; x++) for (const k of ['lots', 'houses', 'trees']) await E.gen.get(k, [x, z]);
  await E.assets.store.flush(); await E.assets.store.local?.flush();
  const d = E.gen.describe();
  return { runs: d.runs, byKind: Object.fromEntries(Object.entries(d.byKind).map(([k, v]) => [k, v.runs])), pack: d.pack, hasLocal: !!E.assets.store.local };
};
window.ready = true;
`;

export async function run({ check }) {
  mkdirSync(join(ROOT, '.threedog'), { recursive: true });
  const dir = mkdtempSync(join(ROOT, '.threedog', 'gen-release-'));
  mkdirSync(join(dir, 'picture/gen'), { recursive: true });
  const put = (f, s) => writeFileSync(join(dir, f), s);
  put('index.html', '<!doctype html><html><body><canvas id="view"></canvas><script type="module" src="/main.js"></script></body></html>\n');
  put('main.js', MAIN);
  for (const [f, s] of Object.entries(KINDS)) put('picture/gen/' + f, typeof s === 'function' ? s(1) : s);
  const packDir = join(dir, 'public/gen/pack'), errors = [];
  try {
    // 1. the build without a pack, and the bake against it
    await withBrowser(async ({ base, launch }) => {
      const page = await (await launch()).newPage();
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(base + '/');
      await bakeGenPack(page, packDir, { root: ROOT });
    }, { server: () => buildAndPreview(dir, { kind: 'gen-release' }) });
    const idx = JSON.parse(readFileSync(join(packDir, 'index.json'), 'utf8'));
    check('the bake wrote the kinds that ship (roads, lots, trees) and houses only as the record of what lots read', ['roads', 'lots', 'trees'].every(k => idx.kinds[k]?.ship === 'pack') && !idx.kinds.houses, JSON.stringify(Object.keys(idx.kinds)));

    // 2. the build with the pack, entered three times in one browser profile (Cache Storage stays between pages)
    const entries = [];
    const enter = async ctx => {
      const page = await ctx.newPage();
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(ctx.__base + '/');
      await page.waitForFunction(() => window.ready);
      const r = await page.evaluate(() => window.walk());
      await page.close();
      return r;
    };
    // vite preview has to stay up while the pages load: one server per phase
    await withBrowser(async ({ base, launch }) => {
      const ctx = await (await launch()).newContext(); ctx.__base = base;
      entries.push(await enter(ctx), await enter(ctx));
    }, { server: () => buildAndPreview(dir, { kind: 'gen-release' }) });
    const first = entries[0];
    check('entry 1: roads, lots and trees come from the pack (0 made), houses are made once per cell', first.byKind.roads === 0 && first.byKind.lots === 0 && first.byKind.trees === 0 && first.byKind.houses === 4, JSON.stringify(first));
    check('entry 1 read the pack and the cache is the host\'s', first.pack?.regions > 0 && first.pack.blobs > 0 && first.hasLocal, JSON.stringify(first));
    check('entry 2 (the same profile) makes nothing', entries[1].runs === 0, JSON.stringify(entries[1]));

    // 3. trees.js changes: built again with the old pack and the same profile's cache -> only trees are made
    put('picture/gen/trees.js', KINDS['trees.js'](2));
    let fourth, rebaked;
    await withBrowser(async ({ base, launch }) => {
      const ctx = await (await launch()).newContext(); ctx.__base = base;
      entries.length = 0;
      entries.push(await enter(ctx), await enter(ctx));
    }, { server: () => buildAndPreview(dir, { kind: 'gen-release' }) });
    const third = entries[0];
    check('after trees.js changed (old pack): only trees are made again, 4 cells', third.byKind.trees === 4 && third.byKind.roads === 0 && third.byKind.lots === 0, JSON.stringify(third));

    // 4. the bake again writes only what changed, then nothing is made
    await withBrowser(async ({ base, launch }) => {
      const page = await (await launch()).newPage();
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(base + '/');
      rebaked = await bakeGenPack(page, packDir, { root: ROOT });
    }, { server: () => buildAndPreview(dir, { kind: 'gen-release' }) });
    check('the second bake keeps roads and lots and writes only the trees files', rebaked.kept.sort().join() === 'lots,roads' && rebaked.written.every(f => f.startsWith('trees.')) && rebaked.written.length > 0, JSON.stringify([rebaked.kept, rebaked.written]));
    await withBrowser(async ({ base, launch }) => {
      const ctx = await (await launch()).newContext(); ctx.__base = base;
      fourth = await enter(ctx);
    }, { server: () => buildAndPreview(dir, { kind: 'gen-release' }) });
    check('with the new pack a fresh profile makes only the houses (4) and no pack kind', fourth.byKind.trees === 0 && fourth.byKind.roads === 0 && fourth.byKind.lots === 0, JSON.stringify(fourth));
    check('no page errors', errors.length === 0, errors.join(' | '));
  } finally { if (!process.env.KEEP_FIXTURE) rmSync(dir, { recursive: true, force: true }); }
}
