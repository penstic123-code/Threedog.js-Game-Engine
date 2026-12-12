// [guard] 2026-11-28 审查 P1 引擎修复（Node 端检查，不开浏览器）：每条对应审查报告里的一个编号，修复前都会失败。
import { Calendar } from '../../modules/calendar/Calendar.js';

export const specs = [
  {
    // R12-1：timeOfDay 写入时钟字符串曾静默变成 NaN，之后天数、季节、计时全坏
    name: '[guard] calendar: timeOfDay rejects a clock string or NaN with a coded error and keeps the time',
    url: '/tests/threads/',
    async run({ check }) {
      const cal = new Calendar({ time: { now: () => 0 } }, { time: '06:00' });
      let err = null;
      try { cal.timeOfDay = '18:00'; } catch (e) { err = e; }
      check('a clock string throws calendar-option and names parseClock', err?.code === 'calendar-option' && /parseClock/.test(err.message), String(err?.message));
      check('the time stays as it was', cal.clock === '06:00', cal.clock);
      cal.timeOfDay = 0.75;
      check('a number still sets the time', cal.clock === '18:00', cal.clock);
    },
  },
  {
    // R11-1：游戏自己建的 kind 'npc' 记录（没有 npcs 模块写的 nav）存档后读不回来，报“存档被手改”
    name: "[guard] world save: a game's own record of kind 'npc' (no nav) saves and loads",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'audit-npc-kind');
        E.use(T.world());
        await E.start();
        E.world.add({ id: 'guard-1', kind: 'npc', position: [0, 0, 0], mood: 'calm' });
        let err = null;
        try {
          E.saves.save('audit-npc'); await E.saves.flush();
          E.world.set('guard-1', { mood: 'angry' });
          await E.saves.load("audit-npc");
        } catch (e) { err = e.message; }
        const mood = E.world.get('guard-1')?.mood;
        E.dispose();
        return { err, mood };
      });
      check('the save loads and the record comes back as saved', !r.err && r.mood === 'calm', JSON.stringify(r));
    },
  },
  {
    // R09-2：setup 时 engine.add(obj, { save: true }) 没给 id，存档提示却说“玩的时候加的、做成模板”，原因和办法都错
    name: '[guard] saves.save() warning names the true cause for a setup object without an id',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'audit-unsaved');
        const warns = [], w0 = console.warn;
        console.warn = (...a) => { warns.push(a.join(' ')); w0(...a); };
        try {
          E.add(new threedogThreads.THREE.Object3D(), { save: true });   // setup, no id
          await E.start();
          E.saves.save('audit-unsaved'); await E.saves.flush();
        } finally { console.warn = w0; }
        E.dispose();
        return warns.find(w => w.startsWith('saves.save()'))?.split(' [thing-unsaved]')[0] ?? null;   // the hint table's general fix (both causes) follows the code
      });
      check('the save-time warning says no stable id and gives the id fix, not "during play" / template', !!r && /no stable id/.test(r) && /\{ id: 'name' \}/.test(r) && !/during play|template/.test(r), String(r));
    },
  },
  {
    // R10-1：大墙盒被切成几十块，超过 Detour 64 个待处理请求的部分被丢掉，路径穿墙
    name: '[guard] nav: a wall box cut into more than 64 obstacle pieces blocks paths everywhere (no piece dropped)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pathNow = async (E, a, b, o = {}) => { let r; E.characters.findPath(a, b, (path, status) => { r = { path, status }; }, o); for (let i = 0; i < 2000 && !r; i++) E.dev.step(1 / 60, { render: false, describe: false }); return o.detailed ? r : r?.path; };
        const { createEngine, world, colliders, characters, level, nav, THREE } = threedogThreads;
        const g = new THREE.Group(), floor = new THREE.Mesh(new THREE.PlaneGeometry(120, 120).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial());
        g.add(floor);
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'audit-nav-big' });
        E.use(world(), colliders(), characters(), level({ scene: g }), nav());
        await E.start();
        for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
        E.colliders.add({ shape: 'box', position: [0, 0, 0], size: [40, 6, 40] });   // about 81 pieces at the defaults
        E.dev.step(1 / 60, { render: false });
        // straight down x = 18: the column whose pieces came after the 64th request
        const path = await pathNow(E, { x: 18, z: -30 }, { x: 18, z: 30 }) ?? [];
        let inside = 0;
        for (let i = 1; i < path.length; i++) for (let t = 0; t <= 1; t += 0.05) {
          const x = path[i - 1].x + (path[i].x - path[i - 1].x) * t, z = path[i - 1].z + (path[i].z - path[i - 1].z) * t;
          if (Math.abs(x) < 19 && Math.abs(z) < 19) inside++;
        }
        E.dispose();
        return { ready: true, n: path.length, inside };
      });
      check('the path goes around the whole box', r.n > 1 && r.inside === 0, JSON.stringify(r));
    },
  },
];
