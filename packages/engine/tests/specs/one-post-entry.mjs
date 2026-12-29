// [guard] One way to add a post effect (docs/plans/done/2026-11-03-one-post-entry.md). engine.gfx.post.add takes a plain three.js Pass, a node
// function or an effect { name, create, node, fuse }; game code and a style pack all go through it, so every
// effect has a name and on / off through its handle. Why a guard: before, there were five entries (engine.gfx.post.addPass,
// add, patch, postAdd, plugins) with different on / off rules, and a pass that draws the scene was stacked after the engine's scene
// render (the scene drawn twice a frame). If a second entry comes back or any of these regresses, this fails.
// Page: perf city (WebGL); the WebGPU half runs on the post-webgpu page. Same format as the other files here.

export const specs = [
  {
    // the fuse is the reason add() goes through the engine at all: if a rewrite of the entry stops grouping, every light effect costs a full-screen pass again
    name: '[guard] engine.gfx.post.add: a fuse effect and its neighbor share one chain; a wrong shape adds nothing; engine.gfx.post.take() holds the chain; a settings restriction sits above the handle',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const p = engine.gfx.post, out = {}, err = f => { try { f(); return ''; } catch (e) { return e.message; } };
        engine.dev.halt();
        const before = p.list().length;
        const a = p.add({ name: 'gateA', slot: 'ldr', params: { k: 0.5 }, node: (color, { tsl: T, p: u }) => T.vec4(color.rgb.mul(u.k.add(T.hash(T.screenUV.x.mul(1000)).mul(0))), color.a) });
        const b = p.add({ name: 'gateB', slot: 'ldr', node: (color, { tsl: T }) => T.vec4(color.rgb.mul(0.9), color.a) });
        p.render(0.016);
        out.order = p._pipe.order.slice();
        a.set({ k: 0.25 }); out.uniform = a._u.k.value;
        out.same = p.get('gateA') === a;
        // the rollback: nothing of a wrong shape, a bad option or a failing node stays
        const n = p.list().length;
        out.wrong = [err(() => p.add({})), err(() => p.add(a, { owner: 'x' })), err(() => p.add({ name: 'bad', node: () => { throw new Error('no'); } })),
          err(() => p.add({ name: 'badFacts', node: c => c, facts: 'x' }))];   // facts is a function: a string once made describe() throw
        out.rolled = p.list().length === n && !p.get('bad') && !p.get('badFacts');
        const occupied = engine.mod.define('gfx.conflicting', { levels: ['low', 'high'], switch: null });
        const conflict = p.switchPoint('post.conflicting.enabled');
        conflict.setBase(false);
        const watchers = conflict._watchers.size;
        const failed = err(() => p.add({ name: 'conflicting', levels: { low: null }, node: c => c }));
        out.levelRollback = failed.includes('already a precision point') && conflict._watchers.size === watchers
          && !conflict.value() && !p._seq.has('conflicting');
        occupied.remove();
        const retry = p.add({ name: 'conflicting', node: c => c });
        retry.remove();
        out.retry = conflict._watchers.size === watchers;
        let refuse = false;
        const effect = p.add({ name: 'ownerRetry', node: c => { if (refuse) throw new Error('retry'); return c; } });
        const token = p.take(), key = p._pipe.key, stages = p._pipe.stages;
        refuse = true;
        out.failedReturn = !!err(() => token.remove()) && !p._own.on && p._pipe.key === key && p._pipe.stages === stages;
        refuse = false;
        token.remove();
        out.returned = p._own.on && p._pipe.stages.some(s => s.e === effect);
        effect.remove();
        out.describes = err(() => engine.describe());
        // the settings layer of post.<name>.enabled is above the handle's game layer
        const point = engine.mod.get('post.gateB.enabled');
        const hold = engine.mod('post.gateB.enabled', { owner: 'menu', layer: 'settings', set: false });
        out.held = b.enabled; b.enabled = true; out.stillHeld = b.enabled; hold.remove(); out.released = b.enabled;
        out.gameEntry = point.holders().map(h => `${h.owner}:${h.layer}`).join();
        // take(): the built chain stays through a chain change; remove() rebuilds
        const chain = p.take(); const owned = p._pipe.output; b.enabled = false; out.kept = p._pipe.output === owned;
        out.writer = engine._owned.get('post.chain').info().writer;
        chain.remove(); out.back = p._pipe.output !== owned && !p._pipe.order.includes('gateB');
        a.remove(); b.remove(); a.remove();
        out.clean = p.list().length === before;
        return out;
      });
      const j = JSON.stringify(r);
      check('two fuse effects added with add() run in order in the pipeline', r.order.includes('gateA') && r.order.includes('gateB'), j);
      check('set() writes the fuse param uniform in place', Math.abs(r.uniform - 0.25) < 1e-6, j);
      check('add() and get() give the same handle', r.same, j);
      check('a level conflict preserves the switch, order and listener count even after retry', r.levelRollback && r.retry, j);
      check('failed hand-back preserves the game chain and allows another try', r.failedReturn && r.returned, j);
      check('a wrong shape, an unknown option and a failing node throw and add nothing', r.wrong.every(Boolean) && r.wrong[3].includes('[post-effect]') && r.wrong[3].includes('facts') && !r.describes && r.wrong[0].includes('[post-effect]') && r.wrong[1].includes('owner') && r.rolled, j);
      check("a settings restriction holds the effect off over the handle's enabled = true, and ending it shows the game's choice", r.held === false && r.stillHeld === false && r.released === true && r.gameEntry === 'game:game', j);
      check('take() keeps the built chain through a change, writer manual:game; remove() rebuilds from the list', r.kept && r.writer === 'manual:game' && r.back, j);
      check('remove() twice is fine and leaves the chain as it was', r.clean, j);
    },
  },
  {
    name: '[guard] one post entry, post on WebGPU: node function and { node } effect through engine.gfx.post.add; remove() frees the nodes the engine built',
    url: '/tests/post-webgpu/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.postAddPass());
      console.log('  one post entry webgpu:', JSON.stringify({ leak: r.leak, both: r.both }));
      check('WebGPU: remove() of a node effect using ctx.display.bloom disposes its nodes (no leaked mip targets)', r.leak.built && r.leak.freed === 1 && r.leak.gone, JSON.stringify(r.leak));
      check('gpu: one { name, node } effect darkens the picture, and handle.enabled = false gives it back',
        r.both.gpu.on < r.both.gpu.base * 0.5 && Math.abs(r.both.gpu.off - r.both.gpu.base) < 1.5, JSON.stringify(r.both.gpu));
    },
  },
];
