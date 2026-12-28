// Adaptive quality's ladder (core/scene/adaptive.js, docs/plans/done/2026-11-09-quality-ladder.md). 不许绕开: one controller lowers the steps in order and
// raises them back in reverse, says what it lowered in the one perf notice, never back and forth on a step that rebuilds the chain, and what the game
// or the player decided (steps, an effect off) holds. Frames are fed by hand (engine._adapt), so no GPU and no timing luck decide the run.

export const specs = [
  {
    name: '[guard] quality-ladder: overload presses precision points down one level each, then the resolution; reports it; raises back in reverse; no flapping; the game and the player win (small town)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const w0 = console.warn; console.warn = () => {};
        const a = engine.view.adaptive, pr = () => engine.renderer.getPixelRatio() * engine.gfx.post.sceneScale;
        let PRESETS0 = null;
        try {
          engine.dev.halt();
          PRESETS0 = engine.gfx.quality._table;   // put back in finally
          engine.gfx.post.get('ao')?.remove();   // the engine's default ao effect is one more step of its own; this check is about the game's two effects
          // 8 frames of 125 ms = exactly one 1 s decision window; GPU time known, so cost alone decides (60 ms over a 16.7 ms budget, 3 ms well under)
          const win = cost => { for (let i = 0; i < 8; i++) engine._adapt(0.125, cost, false, cost); };
          const state = () => [...a.held.keys()].join(',') + '|' + pr();
          const fresh = () => { a.on = false; win(3); Object.assign(a, { on: true, target: 60, t: 0, good: 0, cooldown: 0, age: 10, costs: [], gpuCosts: [], gaps: [], refresh: Infinity, raisedAt: {}, wait: {}, notBefore: {}, steps: null }); engine.view.setPixelRatio(a.max); };
          // fxA has a level (its point gfx.fxA: low / high), fxB has none: no point, so no step, and nothing in the ladder ever switches it off
          const fake = (name, order, more) => ({ name, slot: 'ldr', order, params: { q: 1 }, ...more,
            node: (color, { tsl: T, p }) => T.vec4(color.rgb.mul(p.q), color.a) });
          const A = engine.gfx.post.add(fake('fxA', 1, { levels: { low: { q: 0.25 } } })), B = engine.gfx.post.add(fake('fxB', 2));
          engine.dev.step(1 / 30);   // a level is a step only once the effect's uniforms exist (a frame builds its chain): postfx.fxA's can() says so
          // a point no preset names runs at its top level and has no lower level to step to (render/graphics.js floorOf): the game's table names fxA on 'low'
          const table0 = engine.gfx.quality._table;
          engine.gfx.quality.rebase({ table: { ...table0, low: { ...table0.low, fxA: 'low' } } });
          const out = { max: a.max, min: a.min };

          // 1. default ladder under overload, one step per window: the registered steps (the post effects' levels, the engine's own sky and shadow steps), the resolution before 'shadows'
          fresh();
          const down = [];
          for (let i = 0; i < 80; i++) { win(60); down.push(state()); }
          out.down = down;
          out.aq = A.params.q; out.on = [A.enabled, B.enabled];
          out.notice = engine.dev.budget.notice();
          // 2. cheap frames: raised back in reverse (the resolution first, the first-lowered step last)
          const up = [];
          for (let i = 0; i < 600; i++) { win(3); const s = state(); if (s !== up[up.length - 1]) up.push(s); }
          out.first = down[0].split('|')[0]; out.up = up; out.back = { q: A.params.q, on: [A.enabled, B.enabled], ratio: pr(), held: a.held.size, notice: engine.dev.budget.notice() };

          // 3. flapping: fxA raised, overload again at once -> it waits longer before its next raise
          fresh();
          const first = down[0].split('|')[0];            // the step the ladder lowers first
          for (let i = 0; i < 80; i++) win(60);          // every step down
          let n = 0; while (a.held.has(first) && n++ < 600) win(3);   // until it, the first lowered and last raised, is raised
          const raisedAt = a.age;
          win(60);                                         // straight back down
          out.flap = { reheld: a.held.has(first), wait: (a.notBefore[first] ?? 0) - a.age, at: raisedAt };
          let t = 0; while (a.held.has(first) && t < 60) { win(3); t++; }
          out.flap.raisedAfter = t;

          // 4. the game's steps: only the resolution; the levels held before are put back on the next decision
          fresh();
          for (let i = 0; i < 80; i++) win(60);
          a.steps = ['resolution'];
          win(60);
          out.only = { q: A.params.q, on: [A.enabled, B.enabled], held: [...a.held.keys()] };
          a.steps = [];
          // the game's own write of the ratio it already has changes nothing (the ladder moved the renderer's ratio, not the shared value): a different one first
          engine.view.setPixelRatio(a.max - 0.05); engine.view.setPixelRatio(out.max); win(60); win(60);
          out.none = { ratio: pr(), held: a.held.size };
          // a game knob with a floor: lowered twice, then the ladder stops there; raised back twice
          let density = 1;
          a.steps = [{ name: 'grass', down: () => { if (density <= 0.5) return false; density -= 0.25; }, up: () => { density += 0.25; } }];
          win(60); win(60); win(60);
          out.grass = { density, text: engine.dev.budget.notice() };
          for (let i = 0; i < 30; i++) win(3);
          out.grass.back = density;
          let bad = null; try { a.steps = ['shadows']; } catch (e) { bad = e.code; }
          let twice = null; try { a.steps = ['resolution', 'resolution']; } catch (e) { twice = e.code; }
          let odd = null; try { engine.gfx.post.add(fake('fxC', 3, { levels: { low: { nope: 0 } } })); } catch (e) { odd = e.message; }
          out.errors = { bad, twice, odd, cAdded: !!engine.gfx.post.get('fxC') || engine.mod.has('gfx.fxC') };

          // 5. the game's own write while a level lowered the param
          fresh(); out.player = {};
          // fxA lowered by the ladder, then the game writes the param the level lowered: the game's lower value stays, a higher one is held at the level
          for (let i = 0; i < 80; i++) win(60);
          A.set({ q: 0.8 });
          out.player.lowered = A.params.q;
          for (let i = 0; i < 600; i++) win(3);
          out.player.after = { q: A.params.q, a: A.enabled, b: B.enabled };
          // 6. turning it off puts every level back at once
          fresh();
          for (let i = 0; i < 80; i++) win(60);
          a.on = false; win(3);
          out.off = { q: A.params.q, on: [A.enabled, B.enabled], held: a.held.size };
          return out;
        } finally { for (const n of ['fxA', 'fxB', 'fxC']) engine.gfx.post.get(n)?.remove(); if (PRESETS0) engine.gfx.quality.rebase({ table: PRESETS0 }); a.on = false; a.steps = null; engine.view.setPixelRatio(a.max); console.warn = w0; }
      });
      const J = JSON.stringify;
      const d = r.down, res = (s) => +s.split('|')[1];
      check('first step: one precision step, resolution untouched', d[0].split('|')[0] !== '' && !d[0].includes(',') && res(d[0]) === r.max, J(d.slice(0, 2)));
      const firstRes = d.findIndex(s => res(s) < r.max);
      check('the registered steps go first (fxA\'s level among them), then the resolution down to its floor', firstRes > 0 && d[firstRes - 1].includes('postfx.fxA') && Math.abs(res(d[d.length - 1]) - r.min) < 0.011, J([d[firstRes - 1], d[firstRes], d[d.length - 1]]));
      check('lowered means lower precision, never less picture: fxA at its level value, both effects still on', r.aq === 0.25 && r.on[0] === true && r.on[1] === true, J([r.aq, r.on]));
      check('one notice line names the resolution and every level and why', /lowered automatically: resolution [\d.]+ -> 0\.6, .*fxA.*\(frames cost 60\.0 ms of a 16\.7 ms budget/.test(r.notice ?? ''), String(r.notice));
      const u = r.up;
      // the ladder lowers post, effects, lighting, the resolution, then shadows: raised back the other way round, the step lowered first comes back last
      check('raised in reverse: the first-lowered step stays held to the end, the resolution is back before it', u[u.length - 1] === `|${r.max}` && u.slice(0, -1).every(s => s.split('|')[0].split(',').includes(r.first)) && res(u[u.length - 2]) === r.max && u[0].includes('shadows.sun') && !u[1].includes('shadows.sun'), J(u.slice(0, 3).concat(u.slice(-3))));
      check('all the way back: params, effects, ratio, and the notice is gone', r.back.q === 1 && r.back.on.every(Boolean) && r.back.ratio === r.max && r.back.held === 0 && !/lowered/.test(r.back.notice ?? ''), J(r.back));
      check('a step that comes straight back down waits longer before its next raise', r.flap.reheld && r.flap.wait >= 14 && r.flap.raisedAfter >= 14, J(r.flap));
      check('the game keeps only the resolution: what the ladder held is put back, the effects are left alone', r.only.q === 1 && r.only.on.every(Boolean) && r.only.held.length === 0, J(r.only));
      check('steps = []: nothing is lowered', r.none.ratio === r.max && r.none.held === 0, J(r.none));
      check('a game knob: lowered until it says floor, named with its count, raised back', r.grass.density === 0.5 && /lowered automatically: grass x2/.test(r.grass.text ?? '') && r.grass.back === 1, J(r.grass));
      check('a wrong step and a step twice throw engine-misuse; levels naming a param the effect lacks throw, nothing added', r.errors.bad === 'engine-misuse' && r.errors.twice === 'engine-misuse'
        && /nope/.test(r.errors.odd ?? '') && !r.errors.cAdded, J(r.errors));
      check('a param the game set while it was lowered is the game\'s: the level holds it down, the restore gives it back whole', r.player.lowered === 0.25 && r.player.after.q === 0.8 && r.player.after.a === true, J(r.player));
      check('adaptive.on = false puts every level back at once (to the 0.8 the game wrote in 5)', r.off.q === 0.8 && r.off.on.every(Boolean) && r.off.held === 0, J(r.off));
    },
  },
  {
    // a step is the object the game gave, not its name: a new { name: 'grass' } after a reload used to inherit the old one's held notches, so raising called the old up()
    name: 'quality-ladder: a game step replaced by a new one of the same name: the old one is raised back first, the new one starts clean (small town)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const a = engine.view.adaptive;
        try {
          engine.dev.halt();
          const win = cost => { for (let i = 0; i < 8; i++) engine._adapt(0.125, cost, false, cost); };
          a.on = false; win(3);
          Object.assign(a, { on: true, target: 60, t: 0, good: 0, cooldown: 0, age: 10, costs: [], gpuCosts: [], gaps: [], refresh: Infinity, raisedAt: {}, wait: {}, notBefore: {} });
          const knob = () => { const k = { v: 1, step: { name: 'grass', down: () => { if (k.v <= 0.5) return false; k.v -= 0.25; }, up: () => { k.v += 0.25; } } }; return k; };
          const old = knob(), neu = knob();
          a.steps = [old.step];
          win(60); win(60);
          const lowered = old.v;
          a.steps = [neu.step];
          win(60);
          const swapped = { old: old.v, neu: neu.v };
          for (let i = 0; i < 40; i++) win(3);
          return { lowered, swapped, back: { old: old.v, neu: neu.v } };
        } finally { a.on = false; a.steps = null; engine.view.setPixelRatio(a.max); }
      });
      const J = JSON.stringify(r);
      check('the old step is raised back as soon as the new one replaces it', r.lowered === 0.5 && r.swapped.old === 1, J);
      check('raising works the new step, never the old one past where it started', r.back.old === 1 && r.back.neu === 1, J);
    },
  },
  {
    // a host that sizes its own picture (native: the upscaler's render preset) answers canAdaptResolution() false: the resolution step is the host's (none here), the renderer's pixel ratio stays
    name: 'quality-ladder: a host that cannot adapt resolution: heavy frames leave the render scale, describe says why (small town)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const w0 = console.warn; console.warn = () => {};
        const a = engine.view.adaptive, pr = () => engine.renderer.getPixelRatio() * engine.gfx.post.sceneScale, can = engine.host.canAdaptResolution;
        try {
          engine.dev.halt();
          a.on = true; Object.assign(a, { target: 60, t: 0, good: 0, cooldown: 0, age: 10, costs: [], gpuCosts: [], gaps: [], refresh: Infinity });
          const start = pr(), out = { start };
          engine.host.canAdaptResolution = () => false;
          for (let i = 0; i < 80; i++) engine._adapt(0.125, 60, false, 60);
          out.cannot = { ratio: pr(), lowered: a.lowered, held: a.held.size, notice: engine.dev.budget.notice(), scale: engine.describe().render.scale };
          // control: the resolution alone as the ladder, on a host that can adapt it
          engine.host.canAdaptResolution = can;
          a.steps = ['resolution'];
          for (let i = 0; i < 80; i++) engine._adapt(0.125, 60, false, 60);
          out.can = { lowered: a.lowered, ratio: pr() };
          return out;
        } finally { engine.host.canAdaptResolution = can; a.steps = null; a.on = false; engine._adapt(0.125, 0, false, 0); engine.view.setPixelRatio(a.max); console.warn = w0; }   // the call lets the controller put back the other steps it lowered while the host could not move the resolution
      });
      const J = JSON.stringify(r);
      check('a host that cannot adapt: 10 s of heavy frames leave the render scale where it is (the host sizes it), the other steps lower and the notice names them', r.cannot.ratio === r.start && !r.cannot.lowered && r.cannot.held > 0 && /lowered automatically/.test(r.cannot.notice ?? ''), J);
      check('describe().render.scale says the host sizes the picture and adaptive is running', r.cannot.scale.hostSizesPicture === true && r.cannot.scale.adaptive === true, J);
      check('control: the same frames with a host that can adapt do lower the scale', r.can.lowered === true && r.can.ratio < r.start, J);
    },
  },
];
