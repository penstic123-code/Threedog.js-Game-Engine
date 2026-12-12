// [guard] 2026-11-28 审查 P2（world / debug / content 一组）：每条对应审查报告的一个编号，修复前都会失败。
// 一个页面里跑完，不另开浏览器：参数写错的现在在调用处抛带码的错，而不是静默或之后抛 TypeError。
import { Calendar } from '../../modules/calendar/Calendar.js';
import { fadeBand } from '../../modules/vegetation/nearFade.js';
import { Pose } from '../../core/scene/pose.js';

export const specs = [
  {
    name: '[guard] audit P2 world: wrong arguments throw coded errors at the call (ground, pose, url, content, grids, terrain, triggers, swarm, particles, settings)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      // 纯函数 / 类：不要引擎
      const cal = (o) => { try { return new Calendar({ time: { now: () => 0 } }, o).day; } catch (e) { return e.code; } };
      check('R12-2 calendar day 0 / -3 / 1.5 throws calendar-option; day 1 still works', cal({ day: 0 }) === 'calendar-option' && cal({ day: -3 }) === 'calendar-option' && cal({ day: 1.5 }) === 'calendar-option' && cal({ day: 3 }) === 3);
      const c = new Calendar({ time: { now: () => 0 } }, {}); let e1 = null; try { c.day = 0; } catch (e) { e1 = e.code; }
      check('R12-2 calendar.day = 0 throws and keeps the day', e1 === 'calendar-option' && c.day === 1, String(e1));
      let e2 = null; try { fadeBand(undefined, true, 0, 32); } catch (e) { e2 = e; }
      check('R11-4 maxRing 0 names maxRing, not a fade the game never wrote', e2?.code === 'vegetation-option' && /maxRing/.test(e2.message), String(e2?.message));
      check('R08-6 Pose.parse rejects a fov of 0 / 500 / NaN, accepts 60', Pose.parse('0,5,5,0,0,0,0') === null && Pose.parse('0,5,5,0,0,0,500') === null && Pose.parse('0,5,5,0,0,0,60')?.fov === 60);

      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, out = {};
        const err = f => { try { f(); return null; } catch (e) { return e.code || String(e.message); } };
        const aerr = async f => { try { await f(); return null; } catch (e) { return e.code || String(e.message); } };
        const E = mk(T.createEngine, 'audit-p2-world');
        E.use(T.world(), T.terrain({}), T.triggers(), T.particles(), T.settings(), T.content(), T.grids());
        await E.start();
        out.water = err(() => E.ground.addWater({ position: [0, 0, 0], radius: 5 }));
        out.waterOk = err(() => E.ground.addWater({ position: [0, 0, 0], radius: 5, level: 1 }).remove());
        out.ground = err(() => E.ground.set({ height: 3 }));
        out.viewFov = ['wide', 0, 500].map(fov => err(() => E.dev.pose({ position: [0, 5, 5], fov })));
        out.viewOk = err(() => E.dev.pose({ position: [0, 5, 5], fov: 60 }).remove());
        out.pos = await Promise.all(['40', 'a,b'].map(p => aerr(() => E.dev.state.apply({ pos: p }))));
        out.content = await Promise.all([5, () => 1].map(p => aerr(() => E.content.load(p))));
        const zone = trigger => E.world.add({ kind: 'zone', position: [0, 0, 0], trigger });
        out.trig = [err(() => zone({ shape: 'sphare' })), err(() => zone({ shape: 'box', size: 3 }))];
        out.trigOk = err(() => zone({ shape: 'box', size: [2, 2, 2] }).remove());
        out.attach = [err(() => E.gfx.particles.attach('p2fx', undefined)), err(() => E.gfx.particles.attach('p2fx', { x: 0, y: 0, z: 0 }))];
        out.preset = err(() => E.settings.applyPreset('hgih'));
        // 参数是 undefined = 没给：缓冲区仍有长度
        E.gfx.particles.define('p2fx', { max: undefined });
        out.max = E.gfx.particles.effects.get('p2fx').max;
        // grids 存档部分
        out.grids = err(() => E.grids?.fromJSON?.(5) ?? 'none');
        // watch：Vector3 移除后再 watch，写 x 要到达新记录
        const o = { pos: new T.THREE.Vector3() };
        const h = E.dev.watch('p2.pos', o, 'pos'); h.remove();
        out.freed = ['x', 'y', 'z'].map(k => 'get' in Object.getOwnPropertyDescriptor(o.pos, k));
        E.dispose();
        return out;
      });
      check('R08-5 a circle water body without level throws module-params', r.water === 'module-params' && r.waterOk === null, JSON.stringify([r.water, r.waterOk]));
      check('R08-5 setGround({ height: 3 }) throws module-params', r.ground === 'module-params', String(r.ground));
      check('R08-6 dev.pose with a bad fov throws pose-define, a good one passes', r.viewFov.every(c => c === 'pose-define') && r.viewOk === null, JSON.stringify(r.viewFov));
      check('R08-7 applyState pos "40" / "a,b" is refused with state-value', r.pos.every(c => c === 'state-value'), JSON.stringify(r.pos));
      check('R10-4 content.load(5 / function) throws content-pack (no argument is an empty load, on purpose)', r.content.every(c => c === 'content-pack'), JSON.stringify(r.content));
      check('R13-1 a trigger part with a misspelt shape or a numeric size throws module-params', r.trig.every(c => c === 'module-params') && r.trigOk === null, JSON.stringify(r.trig));
      check('R22-2 particles.attach with undefined / a plain position throws module-params', r.attach.every(c => c === 'module-params'), JSON.stringify(r.attach));
      check("R22-4 settings.applyPreset('hgih') throws settings-row", r.preset === 'settings-row', String(r.preset));
      check('R22-1 an effect with max: undefined keeps the default capacity', r.max > 0, String(r.max));
      check('R08-1 a removed watch on a Vector3 frees every component accessor', r.freed.every(f => f === false), JSON.stringify(r.freed));
      check('R10-5 grids part rejects a number payload with save-bad-record', r.grids === 'save-bad-record', String(r.grids));
    },
  },
];
