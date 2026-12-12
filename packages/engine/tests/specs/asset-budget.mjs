// Asset memory budget (core/assets/assetEntry.js capCache). Headless engine on the loading test page.
// Guard: walking through many regions keeps the cached model bytes under the budget (what nobody holds and was asked for longest ago goes; what is held stays).
const url = '/tests/loading/index.html';

export const specs = [
  {
    name: '[guard] asset budget: streaming through many regions keeps the cached model bytes under the budget; a held model and the newest stay',
    url, expectErrors: /404|Not Found|Failed to load resource/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const E = threedogLoad.make('budget-stream', { ui: { loading: false } }); await E.start();
        E.host.memoryGB = () => 1;   // a small device: the budget is a fraction of 64 MB
        const A = E.assets, THREE = __threedogThree, N = 24, out = { freed: 0 };
        // 8 MB of vertices each: far over the budget together
        const build = () => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from({ length: 2097150 }, (_, i) => i % 7), 3)); g.addEventListener('dispose', () => out.freed++); return new THREE.Mesh(g, new THREE.MeshBasicMaterial()); };
        A.manifest({ name: 'region', models: Object.fromEntries(Array.from({ length: N }, (_, i) => [`r${i}`, { build, cache: false }])) });
        const held = await A.model('r0'); E.scene.add(held);
        for (let i = 1; i < N; i++) { const m = await A.model(`r${i}`); E.remove(m); }   // walk on: nobody keeps these
        const c = E.describe().assets.cache;
        out.cache = c; out.heldKept = !!A.entries.get('r0').value; out.newest = !!A.entries.get(`r${N - 1}`).value; out.oldest = !!A.entries.get('r1').value;
        return out;
      });
      check('the cached bytes are under the budget', r.cache && r.cache.bytes <= r.cache.budget && r.cache.budget > 0, JSON.stringify(r.cache));
      check('regions were freed on the way (dispose events)', r.freed >= 10, r.freed);
      check('the model a copy still holds, and the newest, stay; the oldest unused one went', r.heldKept && r.newest && !r.oldest, JSON.stringify(r));
    },
  },
  {
    name: '[guard] asset budget: a preload over the budget keeps the whole group; the model that was used and given back is the one that goes',
    url, expectErrors: /404|Not Found|Failed to load resource/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const E = threedogLoad.make('budget-preload', { ui: { loading: false } }); await E.start();
        E.host.memoryGB = () => 1;
        const A = E.assets, THREE = __threedogThree, out = {};
        const build = () => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from({ length: 2097150 }, (_, i) => i % 7), 3)); return new THREE.Mesh(g, new THREE.MeshBasicMaterial()); };
        const names = Array.from({ length: 12 }, (_, i) => `p${i}`);
        A.manifest({ name: 'pre', models: Object.fromEntries(names.map(n => [n, { build, cache: false, preload: false }])) });
        await Promise.all(names.map(n => A.model(n).then(m => E.remove(m))));   // asked for and given back: all used
        for (const n of names) A.entries.get(n).usedAt = undefined;               // as a preload leaves them: loaded, never used
        await A.model('p0').then(m => E.remove(m));
        out.preloaded = names.filter(n => A.entries.get(n).value).length;
        A.manifest({ name: 'more', models: { fresh: { build, cache: false } } });
        const f = await A.model('fresh'); E.remove(f);
        out.afterFresh = names.filter(n => A.entries.get(n).value).length;
        out.p0Went = !A.entries.get('p0').value;
        return out;
      });
      check('models never used are not freed by the budget', r.preloaded >= 11 && r.afterFresh >= 10, JSON.stringify(r));
      check('the used and returned one goes when a new model arrives', r.p0Went, JSON.stringify(r));
    },
  },
];
