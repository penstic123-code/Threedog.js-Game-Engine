// Durability guards (docs/plans/done/2026-11-02-durability-fixes.md items 4, 5, 8, 9; item 3 is in threads.mjs). Same format as the other files here.
// Each item is a "do not bypass" check: dispose gives the WebGL context back, adaptive resolution judges frame cost (startup, compiles and a 30 Hz
// display never lower it), a silent net link closes through the heartbeat, a missing sound names its path with asset-load, an uncaught rejection is seen.

export const specs = [
  {
    name: 'durability-engine: adaptive resolution -- startup hitch, compile frames and a locked 30 Hz display keep the scale; real overload lowers it and it recovers (small town)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const w0 = console.warn; console.warn = () => {};
        try {
          engine.dev.halt();
          const a = engine.view.adaptive, pr = () => +(engine.renderer.getPixelRatio() * engine.gfx.post.sceneScale).toFixed(2);   // pr: the ratio the scene is drawn at (buffer x scene scale): below the whole ratio the buffer stays and the post chain upscales (core/scene/pixelRatio.js writeRatio)
          // steps: only the resolution: this guard is about when a frame counts as overload; the default ladder presses precision points down first and would take many windows before the scale moves
          const fresh = () => { Object.assign(a, { on: true, target: 60, t: 0, good: 0, cooldown: 0, lowered: false, from: null, age: 0, costs: [], gpuCosts: [], gaps: [], refresh: Infinity, steps: ['resolution'] }); engine.view.setPixelRatio(a.max); };
          // feed(seconds, frame interval s, cost ms or i => ms, compiled i => bool, GPU ms or null)
          const feed = (secs, gap, cost, compiled = () => false, gpu = null) => { for (let t = 0, i = 0; t < secs; t += gap, i++) engine._adapt(gap, typeof cost === 'function' ? cost(i) : cost, compiled(i), gpu); };
          const out = { max: a.max };
          fresh(); feed(1.2, 0.15, 140); feed(4, 1 / 60, 4); out.hitch = pr();                                // 1.2 s of 150 ms frames right after ready (GRACE is 1.5 s)
          fresh(); a.age = 10; feed(5, 1 / 60, i => i % 10 ? 4 : 300, i => i % 10 === 0); out.compiles = pr();   // every 10th frame compiles shaders
          fresh(); feed(12, 1 / 30, 6); out.locked = pr();                                                       // display never faster than 30 Hz, cheap frames
          fresh(); feed(4, 1 / 60, 3); feed(12, 1 / 30, 6, () => false, 6); out.gpuCheap = pr();              // 30 fps but GPU timer says frames are cheap
          fresh(); feed(4, 1 / 60, 4); feed(3, 0.034, 30, () => false, 30); out.low = pr(); out.lowered = a.lowered;              // 30 ms frames on a 60 Hz display
          feed(90, 1 / 60, 4); out.back = pr();                                                                  // cheap again: raises back to max
          fresh(); feed(4, 1 / 60, 4); feed(3, 1 / 30, 5); out.missing = pr();                                  // no GPU timer, 60 Hz seen, now 30 fps: no pixel evidence
          fresh(); a.age = 10; feed(5, 0.034, 30, () => false, 3); out.cpuBound = pr();
          a.on = false; a.steps = null; engine.view.setPixelRatio(a.max);
          return out;
        } finally { console.warn = w0; }
      });
      check('startup hitch in the grace period does not lower the scale', r.hitch === r.max, JSON.stringify(r));
      check('shader compile frames are not judged', r.compiles === r.max, JSON.stringify(r));
      check('a display locked at 30 Hz with cheap frames is not overload (no GPU timer)', r.locked === r.max, JSON.stringify(r));
      check('with GPU time known, a slow interval with cheap frames is not overload', r.gpuCheap === r.max, JSON.stringify(r));
      check('measured GPU overload lowers the scale', r.low < r.max && r.lowered, JSON.stringify(r));
      check('it recovers to max once frames are cheap again', r.back === r.max, JSON.stringify(r));
      check('missing GPU timestamps or a CPU bottleneck leave resolution alone', r.missing === r.max && r.cpuBound === r.max, JSON.stringify(r));
    },
  },
  {
    name: 'durability-engine: dispose releases the GPU context -- keepContext keeps it, released canvas refuses reuse, unknown dispose option throws (threads test page)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogThreads;
        const mk = (canvas, more = {}) => createEngine({ canvas, headless: true, ui: { loading: false }, urlState: false, threads: false, ...more });
        const gls = [];
        for (let i = 0; i < 6; i++) { const E = mk(document.createElement('canvas')); await E.start(); gls.push(E.renderer.backend?.gl ?? null); E.dispose(); }
        const c = document.createElement('canvas'), K = mk(c);
        await K.start();
        K.dispose({ keepContext: true });
        const glK = K.renderer.backend?.gl;
        const kept = glK ? !glK.isContextLost() : true;
        const K2 = mk(c); await K2.start(); K2.dispose();
        let reuse = null; try { mk(c); } catch (e) { reuse = e.code; }
        const B = mk(document.createElement('canvas'));
        let badOpt = null; try { B.dispose({ keep: true }); } catch (e) { badOpt = e.code; } finally { B.dispose(); }
        const own = new THREE.WebGPURenderer({ canvas: document.createElement('canvas') });
        const { render, dispose } = own, reset = own.info.autoReset, shader = own.debug.onShaderError;
        const builder = own.debug.onNodeBuilderCreated, convert = own.library.fromMaterial;
        const hooksRestored = () => own.debug.onNodeBuilderCreated === builder && own.library.fromMaterial === convert;
        let released = 0, restored, second;
        own.dispose = () => { ++released; };
        try {
          const first = mk(own.domElement, { renderer: own }); await first.start();
          const later = () => {};
          own.onDeviceLost = later;
          first.dispose(); first.dispose();
          restored = own.render === render && own.onDeviceLost === later && own.info.autoReset === reset && own.debug.onShaderError === shader && hooksRestored();
          const next = mk(own.domElement, { renderer: own }); await next.start();
          const before = next._ownFrame.outside;
          own.render(next.scene, next.camera);
          second = next._ownFrame.outside - before;
          next.dispose();
          restored &&= hooksRestored();
        } finally { own.dispose = dispose; await own.dispose(); }
        return { live: gls.filter(g => g && !g.isContextLost()).length, kept, reuse, badOpt, released, restored, second };
      });
      check('create / dispose cycles leave no live WebGL2 context', r.live <= 1, JSON.stringify(r));
      check('dispose({ keepContext: true }) keeps it, and a new engine works on that canvas', r.kept, JSON.stringify(r));
      check('a released canvas refuses a new engine with canvas-released', r.reuse === 'canvas-released', JSON.stringify(r));
      check('unknown dispose option fails with dispose-options', r.badOpt === 'dispose-options', JSON.stringify(r));
      check('a borrowed renderer and the owner’s later callback survive both teardowns', r.released === 0 && r.restored, JSON.stringify(r));
      check('the next engine sees the owner draw exactly once', r.second === 1, JSON.stringify(r));
    },
  },
  {
    name: 'durability-engine: net heartbeat -- a silently dead link emits close on the client and leave on the host; a healthy quiet link stays up (net test page)',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { fakeNetwork, makeCoop } = threedogCoop;
        const wire = fakeNetwork({ manual: true, latency: 40 });
        const H = await makeCoop('host', wire.host());
        const t = wire.connect({ heartbeat: 500 });
        const A = await makeCoop('client', t);
        const go = ms => { for (let s = 0; s < ms; s += 1000 / 60) { wire.advance(1000 / 60); for (const e of [H, A]) e.dev.step(1 / 60, { render: false }); } };
        const closes = []; A.events.on('net:close', () => closes.push(wire.now));
        go(1000);
        const up = A.net.connected && H.net.peers.length === 1;
        go(5000);
        const stillUp = A.net.connected && closes.length === 0;
        t.cut(); const cutAt = wire.now;
        go(3000);
        const out = { up, stillUp, closes: closes.length, after: closes[0] - cutAt, peers: H.net.peers.length, connected: A.net.connected };
        A.net.reconnect(wire.connect({ key: t.key, heartbeat: 500 })); go(1500);
        out.again = A.net.connected && H.net.peers.length === 1;
        H.dispose(); A.dispose();
        return out;
      });
      check('connected, and still connected after 5 s with pings only', r.up && r.stillUp, JSON.stringify(r));
      check('silent link: exactly one close on the client, 1-2.1 s after the cut (3 heartbeats after the last pong)', r.closes === 1 && r.after >= 1000 && r.after <= 2100 && !r.connected, JSON.stringify(r));
      check('the host drops the peer too', r.peers === 0, JSON.stringify(r));
      check('engine.net.reconnect with the old key brings it back', r.again, JSON.stringify(r));
    },
  },
  {
    name: 'durability-engine: a missing sound fails with asset-load naming the path; an uncaught rejection shows once in describe().unhandled (audio test page)',
    url: '/tests/audio/',
    expectErrors: /404|Not Found|nothing caught it/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const err = async p => { try { await p; return null; } catch (e) { return { code: e.code, message: e.message }; } };
        const ext = await err(engine.audio.load('/nope/missing-sound.ogg'));
        const bare = await err(engine.audio.load('nope-missing-sound'));
        const before = engine.describe().unhandled ?? null;
        engine.audio.play('/nope/uncaught-a.ogg'); engine.audio.play('/nope/uncaught-b.ogg');   // the game forgot to catch: two rejections (either 404 may come back first)
        await __t.until(() => (engine._unhandled?.count ?? 0) >= 2, 5000).catch(() => {});
        return { ext, bare, before, after: engine.describe().unhandled ?? null, frozen: engine.time.frozen };
      });
      check('404 file: asset-load with the path', r.ext?.code === 'asset-load' && /missing-sound\.ogg/.test(r.ext.message), JSON.stringify(r.ext));
      check('dev server HTML answer: asset-load says not found, not "Unable to decode"', r.bare?.code === 'asset-load' && /nope-missing-sound/.test(r.bare.message) && /not found|404/.test(r.bare.message), JSON.stringify(r.bare));
      check('uncaught rejection: describe().unhandled has the first error and counts the rest, gameplay not frozen', !r.before && r.after?.code === 'asset-load' && /uncaught-[ab]/.test(r.after.message) && r.after.count === 2 && !r.frozen, JSON.stringify(r));
    },
  },
];
