// Showcase inn page (examples/showcase-inn, /showcase-inn.html), steps S1 (shape), S2 (surface: UV direction) and S3 (lamps and fires).
// Guard: the source writes no hand-made fill light (AmbientLight, HemisphereLight, gfx.areas, toneMappingExposure) and sets no light intensity except through units.*;
// the scene carries the region names the lighting readouts need; the nine views each move the camera; the four times give the sun elevation in their names;
// walls are solids with real holes (a ray through each lobby window reaches the room); triangles and draw calls stay in the budget (design section 5, S1).
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LAMPS, KINDS, flickerOf, colorOf } from '../../examples/showcase-inn/lamp-table.js';
import { worldUV } from '../../examples/showcase-inn/build.js';
import { LOOP } from '../../examples/showcase-inn/views.js';
import { THREE } from 'threedog';

const READY = { timeout: 90000 };
const DIR = fileURLToPath(new URL('../../examples/showcase-inn/', import.meta.url));
const open = async (page, q = '') => { await page.goto(new URL('/showcase-inn.html' + q, page.url()).href); await page.waitForFunction(() => window.showcaseInn, null, READY); };
const VIEWS = ['lobby_sunpatch', 'hearth', 'stair_gallery', 'corridor_depth', 'room_basin', 'table_closeup', 'street_dusk', 'courtyard_haze', 'far_layers'];
// the region names of design section 4.3 (facade_d* are the four far layers) plus the lighting-gate's room words
const REGIONS = ['plaster_sun', 'plaster_shade', 'rug', 'ceiling_over_rug', 'facade_d30', 'facade_d150', 'facade_d800', 'facade_d2500', 'floor', 'ceiling', 'fireplace', 'window'];

export const specs = [
  {
    name: '展示客栈源码：没有手设补光、没有手写曝光，灯的强度只经 units.*',
    url: '/showcase-inn.html',
    async run({ check }) {
      const files = readdirSync(DIR).filter(f => f.endsWith('.js'));
      const code = files.map(f => [f, readFileSync(DIR + f, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')]);   // comments may name the banned words
      const hits = word => code.filter(([, c]) => word.test(c)).map(([f]) => f);
      for (const [label, re] of [['AmbientLight', /AmbientLight/], ['HemisphereLight', /HemisphereLight/], ['gfx.areas', /\.areas\b/], ['toneMappingExposure', /toneMappingExposure/], ['RectAreaLight', /RectAreaLight/]])
        check(`源码里没有 ${label}`, hits(re).length === 0, hits(re).join(','));
      const bad = code.filter(([, c]) => /\.intensity\s*=/.test(c) && !/units\./.test(c)).map(([f]) => f);
      check('任何给 light.intensity 赋值的文件都用 units.*（灯经 lightPool，强度写 units.lm，应为空）', bad.length === 0, bad.join(','));
    },
  },
  {
    name: '展示客栈：区域名齐全，三角形和绘制调用在预算内，墙有真实的窗洞',
    url: '/showcase-inn.html',
    async run({ page, check, ev }) {
      await open(page);
      // The budget covers completed game renders. Between renders GI also
      // submits probe cameras, which append to the same live r188 counters.
      const samples = await ev(() => new Promise(resolve => {
        const draws = [];
        const hook = engine.onRender(({ renderer }) => {
          const info = renderer.info.render;
          draws.push({ calls: info.drawCalls, triangles: info.triangles, passes: info.frameCalls });
          if (draws.length === 3) { hook.remove(); resolve(draws); }
        }, { when: 'after' });
      }));
      console.log('PROBE', JSON.stringify(await ev(() => ({ lights: engine.describe().showcaseInn.lights, sh: engine.describe().shadows, ex: engine.renderer.toneMappingExposure, sky: engine.describe().sky?.sun }))));
      const s = await ev(() => {
        const names = new Set(); let noRegion = [];
        window.showcaseInn.root.traverse(o => { if (o.userData?.region) names.add(o.userData.region); else if (o.isMesh) noRegion.push(o.name); });
        let pointLights = 0;
        engine.scene.traverse(o => { if (o.isPointLight || o.isSpotLight) pointLights++; });   // the sky module zeroes the engine's placeholder hemisphere light
        const description = engine.describe(), info = engine.renderer.info.render, pool = description.render.gi?.pool;
        return { names: [...names], noRegion, pointLights, poolLights: engine.gfx.lightPool.lights.length, d: description.showcaseInn,
          live: { calls: info.drawCalls, triangles: info.triangles, passes: info.frameCalls, gi: pool?.cpu, pending: pool?.pending } };
      });
      console.log('inn frame samples', JSON.stringify({ samples, after: s.live }));
      const missing = REGIONS.filter(r => !s.names.includes(r));
      check('第 4.3 节的区域名都有网格带 userData.region', missing.length === 0, `missing ${missing.join(',')}`);
      check('每个网格都带区域名', s.noRegion.length === 0, s.noRegion.slice(0, 5).join(','));
      check('三角形 <= 60 万', s.d.triangles <= 600000, `${s.d.triangles}`);
      check('绘制调用 <= 800', samples.length === 3 && samples.every(s => Number.isInteger(s.calls) && s.calls > 0 && s.calls <= 800), JSON.stringify(samples));
      check('场景里的点光、聚光正好是 14 盏灯的 lightPool 光（没有手设的补光）', s.pointLights === 14 && s.poolLights === 14, `${s.pointLights} ${s.poolLights}`);

      // a ray from the street (x = -5) along +x at 2.1 m: through the middle of each lobby window it travels past the wall (first hit inside the room, x > 0.7);
      // through the plain wall between two windows it stops at the wall face (x < 0.1). Meshes are merged but the walls are solids with holes, so this tells holes from walls.
      const hit = await ev(() => {
        const { THREE, root } = window.showcaseInn, rc = new THREE.Raycaster(), out = {};
        root.updateMatrixWorld(true);
        for (const [k, z] of [['w1', -5.9], ['w2', -3.4], ['w3', -0.9], ['wall', -4.65]]) {
          rc.set(new THREE.Vector3(-5, 2.1, z), new THREE.Vector3(1, 0, 0));
          const h = rc.intersectObject(root, true).find(i => i.object.material?.name !== 'glass');
          out[k] = h ? +h.point.x.toFixed(2) : null;
        }
        return out;
      });
      check('三扇大堂窗：射线穿过窗洞，第一个撞到的东西在室内（x > 0.7）', ['w1', 'w2', 'w3'].every(k => hit[k] > 0.7), JSON.stringify(hit));
      check('窗间的实墙：射线停在墙外面（x < 0.1）', hit.wall < 0.1, JSON.stringify(hit));
    },
  },
  {
    name: '展示客栈：大堂地板上的阳光斑比同材质的背阴处亮，太阳灯的方向跟着天空的太阳',
    url: '/showcase-inn.html',
    async run({ page, check, ev, frames }) {
      await open(page, '?cam=lobby_sunpatch&time=golden');
      await frames(6);
      // wool rug points in direct sun and in shade, found with rays against the scene's solids (glass ignored: the sashes are open);
      // both must be seen by the camera. Pixels are read back from the canvas and linearised: the same floor, lit by sun + sky or by sky alone.
      const r = await ev(() => {
        const { THREE, root } = window.showcaseInn, rc = new THREE.Raycaster(), cam = engine.camera, sun = engine.gfx.sky.sunDir.clone().normalize();
        root.updateMatrixWorld(true);
        const first = (/** @type {any} */ o, /** @type {any} */ d) => { rc.set(o, d); rc.far = 400; return rc.intersectObject(root, true).find(i => i.object.material?.name !== 'glass' && i.object.material?.name !== 'water'); };
        const lit = [], shade = [], size = engine.renderer.getSize(new THREE.Vector2());
        // wool rug points only: one material, so a pixel difference is light, not paint (the rug is in the sun band; chairs and the table cast shadows on it)
        for (let x = 1.0; x < 12.4; x += 0.2) for (let z = -7.2; z < 0.4; z += 0.2) {
          const onRug = x > 3.05 && x < 8.95 && z > -6.15 && z < -1.85;   // the rug and the oak boards are two materials: compare like with like (below)
          if (!onRug) continue;
          const p = new THREE.Vector3(x, 0.02, z), ndc = p.clone().project(cam);
          if (ndc.z > 1 || Math.abs(ndc.x) > 0.95 || Math.abs(ndc.y) > 0.95) continue;
          const toP = p.clone().sub(cam.position), seen = first(cam.position, toP.clone().normalize());
          if (!seen || seen.distance < toP.length() - 0.05) continue;   // something stands between the camera and the point
          (first(p, sun) ? shade : lit).push({ p, px: [Math.round((ndc.x + 1) / 2 * size.x), Math.round((1 - ndc.y) / 2 * size.y)] });
        }
        // pixel readout of the frame the engine just drew
        const src = engine.renderer.domElement, c = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height }), g = c.getContext('2d', { willReadFrequently: true });
        engine.dev.step(0.05); g.drawImage(src, 0, 0);
        const lin = (/** @type {number} */ v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        const Y = (/** @type {number[]} */ px) => { const d = g.getImageData(Math.round(px[0] * src.width / size.x), Math.round(px[1] * src.height / size.y), 1, 1).data; return 0.2126 * lin(d[0]) + 0.7152 * lin(d[1]) + 0.0722 * lin(d[2]); };
        const med = (/** @type {any[]} */ a) => { const y = a.map(q => Y(q.px)).sort((u, v) => u - v); return y[Math.floor(y.length / 2)]; };
        const d = engine.describe().sky;
        return { nLit: lit.length, nShade: shade.length, yLit: med(lit), yShade: med(shade), sun: d.sun.horizontalIlluminance, skyIrr: d.skyIrradiance };
      });
      const dirErr = await ev(() => { const l = engine.gfx.lights.sun, d = l.position.clone().sub(l.target.position).normalize(); return d.distanceTo(engine.gfx.sky.sunDir.clone().normalize()); });
      check('太阳灯的方向 = 天空太阳的方向（差 < 0.01）：低角度阳光才会从西窗进来', dirErr < 0.01, `${dirErr}`);
      check('大堂地板有阳光斑和背阴处两种点（都看得见）', r.nLit >= 5 && r.nShade >= 5, JSON.stringify(r));
      // physics: the patch gets sun + sky, the shade sky alone; floor sun irradiance (horizontal illuminance) over the sky's (mean of its rgb) gives the ratio, and a quarter of the excess is the bar
      const skyMean = (r.skyIrr.value[0] + r.skyIrr.value[1] + r.skyIrr.value[2]) / 3, need = 1 + 0.25 * r.sun / skyMean;   // 2.6 in scene units (7.46 sun + 4.6 sky over 4.6 sky); the tone curve compresses what the canvas holds, so a quarter of the excess is the bar
      check(`阳光斑处的像素亮度（线性）至少是背阴处的 ${need.toFixed(2)} 倍（1 + 四分之一的 太阳水平照度/天光照度；色调映射压缩了画面里的比值）`, r.yLit / r.yShade >= need, JSON.stringify({ ...r, ratio: r.yLit / r.yShade, need }));
    },
  },
  {
    name: '展示客栈：九个机位 op 切换后镜头真的动了，时刻词对应太阳高度',
    // 这一项加载页面五次（一次机位、四个时刻词），客栈页打开自动 GI 后每次加载多编译 GI 的采集管线（冷缓存下每次约 4 s），120 s 不够
    timeout: 240000,
    url: '/showcase-inn.html',
    async run({ page, check, ev, frames }) {
      await open(page);
      const seen = {};
      for (const name of VIEWS) {
        const ok = await ev(n => engine.ops.run('showcaseInn.view', { name: n }).ok, name);
        await frames(2);
        const r = await ev(() => { const p = engine.camera.position; return { view: engine.describe().showcaseInn.view, pos: [p.x, p.y, p.z].map(v => +v.toFixed(1)) }; });
        seen[name] = r.pos.join(',');
        check(`机位 ${name}：op 成功，describe 里的 view 对`, ok && r.view === name, JSON.stringify(r));
      }
      check('九个机位的位置互不相同', new Set(Object.values(seen)).size === 9, JSON.stringify(seen));
      const bad = await ev(() => engine.ops.run('showcaseInn.view', { name: 'nowhere' }));
      check('机位名写错：op 不执行并列出可用名字', !bad.ok && bad.code === 'unknownView', JSON.stringify(bad));
      for (const [word, deg] of [['afternoon', 35], ['golden', 8], ['blue', -4], ['night', -20]]) {
        await open(page, `?time=${word}`);
        await frames(2);
        const d = await ev(() => engine.describe().showcaseInn);
        check(`?time=${word}：太阳高度约 ${deg} 度，describe 记着时刻名`, Math.abs(d.sunElevationDeg - deg) < 2 && d.time === word, JSON.stringify(d));
      }
    },
  },
  {
    name: '展示客栈 S3：14 盏灯的光通量和色温按出处，kelvin 颜色进灯，闪烁在 30 和 144 帧下统计相同',
    url: '/showcase-inn.html',
    async run({ check }) {
      check('14 盏灯，名字不重复', LAMPS.length === 14 && new Set(LAMPS.map(l => l.name)).size === 14, String(LAMPS.length));
      const of = k => LAMPS.filter(l => l.kind === k);
      check('蜡烛：12 lm、1850 K（两盏）', of('candle').length === 2 && of('candle').every(l => l.lm === 12 && l.K === 1850));
      check('油灯、灯笼、壁灯：100 lm、2000 K', [...of('oil'), ...of('lantern'), ...of('sconce')].every(l => l.lm === 100 && l.K === 2000), JSON.stringify([...of('oil'), ...of('lantern'), ...of('sconce')].map(l => [l.name, l.lm, l.K])));
      check('壁炉火：两组，按燃料功率 x 蜡烛的 lm/W 估计（约 400 + 200 lm），1850 K', of('fire').length === 2 && of('fire').map(l => l.lm).join() === '416,208' && of('fire').every(l => l.K === 1850), of('fire').map(l => l.lm).join());
      check('每盏灯的颜色是它的 kelvin 的黑体色，亮度为 1', LAMPS.every(l => { const [r, g, b] = colorOf(l); return Math.abs(0.2126729 * r + 0.7151522 * g + 0.072175 * b - 1) < 1e-3; }));
      check('所有火焰的颜色比蓝大于 2.5 倍红（暖色）', LAMPS.every(l => { const [r, , b] = colorOf(l); return r > 2.5 * b; }));
      check('KINDS 里每个类型的闪烁幅度在 0 到 0.5 之间', Object.values(KINDS).every(k => k.amp > 0 && k.amp < 0.5));
      // flicker: the same signal sampled at 30 and at 144 frames per second over ten minutes (frame times jittered by +-40% of a frame, as real frames are)
      const stats = (fn, fps) => { let n = 0, sum = 0, sq = 0, seed = 1; const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
        for (let t = 0; t < 600; t += 1 / fps) { const v = fn(t + (rnd() - 0.5) * 0.8 / fps); sum += v; sq += v * v; n++; }
        const m = sum / n; return { m, sd: Math.sqrt(sq / n - m * m) }; };
      const rows = [];
      for (const [i, l] of LAMPS.entries()) {
        const f = flickerOf(l, i * 7 + 1), a = stats(f, 30), b = stats(f, 144);
        rows.push(`${l.name} mean ${a.m.toFixed(3)}/${b.m.toFixed(3)} sd ${a.sd.toFixed(3)}/${b.sd.toFixed(3)}`);
        check(`${l.name}：闪烁均值约 1（±2%），30 帧与 144 帧的均值差 < 2%、标准差差 < 10%`, Math.abs(b.m - 1) < 0.02 && Math.abs(a.m - b.m) < 0.02 && Math.abs(a.sd / b.sd - 1) < 0.1, rows[rows.length - 1]);
        let lo = Infinity; for (let t = 0; t < 60; t += 0.01) lo = Math.min(lo, f(t));
        check(`${l.name}：闪烁不会变负或熄灭（最小 > 1 - 幅度 - 1e-9）`, lo > 1 - l.amp - 1e-9, String(lo));
      }
      const g = flickerOf(LAMPS[0], 1); check('闪烁是时间的纯函数（同一 t 同一值）', g(12.345) === g(12.345));
    },
  },
  {
    name: '展示客栈 S3：页面里 describe 列出 14 盏灯的 lm 和 K，夜里灯都亮、总光通量对得上',
    url: '/showcase-inn.html',
    async run({ page, check, ev, frames }) {
      await open(page, '?time=night&cam=hearth');
      await frames(90);
      const r = await ev(() => {
        const d = engine.describe().showcaseInn, lights = engine.gfx.lightPool.lights;
        return { lamps: d.lamps, flux: lights.reduce((s, l) => s + l.intensity * 1000 * 4 * Math.PI, 0), colors: lights.filter(l => l.intensity > 0).map(l => [l.color.r, l.color.g, l.color.b]), lit: lights.filter(l => l.intensity > 0).length };
      });
      check('describe().showcaseInn.lamps 有 14 条，每条有 lm、kelvin、rgb、range', r.lamps.length === 14 && r.lamps.every(l => l.lm > 0 && l.kelvin >= 1667 && l.rgb.length === 3 && l.range > 0), JSON.stringify(r.lamps[0]));
      check('夜里 14 盏灯都亮（真光强度 > 0），每盏现在的亮度是满值的 0.6 到 1.4 倍（闪烁幅度内）', r.lit === 14 && r.lamps.every(l => l.now > 0.6 && l.now < 1.4), JSON.stringify(r.lamps.map(l => l.now)));
      const want = LAMPS.reduce((s, l) => s + l.lm, 0);
      check(`真灯的总光通量（强度 x 4pi）约等于声明的 ${want} lm（闪烁 ±15%）`, Math.abs(r.flux / want - 1) < 0.15, `${r.flux} vs ${want}`);
      check('真灯的颜色都是红 > 绿 > 蓝的暖色（kelvin 经 units.kelvin 写入）', r.colors.every(([cr, cg, cb]) => cr > cg && cg > cb), JSON.stringify(r.colors.slice(0, 2)));
    },
  },
  {
    name: '展示客栈 S4：?time=loop 走过三个时刻，太阳高度随 calendar 的时刻单调下降；到 20:30 回到 17:00',
    url: '/showcase-inn.html',
    async run({ page, check, ev, frames }) {
      await open(page, '?time=loop&cam=lobby_sunpatch');
      await frames(3);
      const first = await ev(() => { const d = engine.describe().showcaseInn; return { d: { time: d.time, loop: d.loop, clock: d.clock }, dayLength: engine.calendar.dayLength, url: location.search }; });
      check('describe 记着 time=loop 和循环的起止、时长', first.d.time === 'loop' && first.d.loop?.from === LOOP.from && first.d.loop?.to === LOOP.to && first.d.loop?.seconds === LOOP.seconds, JSON.stringify(first.d));
      check('页面地址保留 ?time=loop（刷新还是循环）', /time=loop/.test(first.url), first.url);
      const span = (parseInt(LOOP.to) + parseInt(LOOP.to.slice(3)) / 60 - parseInt(LOOP.from) - parseInt(LOOP.from.slice(3)) / 60) / 24;
      check(`calendar 的一天是 ${LOOP.seconds} 秒 / 钟面跨度（从 ${LOOP.from} 到 ${LOOP.to} 用 ${LOOP.seconds} 秒）`, Math.abs(first.dayLength * span - LOOP.seconds) < 0.5, `${first.dayLength}`);
      // the clock moves with real time: a second of frames later it reads later (same day, before the wrap)
      const rows = [];
      for (const clock of ['17:31', '18:15', '19:15']) {
        const r = await ev(c => { const [h, m] = c.split(':').map(Number); engine.calendar.timeOfDay = (h + m / 60) / 24; return null; }, clock);
        await frames(4);
        rows.push(await ev(() => { const d = engine.describe().showcaseInn; return { clock: d.clock, cal: engine.calendar.clock, deg: d.sunElevationDeg, daylight: +engine.calendar.daylight.toFixed(3) }; }));
      }
      const seen = rows.map(r => `${r.clock} ${r.deg} deg`).join(', ');
      check('至少三个时刻，describe 的时钟就是 calendar 的钟面', rows.length >= 3 && rows.every((r, i) => r.clock.slice(0, 4) === ['17:3', '18:1', '19:1'][i] && r.cal === r.clock), seen);
      check('太阳高度随时刻单调下降', rows.every((r, i) => i === 0 || r.deg < rows[i - 1].deg), seen);
      check('三个时刻的高度对上 TIMES 表（golden 8、blue -4、night -20，±2 度）', rows.every((r, i) => Math.abs(r.deg - [8, -4, -20][i]) < 2), seen);
      // at LOOP.to the calendar's own timer sends the clock back to LOOP.from
      const wrapped = await ev(async to => { await engine.time.skip({ to }); return engine.calendar.clock; }, LOOP.to);
      check('时钟走到终点时回到起点', wrapped.slice(0, 2) === LOOP.from.slice(0, 2) && wrapped < '17:30', wrapped);
    },
  },
  {
    name: '展示客栈 S4：describe().showcaseInn 带时刻、太阳高度、画质档和每项间接光的路径（low、high 都有，来自引擎 describe）',
    url: '/showcase-inn.html',
    async run({ page, check, ev, frames }) {
      for (const tier of ['low', 'high']) {
        await open(page, `?time=golden&preset=${tier}`);
        await frames(8);
        const r = await ev(() => ({ d: engine.describe().showcaseInn, render: engine.describe(['render']).render.gi, renderer: engine.describe(['renderer']).renderer }));
        const p = r.d.paths ?? {};
        check(`${tier}：时刻、钟面、太阳高度齐全`, r.d.time === 'golden' && /^\d\d:\d\d$/.test(r.d.clock) && typeof r.d.sunElevationDeg === 'number', JSON.stringify([r.d.time, r.d.clock, r.d.sunElevationDeg]));
        check(`${tier}：describe 记着请求的档 ${tier}，paths 里有预设名和设备的预设`, r.d.requestedPreset === tier && typeof p.preset === 'string' && typeof p.devicePreset === 'string', JSON.stringify([r.d.requestedPreset, p.preset, p.devicePreset]));
        if (tier === 'low') check('low：预设读回 low', p.preset === 'low', String(p.preset));
        check(`${tier}：路径来自引擎的 describe（漫反射方法、AO、太阳阴影与引擎读数一致）`,
          p.diffuse?.method === r.render.method && (p.sunShadow === 'off') === !r.render.sunShadow?.on && (p.ao === 'off' || p.ao.startsWith('held') || p.ao.startsWith(r.render.ao.effect)) && p.backend === r.renderer.backend, JSON.stringify(p));
        check(`${tier}：路径里有后端、漫反射、环境、AO、太阳阴影、后期效果表`, !!p.backend && !!p.diffuse?.environment && typeof p.ao === 'string' && typeof p.sunShadow === 'string' && Object.keys(p.post ?? {}).length > 0, JSON.stringify(p));
      }
    },
  },
  {
    name: '展示客栈 S4：落地灯和吧台油灯同样是 lightPool 里的真光、强度相同（夜景里落地灯看着暗是距离和火苗大小，不是没进池）',
    url: '/showcase-inn.html',
    async run({ page, check, ev, frames }) {
      await open(page, '?time=night&cam=lobby_sunpatch');
      await frames(60);
      const r = await ev(() => {
        const at = (x, y, z) => engine.gfx.lightPool.lights.find(l => Math.hypot(l.position.x - x, l.position.y - y, l.position.z - z) < 0.01);
        const cam = engine.camera.position, dist = l => cam.distanceTo(l.position);
        const f = at(3.5, 1.6, -6.7), b = at(11.25, 1.25, -5.2);
        return { f: f && { i: f.intensity, vis: f.visible, range: f.distance, d: dist(f) }, b: b && { i: b.intensity, vis: b.visible, range: b.distance, d: dist(b) } };
      });
      check('落地灯、吧台油灯都在池里亮着、可见', !!r.f && !!r.b && r.f.i > 0 && r.b.i > 0 && r.f.vis && r.b.vis, JSON.stringify(r));
      check('强度相同（都是 100 lm，闪烁 ±10% 内）', Math.abs(r.f.i / r.b.i - 1) < 0.25, JSON.stringify(r));
      check('截断距离远大于到机位的距离（不是被截断）', r.f.range > 5 * r.f.d, JSON.stringify(r));
      check('从大堂机位看，落地灯比吧台灯远一倍左右（平方反比差约 3-4 倍照度）', r.f.d / r.b.d > 1.6, JSON.stringify(r));
    },
  },
  {
    name: '展示客栈 S4：README 的系统名都存在（name() 形式的都是 threedog 的导出）',
    url: '/showcase-inn.html',
    async run({ check }) {
      const text = readFileSync(DIR + 'README.md', 'utf8'), names = [...new Set([...text.matchAll(/`([a-zA-Z][A-Za-z0-9]*)\(\)`/g)].map(m => m[1]))];
      const api = { ...await import('threedog'), ...await import('@threedog/kits') };
      check('README 里至少列了 6 个系统名', names.length >= 6, names.join(','));
      const missing = names.filter(n => !(n in api));
      check('每个 `name()` 都是 threedog 的导出', missing.length === 0, missing.join(','));
      for (const word of ['probes', 'ao', 'native', 'low', 'medium', 'high']) check(`README 提到 ${word}`, text.includes(word));
    },
  },
  {
    name: '展示客栈 S2：贴图的纹理 u 轴沿构件最长轴（立柱竖着走、横梁沿梁、地板沿长边）',
    url: '/showcase-inn.html',
    async run({ check }) {
      /** the geometry of a box of size s centred on c, flat, as Builder.add leaves it before worldUV */
      const boxGeo = (s, c) => { const g = new THREE.BoxGeometry(...s).toNonIndexed(); g.translate(...c); return g; };
      /** over the triangles whose plane contains world axis `axis` (not facing along it): u spans as far as the triangle does along that axis */
      const uAlong = (g, axis) => {
        const p = g.attributes.position, uv = g.attributes.uv, ok = [];
        for (let i = 0; i < p.count; i += 3) {
          const co = k => [p.getX(i + k), p.getY(i + k), p.getZ(i + k)], pts = [0, 1, 2].map(co);
          const nrm = new THREE.Vector3().crossVectors(new THREE.Vector3(...pts[1]).sub(new THREE.Vector3(...pts[0])), new THREE.Vector3(...pts[2]).sub(new THREE.Vector3(...pts[0]))).normalize();
          if (Math.abs(nrm.getComponent(axis)) > 0.5) continue;   // an end cap
          const span = arr => Math.max(...arr) - Math.min(...arr), du = span([0, 1, 2].map(k => uv.getX(i + k))), dw = span(pts.map(q => q[axis]));
          ok.push(Math.abs(du - dw) < 1e-6);
        }
        return ok.length > 0 && ok.every(Boolean);
      };
      const post = boxGeo([0.15, 3, 0.15], [4, 1.5, -3]), beam = boxGeo([4, 0.2, 0.2], [2, 3.5, 1]), floor = boxGeo([12, 0.3, 8], [6, -0.15, 0]), beamZ = boxGeo([0.2, 0.2, 5], [1, 3, 0]);
      for (const g of [post, beam, floor, beamZ]) worldUV(g);
      check('立柱（竖直，最长轴 y）：所有侧面三角形的 u 沿 y 变化', uAlong(post, 1));
      check('横梁（沿 x）：所有侧面三角形的 u 沿 x 变化', uAlong(beam, 0));
      check('沿 z 的梁：u 沿 z 变化', uAlong(beamZ, 2));
      check('地板（12 x 8 m，最长边 x）：侧面和顶面的 u 沿 x（板沿长边走，与修前一致）', uAlong(floor, 0));
      // the scan's size is kept: one metre along the long axis is one unit of u whatever the shape (tile = metres per repeat)
      // the +z face of the post (its two triangles): u spans the 3 m height
      const p = post.attributes.position, uv = post.attributes.uv; let maxU = -Infinity, minU = Infinity;
      for (let i = 0; i < p.count; i += 3) if ([0, 1, 2].every(k => Math.abs(p.getZ(i + k) - (-3 + 0.075)) < 1e-6)) for (let k = 0; k < 3; k++) { maxU = Math.max(maxU, uv.getX(i + k)); minU = Math.min(minU, uv.getX(i + k)); }
      check('立柱的 u 一米一个单位（3 m 高的柱在一个面上 u 跨 3）', Math.abs(maxU - minU - 3) < 1e-6, `${maxU - minU}`);
    },
  },
  {
    name: '展示客栈：engine.dev.inspect.hdr 读回线性帧（有限、非负、尺寸对、同机位两次平均一致、第 0 行是顶部）',
    url: '/showcase-inn.html?cam=street_dusk&time=afternoon',
    async run({ page, check, ev, frames }) {
      await open(page, '?cam=street_dusk&time=afternoon');
      await frames(3);
      const r = await ev(async () => {
        const a = await engine.dev.inspect.hdr({ width: 160, height: 90 }), b = await engine.dev.inspect.hdr({ width: 160, height: 90 });
        let bad = 0, neg = 0, ma = 0, mb = 0;
        for (let i = 0; i < a.data.length; i++) { if (!Number.isFinite(a.data[i])) bad++; else if (a.data[i] < 0) neg++; ma += a.data[i]; mb += b.data[i]; }
        return { width: a.width, height: a.height, n: a.data.length, bad, neg, meanDiff: Math.abs(ma - mb) / ma, hdrMax: Math.max(...a.data) };
      });
      check('线性帧尺寸对（160 x 90 RGBA float）', r.width === 160 && r.height === 90 && r.n === 160 * 90 * 4, `${r.width}x${r.height} ${r.n}`);
      check('全是有限数、没有负数', r.bad === 0 && r.neg === 0, `bad ${r.bad} neg ${r.neg}`);
      check('同一机位连画两次平均亮度一致（相对 2% 以内；灯会闪烁、烟在动，逐像素不要求）', r.meanDiff <= 0.02, `${r.meanDiff}`);
      check('午后街景：帧没有被色调映射截断（最大值超过 1）', r.hdrMax > 1, `max ${r.hdrMax}`);
      // the blue hour street: the sky is lit, the cobbles at the foot of the picture are in shade, so row 0 being the top shows as top > bottom
      await open(page, '?cam=street_dusk&time=blue'); await frames(3);
      const o = await ev(async () => {
        const a = await engine.dev.inspect.hdr({ width: 160, height: 90 }), row = y => { let s = 0; for (let x = 0; x < 160; x++) s += a.data[(y * 160 + x) * 4 + 1]; return s / 160; };
        let top = 0, bottom = 0; for (let y = 0; y < 8; y++) { top += row(y); bottom += row(89 - y); }
        return { top, bottom };
      });
      check('第 0 行是顶部：蓝调的天空行比脚下石板路行亮', o.top > o.bottom, `top ${o.top} bottom ${o.bottom}`);
    },
  },
];
