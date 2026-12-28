// Lightmaps at run time (render/lightmap.js, lightmapFormat.js, the lightmap-uv patch in render/fx/patchNodes.tsl.js, batch placement in core/stream/batchGroups.js).
// Page: tests/lightmap, scene and values: tests/fixtures/lightmap (analytic quads, regenerate with node tests/fixtures/lightmap/make.mjs). The pictures are compared with the
// fixture's own arithmetic, so the same spec runs on WebGL2 here and on real WebGPU (node packages/tools/real-webgpu.mjs lightmap): that is the backend-agreement check.

import { representable, floatTop } from '../../render/lightmapComposite.js';

/** An encoder written apart from `representable`: v is held by an unsigned float of m mantissa bits and a 5-bit exponent (bias 15) when its mantissa field is a whole
 *  number below 2^m (normal) or v is a whole multiple of 2^(-14 - m) below 2^-14 (subnormal), and v is no more than the largest finite value @param {number} v @param {number} m */
function holds(v, m) {
  if (v === 0) return true;
  if (v < 2 ** -14) return Number.isInteger(v / 2 ** (-14 - m));
  let e = Math.floor(Math.log2(v)); if (2 ** e > v) e--; if (2 ** (e + 1) <= v) e++;
  const f = (v / 2 ** e - 1) * 2 ** m;
  return e <= 15 && Number.isInteger(f) && f < 2 ** m;
}

export const specs = [
  {
    name: 'lightmap: the resolve rounds a sum to the nearest value the pool format holds (6, 6, 5 and 10 mantissa bits; 1000 values a binade from 2^-14 to 2^15: held exactly, within half a step)',
    url: '/tests/lightmap/index.html?map=0',
    async run({ check }) {
      let seed = 12345;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (const m of [6, 5, 10]) {
        let notHeld = 0, worst = 0, n = 0;
        const bad = [];
        for (let b = -14; b <= 15; b++) for (let i = 0; i < 1000; i++) {
          const v = Math.fround(b === 15 ? Math.min(2 ** 15 * (1 + rnd()), floatTop(m)) : 2 ** b * (1 + rnd())), q = representable(v, m);
          n++;
          if (!holds(q, m)) { notHeld++; if (bad.length < 3) bad.push([v, q]); }
          // half a step of v's binade (the step is 2^(e - m)); the top binade clamps to the largest value, which is in it
          const step = 2 ** (Math.min(Math.floor(Math.log2(v)), 15) - m);
          worst = Math.max(worst, Math.abs(q - v) / step);
          if (representable(q, m) !== q) { notHeld++; if (bad.length < 3) bad.push(['again', v, q]); }
        }
        check(`m = ${m}: all ${n} results are held by the format (an encoder written apart), and rounding one again leaves it`, notHeld === 0 && n === 30000, JSON.stringify(bad));
        check(`m = ${m}: every result is within half a step of the value (worst ${worst.toFixed(4)} step)`, worst <= 0.5 + 1e-9, String(worst));
      }
      check('0, a negative value and one past the largest: 0, 0 and the largest', representable(0, 6) === 0 && representable(-1, 6) === 0 && representable(1e6, 6) === floatTop(6) && floatTop(6) === 65024 && floatTop(5) === 64512 && floatTop(10) === 65504, '');
      check('subnormals: below 2^-14 the step is 2^(-14 - m)', representable(3 * 2 ** -20, 6) === 3 * 2 ** -20 && representable(1.4 * 2 ** -20, 6) === 2 ** -20 && holds(representable(3.3e-7, 5), 5), '');
    },
  },
  {
    name: 'lightmap: a directory mounts before the first draw (uv1, one shared pool as lightMap, materials not cloned) and every page reads back the analytic light',
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, lm = e._lightmap, out = {};
        await lm.whenReady;
        e.dev.step(0.1);
        const d = e.describe().render.lightmap;
        out.mounted = !!lm && d.meshes === 11 && d.pages === 2 && d.slots === 2 && d.loaded === 2 && d.content === 'indirect' && d.fallback === 0 && d.memoryMB.gpu > 0;
        out.describe = JSON.stringify(d);
        out.pool = Object.values(T.meshes).every(m => m.material === T.material && m.material.lightMap === lm.texture) && lm.texture.isArrayTexture && lm.texture.image.depth === lm.slots + 1 && lm.texture === lm.pool.target.texture;
        out.uv1 = Object.values(T.meshes).every(m => m.geometry.attributes.uv1?.count === 5 && m.geometry === T.meshes.seamL.geometry) && T.meshes.seamL.geometry !== T.geometry;
        out.shape = Array.from(T.meshes.seamL.geometry.attributes.position.array).slice(0, 12).every((v, i) => v === T.geometry.attributes.position.array[i]) && !!T.meshes.seamL.geometry.attributes.normal;
        out.px = await T.pixels();
        return out;
      });
      const J = JSON.stringify(r);
      check('the manifest mounts every mesh, both pages are in, describe says indirect content', r.mounted, r.describe);
      check('every baked mesh shares ONE material (not cloned per page) whose lightMap is the page pool (the array texture of a render target, slots + 1 spare layers)', r.pool, J);
      check('the unwrapped geometry has uv1, is one object for all instances, and keeps the source shape and attributes', r.uv1 && r.shape, J);
      check('pixels equal the analytic light on both pages and in all eight batched copies: mean <= 1/255, 99th percentile <= 3/255', r.px.n > 1000 && r.px.mean <= 1 && r.px.p99 <= 3, JSON.stringify(r.px));
    },
  },
  {
    name: 'lightmap: charts far apart in a page meet without a step at the shared edge (seam), the light of a mesh whose page is not there is the probes\' (page -1)',
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine; await e._lightmap.whenReady; e.dev.step(0.1);
        const px = await T.shot(), out = {};
        // every row that crosses the seam quads (the seam quads' centre line): the pixels on both sides of x = 0 against the analytic step
        let worst = 0;
        for (let j = 0; j < T.H; j++) {
          const row = [];
          for (let i = 0; i < T.W; i++) { const u = T.under(i, j); if (u.q?.name === 'seamL' || u.q?.name === 'seamR') row.push({ i, u }); }
          for (let k = 1; k < row.length; k++) {
            if (row[k].u.q !== row[k - 1].u.q && row[k].i === row[k - 1].i + 1) {
              const a = (j * T.W + row[k - 1].i) * 4, b = (j * T.W + row[k].i) * 4;
              const ea = T.pixel(row[k - 1].u.x, row[k - 1].u.z, 0), eb = T.pixel(row[k].u.x, row[k].u.z, 0);
              for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs((px[b + c] - px[a + c]) - (eb[c] - ea[c])) / eb[c]);
            }
          }
        }
        out.seam = worst;
        // page -1: the placement says "not there" and the pixel is what the probes give (no map: the surface has no indirect light here, so the map's value is gone)
        const m = T.meshes.other, st = T.placeOf(m), was = st[1];
        // the pixel at the middle of that quad: 16 px per metre, x = 0 at column W / 2, z = 1.25 at row H / 2
        const o = (Math.floor(T.H / 2 + (m.position.z - 1.25) * 16) * T.W + Math.floor(T.W / 2 + m.position.x * 16)) * 4, before = await T.shot();
        const B = e.gfx.batching;
        // a placement written between two draws reaches the GPU within the next two engine frames (three uploads an instance attribute when it next prepares the object), so a read after a change steps twice
        const settled = async () => { e.dev.step(0.02); await T.shot(); e.dev.step(0.02); return T.shot(); };
        st[1] = -1; B.refreshLightmap(m); const off = await settled(); st[1] = was; B.refreshLightmap(m); const back = await settled();
        out.mapped = before[o]; out.gone = off[o]; out.back = back[o];
        // lightMapIntensity scales the pool's light like it does three's own lightMap (recipe 23 sets it); every other check here leaves it at 1
        const mat = m.material; mat.lightMapIntensity = 2; const dbl = await settled(); mat.lightMapIntensity = 1;
        out.twice = dbl[o];
        return out;
      });
      check('across the seam the step equals the analytic gradient within 2%', r.seam <= 0.02, JSON.stringify(r));
      check('lightMapIntensity = 2 doubles the baked light of a pool material', Math.abs(r.twice - 2 * r.mapped) <= 2.5, JSON.stringify(r));
      check('a placement with page -1 takes the map away (no environment here, so the probe branch is dark), and giving the page back restores it', r.mapped > 0.1 && r.gone < 1e-3 && Math.abs(r.back - r.mapped) < 1e-6, JSON.stringify(r));
    },
  },
  {
    name: 'lightmap: baked copies stay in one batch (draw count equals the unbaked scene, no eviction) and each copy still reads its own page',
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const count = () => ev(async () => {
        const e = engine; await e._lightmap?.whenReady; e.dev.step(0.1); e.dev.step(0.1);
        const R = e.renderer, T = threedogTest; await T.shot();
        const s = e.gfx.batching.stats, calls = R.info.render.drawCalls ?? R.info.render.calls;
        const im = e.gfx.batching._batches[0]?.mesh;
        return { calls, batches: s.batches, instances: s.instances, evicted: s.evicted ?? 0, st: im?.instanceLightmapST ? Array.from(im.instanceLightmapST.array.slice(0, 4)) : null, pages: im?.instanceLightmapST ? new Set(Array.from(im.instanceLightmapST.array).filter((v, i) => i % 4 === 1 && v >= 0)) .size : 0 };
      });
      const baked = await count();
      await page.goto(page.url().replace('map=1', 'map=0')); await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const plain = await count();
      check('all eleven baked quads (two pages) are batched, in the same number of batches as without the bake', baked.batches === plain.batches && baked.instances === 11 && plain.instances === 11, JSON.stringify({ baked, plain }));
      check('the draw count is the same with and without the bake', baked.calls === plain.calls && baked.calls > 0, JSON.stringify({ baked, plain }));
      check('the batch carries the placements (instanceLightmapST, two page numbers among its instances)', baked.st !== null && baked.pages === 2 && plain.st === null, JSON.stringify(baked));
    },
  },
  {
    name: 'lightmap: a directory loaded after start() mounts too, load twice replaces, remove() takes the pool off, and wrong directories are refused (lightmap-data) with the scene untouched',
    url: '/tests/lightmap/index.html?map=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, out = {};
        e.dev.step(0.1);
        const geo0 = T.meshes.seamL.geometry;
        const bad = async dir => { try { await e.gfx.lightmap.load(dir); return 'no throw'; } catch (err) { return err.code; } };
        out.badPath = await bad('/fixtures/lightmap/nothing-here/'); out.badType = await bad(12);
        out.unchanged = T.meshes.seamL.geometry === geo0 && !T.material.lightMap && !e._lightmap;
        const prior = new T.THREE.Texture(); T.material.lightMap = prior;
        const count = geo0.attributes.position.count;
        geo0.setAttribute('encoded', new T.THREE.BufferAttribute(new Uint8Array(count).fill(128), 1, true));
        const data = new T.THREE.InterleavedBuffer(new Int8Array(count * 2).map((_, i) => i % 2 ? -128 : 0), 2);
        geo0.setAttribute('packed', new T.THREE.InterleavedBufferAttribute(data, 1, 1, true));
        const first = await e.gfx.lightmap.load(T.DIR); await first.whenReady;
        out.first = e.describe().render.lightmap.meshes;
        const attrs = T.meshes.seamL.geometry.attributes;
        out.encoded = attrs.encoded.array.every(v => v === 128) && attrs.packed.array.every(v => v === -128);
        const fetch = e.host.fetch, mounted = T.meshes.seamL.geometry;
        try {
          for (const fault of ['nan', 'empty', 'trailing']) {
            e.host.fetch = async function (url, ...args) {
              const res = await fetch.call(this, url, ...args);
              if (!String(url).endsWith('.bin')) return res;
              const bytes = await res.arrayBuffer();
              if (fault === 'nan') new DataView(bytes).setFloat32(bytes.byteLength - 4, NaN, true);
              if (fault === 'empty') {
                new Uint32Array(bytes, 12, 2).fill(0);
                return new Response(bytes.slice(0, 20));
              }
              if (fault === 'trailing') return new Response(new Blob([bytes, new Uint8Array(4)]));
              return new Response(bytes);
            };
            out[fault] = await bad(T.DIR);
          }
        } finally { e.host.fetch = fetch; }
        out.retained = e._lightmap === first && T.material.lightMap === first.texture && T.meshes.seamL.geometry === mounted;
        const second = await e.gfx.lightmap.load(T.DIR); await second.whenReady;
        out.replaced = e._lightmap === second && T.material.lightMap === second.texture && first.texture !== second.texture;
        e.dev.step(0.1);
        out.px = await T.pixels();
        second.remove(); second.remove();
        const restored = e.describe().render.lightmap;
        out.off = T.material.lightMap === prior && !e._lightmap && restored?.content === 'unknown' && restored.receivers > 0 && !restored.dir;
        T.material.lightMap = null; prior.dispose();
        out.off &&= !e.describe().render.lightmap;
        return out;
      });
      const J = JSON.stringify(r);
      check('a missing directory and a non-string are refused with lightmap-data and change nothing', r.badPath === 'lightmap-data' && r.badType === 'lightmap-data' && r.unchanged, J);
      check('normalized and interleaved attributes retain raw values', r.encoded, J);
      check('invalid UV coordinates, empty layouts and trailing bytes leave the mounted pool and geometry intact',
        ['nan', 'empty', 'trailing'].every(f => r[f] === 'lightmap-data') && r.retained, J);
      check('a late load mounts all eleven meshes and a second load replaces the first', r.first === 11 && r.replaced, J);
      check('a mount after start() reads back the analytic light too', r.px.n > 1000 && r.px.mean <= 1 && r.px.p99 <= 3, J);
      check('remove() restores the original texture and describe tracks the remaining receivers, twice is safe', r.off, J);
    },
  },
  {
    name: 'lightmap: a mesh moved past the tolerance is not mounted (named in describe), one within it is; a changed light, sky or material is reported stale and still used (soft); the same comparison is checkScene (bake lightmap --check)',
    software: true,
    url: '/tests/lightmap/index.html?map=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, out = {}, { checkScene } = T;
        const shown = async () => { const lm = await e.gfx.lightmap.load(T.DIR); await lm.whenReady; e.dev.step(0.1); return { d: e.describe().render.lightmap, lm }; };
        // hard: seamR 0.4 mm (inside the 1 mm tolerance), other 1 cm (outside)
        T.meshes.seamR.position.x += 0.0004; T.meshes.other.position.x += 0.01;
        const stray = new T.THREE.Mesh(new T.THREE.PlaneGeometry(1, 1), T.material); stray.name = 'stray'; stray.position.set(0, 0, 6); e.add(stray);   // an unbaked mesh on the baked material, no uv1
        e.scene.updateMatrixWorld(true);
        const a = await shown();
        out.stray = { uv1: stray.geometry.attributes.uv1?.count, named: a.d.shared.includes('stray') };
        out.hard = { meshes: a.d.meshes, skipped: a.d.skipped, stale: a.d.stale, otherPlaced: T.placeOf(T.meshes.other)[1], seamRPlaced: T.placeOf(T.meshes.seamR)[1] >= 0, loaded: a.d.loaded };
        out.checkMoved = checkScene(a.lm.manifest, e.scene).moved.length;
        T.meshes.seamR.position.x -= 0.0004; T.meshes.other.position.x -= 0.01; e.scene.updateMatrixWorld(true);
        // soft: the material, then a light
        T.material.color.setRGB(0.6, 0.6, 0.6);
        const b = await shown(); out.material = { meshes: b.d.meshes, stale: b.d.stale, placed: T.placeOf(T.meshes.seamL)[1] >= 0 };
        T.material.color.setRGB(0.5, 0.5, 0.5);
        const lamp = new T.THREE.PointLight(0xff0000, 3); e.scene.add(lamp);
        const c = await shown(); out.light = { meshes: c.d.meshes, stale: c.d.stale };
        out.checkLight = checkScene(c.lm.manifest, e.scene).stale;
        e.scene.remove(lamp);
        const d = await shown(); out.clean = { stale: d.d.stale, skipped: d.d.skipped.length, check: checkScene(d.lm.manifest, e.scene) };
        return out;
      });
      const J = JSON.stringify(r);
      check('a mesh 1 cm off its baked matrix is not mounted and named (moved), one 0.4 mm off is mounted', r.hard.meshes === 10 && r.hard.skipped.length === 1 && r.hard.skipped[0].why === 'moved' && r.hard.skipped[0].name.startsWith('other@') && r.hard.otherPlaced === -1 && r.hard.seamRPlaced && r.hard.stale.length === 0 && r.checkMoved === 1, J);
      check('an unbaked mesh drawing a baked material gets an empty uv1 at mount (three would throw at every draw) and describe names it in shared', r.stray.uv1 === 4 && r.stray.named, J);
      check('a changed material colour is stale on every page it touches and the maps are still used', r.material.meshes === 11 && r.material.placed && r.material.stale.length === 2 && r.material.stale.every(x => x.startsWith('materials (page ')), J);
      check('a new light is stale (lights) and the maps are still used; checkScene says the same', r.light.meshes === 11 && r.light.stale.includes('lights') && r.checkLight.includes('lights'), J);
      check('with the scene as it was baked nothing is stale, skipped or moved', r.clean.stale.length === 0 && r.clean.skipped === 0 && !r.clean.check.moved.length && !r.clean.check.missing.length && !r.clean.check.stale.length, J);
    },
  },
  {
    name: 'lightmap: removal interrupts stalled page reads and skips late decoder work',
    software: true,
    url: '/tests/lightmap/index.html?map=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const e = engine, original = e.host.fetch, blocked = Promise.withResolvers(), release = Promise.withResolvers();
        const signals = [];
        let consumed = 0;
        e.host.fetch = async function (url, opts) {
          if (!url.endsWith('.ktx2')) return original.call(this, url, opts);
          signals.push(opts?.signal); blocked.resolve();
          await release.promise; // A host that ignores cancellation must still be harmless.
          return { ok: true, arrayBuffer() { consumed++; return new ArrayBuffer(1); } };
        };
        const lm = await e.gfx.lightmap.load(threedogTest.DIR);
        await blocked.promise;
        const pending = lm._preparing;
        lm.remove(); e.host.fetch = original;
        const ready = await Promise.race([lm.whenReady.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 50))]);
        release.resolve(); await pending;
        return { ready, aborted: signals.length > 0 && signals.every(s => s?.aborted), consumed, empty: !lm._job && !lm._bytes.size && !lm._reading.size };
      });
      const J = JSON.stringify(r);
      check('remove wakes readiness and aborts all outstanding page reads', r.ready && r.aborted, J);
      check('a late response is discarded before consuming its body', !r.consumed && r.empty, J);
    },
  },
  {
    name: 'lightmap: a late manifest cannot replace a newer mount or resurrect a disposed engine',
    software: true,
    url: '/tests/lightmap/index.html?map=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, out = {};
        const pause = async () => {
          const original = e.host.fetch, started = Promise.withResolvers(), release = Promise.withResolvers();
          e.host.fetch = async function (...args) {
            const res = await original.apply(this, args);
            if (String(args[0]).endsWith('manifest.json')) { started.resolve(); await release.promise; }
            return res;
          };
          const pending = e.gfx.lightmap.load(T.DIR).then(() => 'mounted', err => err.name);
          await started.promise; e.host.fetch = original;
          return () => { release.resolve(); return pending; };
        };
        const resume = await pause();
        const newer = await e.gfx.lightmap.load(T.DIR); await newer.whenReady;
        out.first = await resume();
        out.current = e._lightmap === newer && !newer.removed;
        await e._lightmap?.whenReady;
        const after = await pause();
        await e.dispose({ keepContext: true });
        out.last = await after(); out.off = !e._lightmap && !T.material.lightMap;
        return out;
      });
      const J = JSON.stringify(r);
      check('a superseded manifest cannot remove a newer mounted pool', r.first === 'AbortError' && r.current, J);
      check('a pending load stops before allocating or mounting after disposal', r.last === 'AbortError' && r.off, J);
    },
  },
  {
    name: 'lightmap: composite jobs release textures on completion, cancellation and render failure',
    software: true,
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const lm = engine._lightmap, pool = lm.pool, out = {};
        await lm.whenReady;
        const free = () => !pool.sourceBytes && pool._src.value === pool._black && pool._scratchTex.value === pool._black;
        out.complete = free();
        pool.budget = pool.size;
        const job = pool.begin([{ data: new Uint32Array(pool.size ** 2), side: pool.size, k: [1, 1, 1] }]);
        const partial = !job.step() && pool.sourceBytes > 0;
        job.cancel(); job.cancel();
        out.cancel = partial && free();
        const source = { data: new Uint32Array(1), side: 1, k: [1, 1, 1] };
        try { pool.begin([source, { ...source, get data() { throw new Error('second layer'); } }]); }
        catch (err) { out.atomic = err.message === 'second layer' && free(); }
        const renderer = pool.renderer, target = renderer.getRenderTarget(), clear = renderer.autoClear;
        const draw = pool._quad.render;
        for (const [i, [p, resident]] of [...lm._resident].entries()) {
          const slot = resident.slot, spare = pool.spare;
          await lm._prepare(p, resident, lm._coef.slice(), lm._tint.map(t => t.slice()));
          pool._quad.render = () => { throw new Error('injected composite failure'); };
          try { if (i) await lm._drain(); else lm._pump(); }
          catch (err) { out.error = err.message; }
          finally { pool._quad.render = draw; }
          out['page' + i] = !lm._job && free() && lm.failed.includes(lm.manifest.pages[p].file) &&
            resident.slot === slot && pool.spare === spare && renderer.getRenderTarget() === target && renderer.autoClear === clear;
          if (lm._job) { lm._job.job.cancel(); lm._job = null; }
        }
        lm.remove();
        out.removed = !lm._entries.size && !lm._ring.length && !lm._onPage.some(a => a.length) && !lm._resident.size;
        return out;
      });
      const J = JSON.stringify(r);
      check('partial construction leaves no accounted source bytes', r.atomic, J);
      check('completion and double cancellation release both texture uniforms and page storage', r.complete && r.cancel, J);
      check('frame and drain failures release the job, preserve the prior page and restore renderer state', r.page0 && r.page1 && !r.error, J);
      check('a retained removed handle no longer owns meshes or resident slots', r.removed, J);
    },
  },
  {
    name: 'lightmap: material ownership across slot swaps and detached meshes',
    software: true,
    url: '/tests/lightmap/index.html?map=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, [a, b, c] = Object.values(T.meshes);
        const [active, hidden, glass, unused, detached, replaced] = Array.from({ length: 6 }, () => T.material.clone());
        hidden.visible = false; glass.transparent = true;
        a.geometry = a.geometry.clone();
        a.geometry.clearGroups();
        a.geometry.addGroup(0, 3, 0); a.geometry.addGroup(3, 3, 1);
        a.material = [active, hidden, glass, unused];
        b.material = detached; c.material = replaced;
        const lm = await e.gfx.lightmap.load(T.DIR); await lm.whenReady;
        const mounted = [active, hidden, glass, unused, detached, replaced].map(m => m.lightMap === lm.texture);
        a.material = T.material;
        b.removeFromParent();
        for (let i = 0; i < T.QUADS.length; i++) lm._checkMoved();
        const custom = new T.THREE.Texture(); replaced.lightMap = custom;
        lm.remove(); lm.remove();
        return { mounted, swapped: !active.lightMap, detached: !detached.lightMap, unplaced: !T.isPlaced(b), custom: replaced.lightMap === custom };
      });
      const J = JSON.stringify(r);
      check('only receiver slots bind the pool', r.mounted.join() === 'true,false,false,false,true,true', J);
      check('teardown releases swapped and detached materials and respects user replacements', r.swapped && r.detached && r.unplaced && r.custom, J);
    },
  },
  {
    name: 'lightmap: a mesh built after the load that draws the baked material (added, or given it later) gets an empty uv1 before its first draw and is named in shared',
    software: true,
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, lm = e._lightmap, out = {}, errors = [];
        await lm.whenReady; e.dev.step(0.05); out.px0 = await T.pixels();
        const err = console.error; console.error = (...a) => { errors.push(a.map(String).join(' ')); err(...a); };
        try {
          // nested under a group, so only the engine's scene-add hook (not three's childadded on the scene) sees it
          const group = new T.THREE.Group(); e.scene.add(group);
          const late = new T.THREE.Mesh(new T.THREE.PlaneGeometry(1, 1), T.material); late.name = 'late'; late.position.set(0, 0, 6); group.add(late);
          const swapped = new T.THREE.Mesh(new T.THREE.PlaneGeometry(1, 1), new T.THREE.MeshLambertMaterial()); swapped.name = 'swapped'; swapped.position.set(2, 0, 6); e.scene.add(swapped);
          e.dev.step(0.05);
          out.before = !!swapped.geometry.attributes.uv1;
          swapped.material = T.material;
          e.dev.step(0.05); e.dev.step(0.05);
          out.uv1 = [late.geometry.attributes.uv1?.count, swapped.geometry.attributes.uv1?.count];
          out.shared = e.describe().render.lightmap.shared;
          out.px = await T.pixels();
        } finally { console.error = err; }
        out.errors = errors.filter(x => /uv1/.test(x));
        return out;
      });
      const J = JSON.stringify({ ...r, px: r.px && { mean: r.px.mean, p99: r.px.p99 }, px0: r.px0 && { mean: r.px0.mean, p99: r.px0.p99 } });
      check('a mesh added after the load with the baked material, and one given it later, both get a 4-vertex empty uv1 (none before the swap)', r.uv1[0] === 4 && r.uv1[1] === 4 && !r.before, J);
      check('describe names both in shared and no draw complained about a missing uv1', r.shared.includes('late') && r.shared.includes('swapped') && r.errors.length === 0, J);
      check('the baked quads draw as before the two meshes came (same pixel error against the fixture, within 0.05/255)', r.px.n > 1000 && r.px.n === r.px0.n && Math.abs(r.px.mean - r.px0.mean) <= 0.05 && Math.abs(r.px.p99 - r.px0.p99) <= 0.05, J);
    },
  },
  {
    name: 'lightmap: pages stream by block around the stream sources (slot loaded and freed, memoryMB and page counts agree, a page is in the pool before its meshes point at it), a full pool leaves the farthest block to the probes',
    software: true,
    // SwiftShader is a weak device, whose preset puts gfx.lightmap on low (mip 1, which blurs the fixture's 4-texel charts by design): the pixel and byte lines
    // below are the high level's, so the page asks for the high preset (read only headless, render/graphics.js forcedPreset)
    url: '/tests/lightmap/index.html?map=0&threedog-preset=high',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, out = { flicker: 0 };
        e.stream.radius = 8;   // 8 m: the block of 4 m the source stands in and the ones around it
        for (const s of e.stream.sources()) s.remove?.();
        const lm = await e.gfx.lightmap.load(T.DIR); await lm.whenReady;
        const row = () => { const d = e.describe().render.lightmap, st = n => T.placeOf(T.meshes[n])[1]; return { loaded: d.loaded, slots: d.slots, pages: d.pages, chunks: d.chunks, gpu: d.memoryMB.gpu, cpu: d.memoryMB.cpu, degraded: d.degraded, seamL: st('seamL'), other: st('other'), fallback: d.fallback }; };
        // every frame: a mesh that points at a slot must find that slot's page already in the pool (no frame shows a mesh on an empty slot)
        const empty = slot => !lm.pool.filled.has(slot);
        const settle = async () => { for (let i = 0; i < 12; i++) { e.dev.step(0.05); await new Promise(r => setTimeout(r, 30)); for (const [o, x] of lm._entries) if (x.st[1] >= 0 && empty(x.st[1])) out.flicker++; } };
        out.nothing = (await settle(), row());   // no source at all: every block counts (a scene with no player)
        const near = e.stream.addSource([0, 0, 0], { radius: 8, physics: false });
        await settle(); out.atA = row();
        const far = e.stream.addSource([32, 0, 0], { radius: 8, physics: false });
        await settle(); out.both = row(); out.px = await T.pixels();
        near.remove(); await settle(); out.onlyB = row();
        far.remove();
        // a pool of one slot with both blocks wanted: the nearest page keeps the slot, the other is left to the probes and said so
        const s1 = e.stream.addSource([0, 0, 0], { radius: 8, physics: false }), s2 = e.stream.addSource([32, 0, 0], { radius: 8, physics: false });
        const lm1 = await e.gfx.lightmap.load(T.DIR, { slots: 1 }); await lm1.whenReady; await settle();
        const d1 = e.describe().render.lightmap; out.full = { slots: d1.slots, loaded: d1.loaded, degraded: d1.degraded, fallback: d1.fallback, gpu: d1.memoryMB.gpu };
        s1.remove(); s2.remove();
        out.bytes = lm1.pool.poolBytes / 1e6; out.bpp = lm1.pool.bytesPerTexel;
        return out;
      });
      const J = JSON.stringify(r);
      check('a source in the first block loads that block\'s page only: one slot taken, the other block\'s mesh on the probes (page -1)', r.atA.loaded === 1 && r.atA.seamL >= 0 && r.atA.other === -1 && r.atA.pages === 2 && r.atA.chunks === 1, J);
      check('a source in the second block as well: both pages in, every quad reads back the analytic light (mean <= 1/255, p99 <= 3/255)', r.both.loaded === 2 && r.both.seamL >= 0 && r.both.other >= 0 && r.px.n > 1000 && r.px.mean <= 1 && r.px.p99 <= 3, J);
      check('the first source leaving frees its slot and sends its meshes back to the probes; the other page stays', r.onlyB.loaded === 1 && r.onlyB.seamL === -1 && r.onlyB.other >= 0, J);
      check('no frame had a mesh pointing at a slot the pool had not been filled for', r.flicker === 0, J);
      check('describe memoryMB.gpu = the pool (2 slots + 1 spare x 32 x 32 x 4 or 8 B: the source layers are gone once drawn), cpu = the compressed files of the held pages, pages = 2', Math.abs(r.both.gpu - 3 * 32 * 32 * r.bpp / 1e6) < 1e-6 && r.both.cpu > 0 && r.both.pages === 2 && Math.abs(r.bytes - 2 * 32 * 32 * r.bpp / 1e6) < 1e-9, J);
      check('a pool of one slot with both blocks wanted: one page loaded, the far block degraded (named) and its meshes on the probes', r.full.slots === 1 && r.full.loaded === 1 && r.full.degraded.length === 1 && r.full.fallback > 0, J);
    },
  },
  {
    name: 'lightmap: the signature names a colour map by its image (not its name) and a TSL sky by what it computes (the game\'s uniforms, not the clock\'s)',
    software: true,
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, lm = e._lightmap, { THREE, TSL } = T, out = {};
        await lm.whenReady;
        const data = v => { const t = new THREE.DataTexture(new Uint8Array(16).fill(v), 2, 2); t.name = 'wall'; t.needsUpdate = true; return t; };
        const pages = () => T.materialsByPage(lm.manifest, T.sceneMeshes(e.scene)).join(',');
        T.material.map = data(10); const a = pages();
        T.material.map = data(200); const b = pages();
        T.material.map = data(10); const a2 = pages();
        const url = data(10); url.userData.url = 'textures/other.png'; T.material.map = url; const c = pages();
        T.material.map = null;
        out.map = { sameNameOtherImage: a !== b, sameImage: a === a2, otherUrl: a !== c };
        // a TSL sky: a uniform the game sets, an engine uniform (the clock's) and a uniform read back every frame
        const turbidity = TSL.uniform(2), live = { v: 0 }, liveNode = TSL.uniform(0).onRenderUpdate(() => live.v);
        e.scene.backgroundNode = TSL.vec3(TSL.float(0.2).mul(turbidity), e.gfx.uniforms.uTime.mul(0).add(liveNode), 0.5);
        const s0 = T.skySignature(e.scene);
        turbidity.value = 4; const s1 = T.skySignature(e.scene);
        turbidity.value = 2; e.gfx.uniforms.uTime.value += 100; live.v = 7; liveNode.value = 7; const s2 = T.skySignature(e.scene);
        e.scene.backgroundNode = TSL.vec3(TSL.float(0.3).mul(turbidity), 0, 0.5); const s3 = T.skySignature(e.scene);
        e.scene.backgroundNode = null;
        out.sky = { gameUniform: s0 !== s1, clockAndLive: s0 === s2, otherGraph: s0 !== s3 };
        return out;
      });
      const J = JSON.stringify(r);
      check('a colour map swapped for another image of the same name and size is a material change; the same image again is not; another URL is', r.map.sameNameOtherImage && r.map.sameImage && r.map.otherUrl, J);
      check('a TSL sky: a uniform the game sets and another graph change the sky signature; the clock\'s engine uniform and a read-back uniform do not', r.sky.gameUniform && r.sky.clockAndLive && r.sky.otherGraph, J);
    },
  },
  {
    name: 'lightmap: a block kept only for the stream\'s ring of lag gives its slot to a block in a load radius, even when it is nearer, and is not named degraded',
    software: true,
    url: '/tests/lightmap/index.html?map=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, out = {};
        e.stream.radius = 16;
        for (const s of e.stream.sources()) s.remove?.();
        const lm = await e.gfx.lightmap.load(T.DIR, { slots: 1 }); await lm.whenReady;
        const settle = async () => { for (let i = 0; i < 12; i++) { e.dev.step(0.05); await new Promise(res => setTimeout(res, 30)); } };
        const row = () => { const d = e.describe().render.lightmap; return { loaded: d.loaded, chunks: d.chunks, degraded: d.degraded, seamL: T.placeOf(T.meshes.seamL)[1], other: T.placeOf(T.meshes.other)[1] }; };
        // blocks are 4 m: block A (0, 0) holds seamL, block B (8, 0) holds other. A small source (1 ring) by A, a big one (3 rings) three blocks from B
        const small = new T.THREE.Object3D(); small.position.set(4.5, 0, 0.5); e.scene.add(small);
        const s1 = e.stream.addSource(small, { radius: 4, physics: false }), s2 = e.stream.addSource([44.5, 0, 0.5], { radius: 12, physics: false });
        await settle(); out.both = row();
        // the small source steps one block on: A is past its load radius but inside the ring of lag, still nearer (2 blocks) than B is to the big source (3)
        small.position.x = 8.5; await settle(); out.lag = row();
        s1.remove(); s2.remove(); e.scene.remove(small);
        return out;
      });
      const J = JSON.stringify(r);
      check('both blocks in load radii and one slot: the nearer (A) holds it, B is degraded', r.both.chunks === 2 && r.both.loaded === 1 && r.both.seamL >= 0 && r.both.other === -1 && r.both.degraded.length === 1, J);
      check('A only kept for the lag: B takes the slot, A goes to the probes, nothing is named degraded', r.lag.chunks === 2 && r.lag.loaded === 1 && r.lag.other >= 0 && r.lag.seamL === -1 && r.lag.degraded.length === 0, J);
    },
  },
  {
    name: 'lightmap: a baked mesh the game moves 1 m goes back to the probes within one round of the check (moved at runtime), and gets its page again when it returns',
    software: true,
    url: '/tests/lightmap/index.html?map=1',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, lm = e._lightmap, out = {};
        await lm.whenReady; e.dev.step(0.1);
        const m = T.meshes.seamL, st = () => T.placeOf(m)[1], round = () => { for (let i = 0; i < 6; i++) e.dev.step(0.05); };
        out.before = st();
        m.position.x += 1; round();
        out.moved = { st: st(), skipped: e.describe().render.lightmap.skipped, fallback: e.describe().render.lightmap.fallback };
        m.position.x -= 1; round();
        out.back = { st: st(), skipped: e.describe().render.lightmap.skipped.length, fallback: e.describe().render.lightmap.fallback };
        return out;
      });
      const J = JSON.stringify(r);
      check('moved 1 m: its page number is -1 (probes) and describe names it "moved at runtime"', r.before >= 0 && r.moved.st === -1 && r.moved.skipped.length === 1 && r.moved.skipped[0].why === 'moved at runtime' && r.moved.fallback === 1, J);
      check('moved back: its page is back and describe forgets it', r.back.st === r.before && r.back.skipped === 0 && r.back.fallback === 0, J);
    },
  },
  {
    name: 'lightmap: time keys and light groups are summed on the GPU (two keys blended by the clock, a group by its lamp\'s strength and colour), a page is redrawn in bands into a spare layer without new programs, and its source layers are freed',
    // starts on the high level and moves to low itself: a weak device's preset (SwiftShader under --software) would start it on low, so the page asks for high
    url: '/tests/lightmap/index.html?day=1&threedog-preset=high',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.lightmapReady, null, { timeout: 60000 });
      const r = await ev(async () => {
        const T = threedogTest, e = engine, lm = e._lightmap, out = {};
        await lm.whenReady; e.dev.step(0.05); await Promise.all(lm._reading.values());   // the read-ahead runs beside the draw: wait for it before counting the CPU bytes
        const d0 = e.describe().render.lightmap;
        out.rg11 = !!e.renderer.hasFeature?.('rg11b10ufloat-renderable') && e.renderer.backend?.isWebGLBackend !== true;
        out.start = { keys: d0.keys, blend: d0.blend, format: d0.format, packageMB: d0.packageMB, cpu: d0.memoryMB.cpu, gpu: d0.memoryMB.gpu, pool: lm.pool.poolBytes / 1e6, src: lm.pool.sourceBytes };
        out.px0 = await T.pixels();
        const programs = () => e.renderer._pipelines?.caches?.size ?? -1, p0 = programs();   // three's own pipeline cache: a new program is a new entry
        // a page of 32 texels with six layers at 4 rows a frame: 8 frames a page. Mid-way the meshes still show the old light; when it is whole they show the new
        lm.pool.budget = 32 * 6 * 4;
        T.clock.time = 0.5;
        let frames = 0, mid = null;
        for (; frames < 60 && (frames < 2 || (lm._job || lm._preparing || [...lm._resident.values()].some(x => lm._behind(x)))); frames++) {
          e.dev.step(0.05); await new Promise(res => setTimeout(res, 5));
          if (frames === 3 && lm._job) mid = await T.pixels();
        }
        out.frames = frames; out.mid = mid; T.clock.w = 0.5;
        out.px1 = await T.pixels();
        const d1 = e.describe().render.lightmap;
        out.half = { blend: d1.blend, cpu: d1.memoryMB.cpu, gpu: d1.memoryMB.gpu, src: lm.pool.sourceBytes };
        // the hall lamp twice as strong: the hall layer doubles
        e.scene.getObjectByName('lamp').intensity *= 2; T.clock.hall = 2;
        for (let i = 0; i < 60 && (i < 2 || (lm._job || lm._preparing || [...lm._resident.values()].some(x => lm._behind(x)))); i++) { e.dev.step(0.05); await new Promise(res => setTimeout(res, 5)); }
        out.px2 = await T.pixels(); out.hallK = e.describe().render.lightmap.coefficients['local.hall'];
        // the lamp recoloured (linear 1, 0.5, 0.25): the hall layer is tinted per channel, the strength stays, and a group lamp's colour is not a stale bake
        const lamp = e.scene.getObjectByName('lamp'); lamp.color.setRGB(1, 0.5, 0.25); T.clock.hall = [2, 1, 0.5];
        for (let i = 0; i < 60 && (i < 2 || (lm._job || lm._preparing || [...lm._resident.values()].some(x => lm._behind(x)))); i++) { e.dev.step(0.05); await new Promise(res => setTimeout(res, 5)); }
        const d4 = e.describe().render.lightmap;
        out.tinted = { px: await T.pixels(), k: d4.coefficients['local.hall'], tint: d4.tints['local.hall'], stale: lm._refreshStale() };
        lamp.color.setRGB(1, 1, 1); T.clock.hall = 2;
        for (let i = 0; i < 60 && (i < 2 || (lm._job || lm._preparing || [...lm._resident.values()].some(x => lm._behind(x)))); i++) { e.dev.step(0.05); await new Promise(res => setTimeout(res, 5)); }
        out.programs = [p0, programs()];
        // the low quality level: the pool is made again at half the texels (mip 1), the pages come back
        e.mod.get('gfx.lightmap').setBase('low'); await lm._drain(); e.dev.step(0.05);
        const d3 = e.describe().render.lightmap;
        out.low = { size: d3.size, mip: d3.mip, loaded: d3.loaded, format: d3.format, sameTexture: T.material.lightMap === lm.texture && lm.texture === lm.pool.target.texture, px: await T.pixels() };
        return out;
      });
      const px = (/** @type {any} */ p) => p && JSON.stringify({ mean: +p.mean.toFixed(2), p99: +p.p99.toFixed(2), signed: +p.signed.toFixed(3), n: p.n, sample: p.sample.slice(0, 3) });
      const J = JSON.stringify({ ...r, px0: px(r.px0), mid: px(r.mid), px1: px(r.px1), px2: px(r.px2), tinted: r.tinted && { ...r.tinted, px: px(r.tinted.px) }, low: r.low && { ...r.low, px: px(r.low.px) } });
      check('two keys at mount, clock on key 0: blend k0 1 / k1 0, pixels = the analytic light (mean <= 1/255, p99 <= 3/255), describe gives the format (RG11B10 on both levels where the device renders it, else RGBA16F) and the package size', r.start.keys === 2 && r.start.blend[0].w === 1 && r.start.format === (r.rg11 ? 'rg11b10' : 'rgba16f') && r.low.format === r.start.format && r.start.packageMB > 0 && r.px0.n > 1000 && r.px0.mean <= 1 && r.px0.p99 <= 3, J);
      check('the clock half-way between the keys: each page is drawn over several frames (>= 8 at 4 rows a frame), and mid-way the pixels are still the old light (no half page shown)', r.frames >= 8 && (!r.mid || (r.mid.mean <= 1 && r.mid.p99 <= 3)), J);
      check('once drawn: blend 0.5 / 0.5 and pixels = the blend of the keys (mean <= 1/255, p99 <= 3/255)', Math.abs(r.half.blend[1].w - 0.5) < 1e-3 && r.px1.mean <= 1 && r.px1.p99 <= 3, J);
      check('no bias to one side: the signed mean of read - analytic is within 0.3/255 at mount and after a redraw in bands (the pool rounds to the nearest value its format holds)', Math.abs(r.px0.signed) <= 0.3 && Math.abs(r.px1.signed) <= 0.3, J);
      check('the hall lamp doubled: coefficient 2, pixels = the light with the hall layer doubled (mean <= 1/255, p99 <= 3/255)', Math.abs(r.hallK - 2) < 1e-3 && r.px2.mean <= 1 && r.px2.p99 <= 3, J);
      check('the hall lamp recoloured: coefficient still 2, tint (1, 0.5, 0.25), pixels = the light with the hall layer tinted per channel (mean <= 1/255, p99 <= 3/255), lights not stale', Math.abs(r.tinted.k - 2) < 1e-3 && [1, 0.5, 0.25].every((v, c) => Math.abs(r.tinted.tint[c] - v) < 1e-3) && r.tinted.px.mean <= 1 && r.tinted.px.p99 <= 3 && !r.tinted.stale.includes('lights'), J);
      check('no program was built by the redraws, the tinted one included (same count before and after)', r.programs[0] > 0 && r.programs[0] === r.programs[1], J);
      check('source layers are freed after each draw (0 B left), memoryMB.gpu = the pool, cpu holds the layers in use and those read ahead (two keys: on key 0 the other one is already read, so the same bytes at the blend)', r.start.src === 0 && r.half.src === 0 && Math.abs(r.half.gpu - r.start.pool) < 1e-6 && Math.abs(r.half.cpu - r.start.cpu) < 1e-9 && r.start.cpu > 0, J);
      // the fixture's charts are 4 texels with a 1-texel ring: at mip 1 a chart is 2 texels and its bilinear read takes in the empty page around it, so the pixels are darker by design
      // of the fixture (a baked page has an 8-texel dilation). What this checks is that the level rebuilt the pool on the same texture and the pages came back lit, not black
      check('gfx.lightmap low: the pool is half the texels (16, mip 1) in RG11B10 where the device renders it, on the same texture object, both pages back and lit (mean within 30/255 of the full light)', r.low.size === 16 && r.low.mip === 1 && r.low.loaded === 2 && r.low.sameTexture && r.low.px.mean <= 30, J);
    },
  },
];
