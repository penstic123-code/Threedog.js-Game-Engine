// GI volumes (render/gi.js, render/giPool.js, render/giPoolNode.tsl.js, the "indirect-owner" patch) and inspect gi (core/inspect/InspectGi.js). Page: tests/gi-volume, a closed box room with a
// window on a sunlit ground. Before the volume the room has only the roof-blind sky light: the floor deep inside is as bright as the floor by the window and inspect gi
// says ✗ with a box for the room. One line, gi.add({ kind: 'volume', fit: room }), fits the box to the inner walls, bakes, and the light gets a direction: the window side
// brighter than the deep corner, and the sky light no longer counted on top (bounce 0 leaves the volume's pixels with what the volume does not vouch for).
export const specs = [
  {
    // a volume the game adds before start(): the pool's light is in the scene before the startup compile (render/gi.js _beforeCompile), so the lit materials are
    // built once with it, not again in the first frame. The bake's stand-in sun (gi:bake-sun) swaps the scene's sun for the captures: a light set of its own
    name: 'gi volume added before start: the startup compile sees the GI light, no later light set of the scene adds it; without a volume nothing GI is built',
    url: '/tests/gi-volume/index.html?early',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => engine.describe().perf.compiles);
      const main = r.lightKeys.filter(k => k.main), gi = l => l.name === 'gi:pool' && l.owner === 'engine:gi';
      check(`the scene's first light set holds gi:pool, no later one adds or removes it (${main.length} sets)`,
        main.length > 0 && main[0].added.some(gi) && main.slice(1).every(k => !k.added.some(gi) && !k.removed.some(gi)), JSON.stringify(r.lightKeys));
    },
  },
  {
    // the startup compile builds the bake's programs too (render/gi.js _compileCapture): the SH capture's lit programs under the capture's scene state (its
    // stand-in sun, fog off), the stand-in sun's shadow pass, the projection quads and the visibility pass. The first bake after start then builds none of
    // them: counted are the programs three builds for the capture camera arrays and the stand-in sun's shadow camera. Without the compile the first bake
    // builds them all, inside its frames
    name: 'gi volume added before start: the first bake after start builds no capture, visibility or stand-in sun shadow program',
    url: '/tests/gi-volume/index.html?early',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(async () => {
        const gi = engine.gfx.gi, d = engine.renderer.debug, prev = d.onNodeBuilderCreated, built = [];
        d.onNodeBuilderCreated = (b, ro) => { if (ro?.camera?.isArrayCamera || (gi._sun && ro?.camera === gi._sun.shadow.camera)) built.push(`${ro.material?.type}:${ro.object?.name}`); prev?.(b, ro); };
        const h = gi.list[0];
        try {
          for (let i = 0; i < 600 && !(h.info().bakes >= 1); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
        } finally { d.onNodeBuilderCreated = prev; }
        return { bakes: h.info().bakes, built };
      });
      check(`the first bake ran (${r.bakes} bakes) and built ${r.built.length} capture / visibility / stand-in sun programs`, r.bakes >= 1 && r.built.length === 0, r.built.slice(0, 20).join(', '));
    },
  },
  {
    // three keys a lit program on the scene's light set through a per-call cache (NodeManager.callHashCache, valid for one render call id). The startup
    // compiles the main picture, then the capture under its stand-in sun, with no draw between: the capture's work items run in the call id whose cached key
    // is the main light set's, so each item drops it (render/passCompile.js applyScene). Kept, the items build under the main key, and the hidden capture
    // draw builds every lit program again, synchronously (seconds in a full scene). fogNode null as a scene that once had node fog leaves it: then the
    // capture changes no scene field but the light set
    name: 'gi volume added before start: a capture compile chained after a main compile builds its lit programs in the work items, its hidden capture draw none',
    url: '/tests/gi-volume/index.html?early',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(async () => {
        const e = engine, R = e.renderer, gi = e.gfx.gi, d = R.debug, prev = d.onNodeBuilderCreated, early = e.scene.getObjectByName('early-lit');
        const m = early.clone(); m.material = new early.material.constructor({ color: 0x808080, roughness: 0.5, flatShading: true }); m.position.x += 2;
        e.scene.add(m); e.scene.fogNode = null;
        const out = { compiled: 0, drawn: 0, fog: !!(e.scene.fog || e.scene.fogNode), background: !!e.scene.background };
        d.onNodeBuilderCreated = (b, ro) => {
          if (ro?.object === m && ro.camera?.isArrayCamera && !e.scene.overrideMaterial) { if (R._precompilationState) out.compiled++; else out.drawn++; }
          prev?.(b, ro);
        };
        gi._compiling = true;
        try { await e.gfx.compileAll(e.scene).then(() => gi._compileCapture()); } finally { d.onNodeBuilderCreated = prev; e.scene.remove(m); }
        return out;
      });
      check(`no fog, a background (the default scene); the capture's lit program of a new material: ${r.compiled} built by the compile, ${r.drawn} by the hidden capture draw`,
        !r.fog && r.background && r.compiled >= 1 && r.drawn === 0, JSON.stringify(r));
    },
  },
  {
    // dispose() rejects start() at once (a race), but the startup chain itself goes on unless it checks: the capture compile, its hidden capture draw and the
    // visibility warm-up would still draw on the disposed engine
    name: 'gi volume added before start: disposed during the startup compile, the capture warm-up draws nothing after the dispose and start() rejects',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const main = await ev(() => window.disposeDuringStart('main'));
      check(`disposed after the main compile: start() ${main.started}, no capture compile (${main.captureCompiles}), ${main.after} capture / visibility draws after`,
        main.gone && main.started === 'engine-disposed' && main.captureCompiles === 0 && main.after === 0, JSON.stringify(main));
      const cap = await ev(() => window.disposeDuringStart('capture'));
      check(`disposed once the capture's compile items settled: start() ${cap.started}, ${cap.after} capture / visibility draws after`,
        cap.gone && cap.started === 'engine-disposed' && cap.captureCompiles === 1 && cap.after === 0, JSON.stringify(cap));
    },
  },
  {
    // auto GI before start() builds the pool and its light for the startup compile with no brick yet; the first bake after start (a volume added after ready)
    // draws the capture draws that compile built again. The brick storage was then a 1-texel shell resized under their bindings, which three does not refresh
    // for an unchanged draw: every capture submit hit a destroyed texture (WebGPU) or a released handle (native). The storage now lives with the pool
    name: 'gi volume added before start: auto GI before start, a volume after ready bakes with no destroyed-texture submit',
    url: '/tests/gi-volume/index.html?autoearly',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(async () => {
        const gi = engine.gfx.gi, errs = [], dev = engine.renderer.backend.device, built = !!gi.pool && !!gi.light;
        let bakes = 0;
        const onErr = e => errs.push(String(e.error?.message).slice(0, 200));
        dev?.addEventListener('uncapturederror', onErr);
        const h = gi.add({ kind: 'volume', name: 'late', box: { min: [-4, 0, -3], max: [4, 3, 3] } });
        try {
          for (let i = 0; i < 600 && !(h.info().bakes >= 1); i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
          for (let i = 0; i < 10; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
          await new Promise(res => setTimeout(res, 300));   // uncaptured errors arrive after the submit
          bakes = h.info().bakes;
        } finally { dev?.removeEventListener('uncapturederror', onErr); h.remove(); }
        return { built, bakes, errs: errs.slice(0, 3), n: errs.length };
      });
      check(`the pool and its light were there before the volume, the volume baked (${r.bakes} bakes) and no submit hit a destroyed texture (${r.n} errors)`,
        r.built && r.bakes >= 1 && r.n === 0, JSON.stringify(r));
    },
  },
  {
    // auto GI on an empty scene: no static caster, so no pool (its brick storage is 105.8 MB on high), no capture compile, and loading does not wait on gi:auto.
    // The room the page adds after start is the first caster: the next frame builds the pool and its light, and the auto bricks under the roof bake
    name: 'gi volume: auto GI on an empty scene builds no pool and does not hold loading; the first caster after start brings the pool and its bricks bake',
    url: '/tests/gi-volume/index.html?autoempty',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.atReady);
      console.log('  auto on an empty scene at ready:', JSON.stringify(r));
      check(`at ready: no pool, no GI light, no stand-in sun (the capture compile did not run; compile phase ${r.compileMs} ms)`, !r.pool && !r.light && !r.standInSun, JSON.stringify(r));
      check(`gi:auto resolved before start() returned and loading does not wait on it (pending ${JSON.stringify(r.loading.map(t => t.name))}); describe says why there is no pool`,
        r.autoDone && !r.loading.some(t => /^gi:/.test(t.name)) && /first static caster/.test(r.noPool ?? ''), JSON.stringify(r));
      const late = await ev(async () => {
        const gi = engine.gfx.gi;
        let frames = 0;
        for (; frames < 900 && !(gi.pool && gi.poolInfo().auto.baked >= 1); frames++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
        const d = engine.describe().render.gi;
        return { frames, pool: !!gi.pool, light: gi.light?.parent === engine.scene, auto: d.pool?.auto, memoryMB: d.pool?.memoryMB, noPool: d.noPool ?? null };
      });
      check(`the room after start brings the pool (${late.memoryMB} MB) and its light, and auto bricks bake (${late.auto?.baked}/${late.auto?.bricks} after ${late.frames} frames)`,
        late.pool && late.light && late.auto?.on && late.auto.baked >= 1 && !late.noPool, JSON.stringify(late));
    },
  },
  {
    name: 'gi volume: no volume before start: no GI pool, light or brick storage at ready',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.atReady);
      check(`at ready: no GI pool and no GI light (${JSON.stringify(r)})`, !r.pool && !r.light, JSON.stringify(r));
    },
  },
  {
    name: 'gi volume: fit to the inner walls, bake to ready, window side brighter than the deep corner, inspect gi flags the room without one, set / remove / refusal',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.giRun());
      console.log('  gi volume numbers:', JSON.stringify(r));
      const b = r.box, near = (a, x) => Math.abs(a - x) < 0.02;
      check('fit puts the box on the inner wall faces (x -4..4, y 0..3, z -3..3), not on the outer ones',
        near(b.min[0], -4) && near(b.max[0], 4) && near(b.min[1], 0) && near(b.max[1], 3) && near(b.min[2], -3) && near(b.max[2], 3), JSON.stringify(b));
      check(`the volume bakes to ready (state ${r.info.state}, ${r.info.bakes} passes, ${r.ms} ms) laid into ${r.info.bricks} bricks of the pool`, r.info.state === 'ready' && r.info.bricks >= 1 && r.info.baked === r.info.bricks, JSON.stringify(r.info));
      // the bake reads its own GPU result (render/gi.js bake light): each pass adds a bounce, so the mean light only rises and the steps shrink; two equal passes in a row
      // (the bake reading a stale texture) would stop it after pass 2 with change 0
      // the rise is judged between refine write-backs (gi-opening design §8.7.3): a row marked writeBack follows a refine mean m written back to the pools, and m differs from
      // the single capture by the rotation noise either way, so that row alone is not compared with the one before; it starts the next run of rising rows
      const ps = r.info.passes, rising = ps.every((p, i) => i === 0 || p.writeBack || p.mean >= ps[i - 1].mean);
      check(`passes: the mean light rises pass by pass between refine write-backs and settles (${ps.map(p => `${p.mean}/${p.change}${p.writeBack ? '/w' : ''}`).join(' ')})`, ps.length > 2 && rising && ps.at(-1).change < 0.02 && ps.slice(1).every(p => p.change > 0), JSON.stringify(ps));
      const ratio = p => p.window / p.deep;
      check(`before: no direction in the light (window / deep ${ratio(r.before.points).toFixed(2)}); after: the window side is brighter (${ratio(r.after.points).toFixed(2)})`,
        ratio(r.after.points) > ratio(r.before.points) * 1.05, JSON.stringify({ before: r.before.points, after: r.after.points }));
      // GI converges under the default sky-ground map (no sky module): every baked reading is finite and positive, a roofed room reads below the roof-blind map fill it
      // replaces, and the sun patch (direct sun plus its first bounce, the same with the old double ambient: 0.161 measured on both) stays in its order of magnitude
      const finite = Object.entries(r.after.points).every(([k, v]) => Number.isFinite(v) && v > 0 && v < r.before.points[k]);
      check('default map: the baked readings are finite, below the roof-blind map fill, and the sun patch holds its order (0.1..0.25)', finite && r.after.points.patch > 0.1 && r.after.points.patch < 0.25, JSON.stringify({ before: r.before.points, after: r.after.points }));
      check(`the deep corner is darker than under the roof-blind sky light (${r.before.points.deep} -> ${r.after.points.deep})`, r.after.points.deep < r.before.points.deep, '');
      check(`bounce 0: the volume's light is gone and the sky light is not back (deep ${r.zero.deep} < ${r.after.points.deep})`, r.zero.deep < r.after.points.deep, JSON.stringify(r.zero));
      check('remove(): its bricks leave the pool and describe; the picture is the one before', r.removed.poolUsed === 0 && r.removed.volumes === 0 && Math.abs(r.removed.points.deep - r.before.points.deep) < 0.05 * r.before.points.deep + 1e-3, JSON.stringify(r.removed));
      const sb = r.before.inspect.suggest?.box;
      check('inspect gi before: the roofed view is in no volume, ✗ with fit room and a box inside the room', r.before.inspect.uncoveredShare > 0.5 && r.before.inspect.suggest?.fit === 'room' && sb && sb.min[0] >= -4.3 && sb.max[0] <= 4.3, JSON.stringify(r.before.inspect));
      // The blotch line (baseline x 1.25 + 0.01) is kept on the world-scale measure (ceilingBlotch.js, fit radius 0.3 m, indirect light only), not loosened: it sits between the
      // readings of correct light and of faults. No-GI baseline 0.000 (sky + sun, flat); this room with a baked volume 0.001, the inn lobby with exposed beams 0.005; faults
      // at probe-cell scale: a trilinear kink on the whole ceiling 0.016, a visibility step 0.052; one 0.4 m patch of another light in a ceiling view 0.003-0.010
      // (a mean, so a local fault is diluted by its share of the view; see the synthetic views test).
      const a = r.after.inspect;
      check(`inspect gi after: no room without a volume, ceiling blotch ${a.now.ceiling} and wall-foot ratio ${a.now.wallFoot?.median} not worse than the baseline (${a.baseline.ceiling}, ${a.baseline.wallFoot?.median})`,
        a.uncoveredShare < 0.25 && a.now.ceiling <= a.baseline.ceiling * 1.25 + 0.01 && a.now.wallFoot && a.now.wallFoot.median <= a.baseline.wallFoot.median * 1.1, JSON.stringify(a));
      check('describe().render.gi lists the volume', r.describe.volumes.includes('room'), JSON.stringify(r.describe));
      check('add without fit or box is refused with gi-option', r.refused === 'gi-option', String(r.refused));
    },
  }, {
    // three samples the environment a second time for a clearcoat layer (EnvironmentNode: lightingModel.clearcoatRadiance); the indirect-owner patch scales it like the base
    // layer's reflection. Unscaled, a varnished counter deep in a roofed room mirrored the whole open sky and read near white beside dark walls (the showcase inn's bar)
    name: 'gi volume clearcoat: indoors the coat loses the open sky reflection, outdoors it keeps it, a lamp indoors keeps its coat highlight',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.clearcoatRun());
      console.log('  gi volume clearcoat:', JSON.stringify(r));
      const coatOf = (/** @type {any} */ p) => p.coat - p.plain, v = r.volume, n = r.none;
      const inside = coatOf(v.in) / coatOf(n.in), outside = coatOf(v.out) / coatOf(n.out);
      const lamp = (v.lit.coat - v.in.coat) / (n.lit.coat - n.in.coat);
      check(`volume ${v.state}; without it the coat adds sky reflection indoors (${coatOf(n.in).toFixed(4)}) and outdoors (${coatOf(n.out).toFixed(4)})`, v.state === 'ready' && coatOf(n.in) > 0.002 && coatOf(n.out) > 0.002, JSON.stringify(r));
      check(`indoors the coat's environment reflection falls with the volume to ${inside.toFixed(3)} of the roof-blind one`, inside < 0.2, JSON.stringify(r));
      check(`outdoors it is unchanged (${outside.toFixed(4)} of the reading without a volume)`, Math.abs(outside - 1) < 0.01, JSON.stringify(r));
      check(`the lamp's increment on the coated top (its highlight) is the same with and without the volume (${lamp.toFixed(4)}) and above the plain box's (${(v.lit.coat - v.in.coat).toFixed(4)} vs ${(v.lit.plain - v.in.plain).toFixed(4)})`,
        Math.abs(lamp - 1) < 0.02 && v.lit.coat - v.in.coat > 2 * (v.lit.plain - v.in.plain), JSON.stringify(r));
    },
  }, ...['webgpu', 'webgl2'].map(backend => ({
    // render/giPool.js addressing: the CPU numbers of every brick (readGrid of the capture grid, relocation offsets) against the same slot read back from the GPU pools.
    // Half-float SH is compared bit for bit after the same rounding; a slot address or block order off by one, or a copy the backend does not do, shows here as a mismatch
    name: `gi pool readback (${backend}): each brick slot in the display, bake and offset pools holds the numbers the CPU baked for that brick`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.poolRun());
      console.log('  gi pool readback:', JSON.stringify(r.bricks));
      check(`the fitted volume has bricks in the pool (${r.bricks.length})`, r.bricks.length >= 1, JSON.stringify(r));
      for (const b of r.bricks) {
        check(`brick ${b.brick} slot ${b.slot}: display pool = CPU shown (max diff ${b.show}), bake pool = last capture inside (${b.bake}, ${b.interior} numbers), offsets equal (${b.off})`,
          b.show === 0 && b.bake === 0 && b.interior > 0 && b.off === 0, JSON.stringify(b));
      }
      check(`cover maps in the offset pool = the CPU copy the probes were layered with (max diff ${r.cover.coverErr}; ${r.cover.roofed} of ${r.cover.texels} texels under the room's roof)`,
        r.cover.coverErr === 0 && r.cover.roofed > 0, JSON.stringify(r.cover));
      check(`sky share in the cover maps' B channel = the CPU's (max diff ${r.cover.skyErr}), mean ${r.cover.roofSky} under the room's roof (< 0.5)`,
        r.cover.skyErr === 0 && r.cover.roofSky < 0.5, JSON.stringify(r.cover));
    },
  })), ...['webgpu', 'webgl2'].map(backend => ({
    // render/probeVisibility.js relocation: a wall face within 0-0.5 cm of a probe was inside the capture's near plane, the probe saw only the wall's far face from behind, took
    // itself for inside and was pushed through to the far side (a corridor's row of probes into the next room). Walls on whole metres meet the lattice exactly, so d = 0 is the usual case.
    // A 0.15 m wall, face at d from the probe plane: -1 cm (probe inside), 0, +0.2, +0.4, +2, +6 cm; every probe must end up on the near side, none inactive.
    name: `gi relocate wall flush with a probe (${backend}): a thin wall's face 0 to 6 cm from the probe plane never pushes the probes through to the far side`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.relocateFlushRun([-0.01, 0, 0.002, 0.004, 0.02, 0.06]));
      for (const t of r) {
        const worst = Math.max(...t.xs);
        check(`face at ${Math.round(t.d * 1000) / 10} cm: all 25 probes on the near side (x max ${worst.toFixed(3)} < face ${t.nearFaceX.toFixed(3)}), ${t.inactive} inactive`, worst < t.nearFaceX && t.inactive === 0, JSON.stringify(t));
      }
    },
  })), ...['webgpu', 'webgl2'].map(backend => ({
    // render/probeVisibility.js: redrawing only the probes whose position changed clears those rows' colour and depth first, so the result equals redrawing every probe
    // (tests/gi-volume/visSubsetCheck.js: the middle layer of a brick sits inside a 0.5 m wall and moves out towards open space)
    name: `gi visibility subset (${backend}): redrawing only the moved probes = redrawing all (offsets, free distances), probes moved out of a wall stay active`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.visSubsetRun());
      check(`subset vs full: offsets max diff ${r.offsetDiff}, free distances max diff ${r.freeDiff}; in-wall probes inactive ${r.inactiveSubset} (subset) / ${r.inactiveFull} (full) of ${r.inWall}`,
        r.offsetDiff <= 1e-5 && r.freeDiff <= 1e-4 && r.inactiveFull === 0 && r.inactiveSubset === 0, JSON.stringify(r));
    },
  })), ...['webgpu', 'webgl2'].map(backend => ({
    // the cover ring with real height maps and real readbacks (tests/gi-volume/coverRingCheck.js, the same code native runs): after a walk of strips across the ring's seam
    // the ring block read back from the GPU equals the CPU ring, and equals a second pool drawn whole at the end (the rectangle camera hits the same heights, the strip rows
    // land right on this backend, copyRegion splits at the seam). The sky share: equal away from the border band, never above the whole draw in it (giCover.js CoverRing)
    name: `gi cover ring readback (${backend}): a walked ring block on the GPU = the CPU ring = a whole draw at the end`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.coverRingRun());
      console.log(`  cover ring (${backend}):`, JSON.stringify(r));
      check(`GPU ring block = CPU ring after ${r.steps} steps (max diff ${r.gpuVsCpu}; seam offsets ${r.seam})`, r.gpuVsCpu === 0 && r.roofed > 0, JSON.stringify(r));
      check(`walked ring = whole draw at the end: heights ${r.ringVsWhole} (CPU), ${r.wholeGpu} (GPU blocks), sky share inside the border band ${r.skyVsWhole}, in the band never above (${r.bandOver}); ${r.roofed} texels under the room`,
        r.ringVsWhole <= 1e-4 && r.wholeGpu <= 1e-4 && r.skyVsWhole <= 1e-4 && r.bandOver <= 1e-6, JSON.stringify(r));
      check(`walked ring = whole draw: open-air openness inside the border band ${r.openVsWhole} (${r.opened} texels below 1; in the band ${r.openBandOver} above the whole draw)`, r.openVsWhole <= 1e-4 && r.opened > 0, JSON.stringify(r));
    },
  })), ...['webgpu', 'webgl2'].map(backend => ({
    // the layer a shading point gets, drawn as colour (tests/gi-volume/coverShareCheck.js, the same code native runs): giCoverRead.js coverShare on this backend (ring address, four loads,
    // bilinear weights, 1 when its own texel is covered, sky average over the covered texels) against the CPU criterion (coverShareAt) on a 5 cm grid over an open walkway and a box house; and the profile through the
    // walkway's roof edge: at most one texel of transition outside the last covered texel, rising only (f steps from 1 to the bilinear value at that texel's outer edge), exactly 0 / 1 away from it
    name: `gi cover share (${backend}): the GPU layer share of a shading point = the CPU's criterion, a roof edge is one texel of transition`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.coverShareRun());
      console.log(`  cover share (${backend}):`, JSON.stringify(r));
      check(`GPU share f = CPU (max diff ${r.maxDiffF}), sky share = CPU over the covered texels (${r.maxDiffSky}), over ${r.points} points`, r.maxDiffF <= 1e-4 && r.maxDiffSky <= 1e-4, JSON.stringify(r));
      check(`GPU open-air openness = CPU (max diff ${r.maxDiffOpen}), below 1 beside the house (lowest ${r.minOpen})`, r.maxDiffOpen <= 1e-4 && r.minOpen < 0.9, JSON.stringify(r));
      check(`roof edge profile: ${r.edgeBand.toFixed(2)} m of transition (texel ${r.texel} m), rising only, 0 outside and 1 under the roof`, r.bandOk && r.monotone, JSON.stringify(r));
      check(`f is exactly 0 or 1 outside the one-texel bands (${r.mixed} of ${r.points} points are mixed)`, r.hardOutside && r.mixed > 0 && r.mixed < r.points / 10, JSON.stringify(r));
    },
  })), ...['webgpu', 'webgl2'].map(backend => ({
    name: `gi volume through a thin wall (${backend}): probe visibility keeps a glowing strip outside the wall from leaking onto the floor and wall inside`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.leakRun());
      console.log('  gi volume thin wall:', JSON.stringify(r));
      check(`both bakes reach ready (${r.dark.info.state}, ${r.glow.info.state})`, r.dark.info.state === 'ready' && r.glow.info.state === 'ready', JSON.stringify(r));
      // The probe plane outside the north wall is where the strip's light would come in from. This used to check that the strip lit those probes (the bricks' mean
      // rising 1.5 x); snapping (render/giSnap.js, design §11.5) now pulls that plane indoors, delta in front of the wall, so no probe stays outside to be lit and the
      // mean barely moves. The same intent under the current design: that plane holds no active probe outside the wall (each one is snapped indoors or inactive), so a
      // leak can only come through a probe placed wrong, and the strip-on / strip-off ratios below catch that
      const row = r.glow.row;
      check(`the probe plane outside the north wall is pulled indoors (${row.probes} probes: ${row.indoors} indoors, ${row.inactive} inactive, ${row.outside} still outside and active)`,
        row.probes > 0 && row.indoors > 0 && row.outside === 0, JSON.stringify(row));
      // 1.1 is the mechanism gate (gi-opening design §8.7.7: native against the ideal model within 10 %). The room cannot see the strip, so the ideal reading with the
      // strip on is the reading with it off; the strip's light reaching the room the long way (off the ground east of the house and in through the window) is a few
      // percent, a leak through the wall is the outside probes' light at about half weight, several times the inside's
      for (const k of Object.keys(r.dark.p)) {
        const ratio = r.glow.p[k] / Math.max(r.dark.p[k], 1e-4);
        check(`${k}: strip on / off ${ratio.toFixed(2)} (${r.glow.p[k]} / ${r.dark.p[k]}) <= 1.1`, ratio <= 1.1, JSON.stringify(r));
      }
      check(`the page ran on ${backend} (${r.backend})`, r.backend === backend, r.backend);
    },
  })),  {
    // render/gi.js place(): the shared capture grids take each brick's own spacing, so a level-1 brick (spacing 2 s0) captures SH and distance moments on its own lattice.
    // Seen at the capture's one entry (render/probeCapture.js camera array), not at three's LightProbeGrid, which the capture no longer goes through
    name: 'gi volume level 1: a volume with spacing >= 1.5 x the tier spacing captures on the level-1 lattice (probe 4 at origin + 4 x 2 s0)',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.levelRun());
      console.log('  gi volume level 1:', JSON.stringify(r));
      check(`the coarse volume bakes (${r.state}) into level-1 bricks only (${r.bricks.map(b => b.brick).join(' ')})`, r.state === 'ready' && r.bricks.length > 0 && r.bricks.every(b => b.lvl === 1 && Math.abs(b.s - 2 * r.s0) < 1e-6), JSON.stringify(r));
      for (const b of r.bricks) check(`brick ${b.brick}: the capture drew from all its ${b.found} of 125 probes on its own lattice (origin ${b.origin.map(v => v.toFixed(2))}, spacing ${b.s}; unmoved corners ${JSON.stringify(b.ends)})`, b.ok, JSON.stringify(b));
    },
  },
  {
    // giPoolNode.tsl.js: the layer of a shading point comes from the point pushed one cover texel along its normal, not from the view-biased point. On the outer wall
    // of a rotated house that point lies outside the wall on every view, so the whole wall is open from any angle and the clay wall carries no vertical stripes
    name: 'gi cover on an outer wall: the outer wall of a rotated house is one layer from a grazing and a frontal view, without vertical stripes',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.stripeRun());
      console.log('  gi outer wall:', JSON.stringify(r));
      for (const k of ['grazing', 'front']) {
        const v = r[k];
        check(`${k}: the reader's layer along the outer wall is open everywhere (${v.normal})`, !v.normal.includes('c'), JSON.stringify(v));
        check(`${k}: no vertical stripes on the clay wall (roughness ${v.rough} <= 0.02, ${v.min}..${v.max})`, v.rough <= 0.02, JSON.stringify(v));
      }
    },
  },
  {
    // giCover.js COVER.eave + probeGridRead.tsl.js: the wall under an eave over a floor is a covered point whose only probes are under-the-eave probes; the covered share
    // borrows them where it sees no covered probe. Without that borrow the wall fell back to L0 x the sky ratio under the eave (0.05) and the band under the eave went black
    // (a backyard's house front at 1/19 of the same wall over bare ground)
    name: 'gi volume under an eave: the house front over a patio (covered) reads its under-the-eave probes as the same wall over bare ground (open) does, no dark band',
    url: '/tests/gi-volume/index.html',
    software: false,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.eaveRun());
      console.log('  gi eave:', JSON.stringify(r));
      check(`the volume bakes (${r.info.state}, ${r.info.bakes} bakes)`, r.info.state === 'ready', JSON.stringify(r.info));
      check(`the wall over the patio is covered (f ${r.f.covered}), over bare ground open (f ${r.f.open}); probes in front: ${JSON.stringify(r.layers)} with under-the-eave ones`,
        r.f.covered.every(v => v === 1) && r.f.open.every(v => v === 0) && r.layers.eave > 0, JSON.stringify(r));
      const mean = a => a.reduce((s, v) => s + v, 0) / a.length, c = r.after.covered, o = r.after.open, ratio = mean(c) / mean(o);
      check(`covered / open wall with the volume: ${ratio.toFixed(3)} in [0.8, 1.25] (${mean(c).toFixed(4)} / ${mean(o).toFixed(4)})`, ratio >= 0.8 && ratio <= 1.25, JSON.stringify(r));
      // the band: no height of the covered wall falls far under the open wall at the same height
      const worst = Math.min(...c.map((v, i) => v / Math.max(o[i], 1e-6))), at = r.ys[c.findIndex((v, i) => v / Math.max(o[i], 1e-6) === worst)];
      check(`no dark band: the covered wall is at least 0.7 x the open wall at every height (worst ${worst.toFixed(3)} at y ${at})`, worst >= 0.7, JSON.stringify(r));
      check(`the page ran on webgpu (${r.backend})`, r.backend === 'webgpu', r.backend);
    },
  },
  {
    // gi.js _poolOffsets: in an auto-placed brick the eave probes are written eaveLent, lent to the covered share only. The auto brick captures no open probe, so an eave
    // row in the open accumulation was the whole open layer: the patio past the drip line read the dark under-eave light out to about 7/8 spacing, then stepped back to L0
    name: 'gi auto under an eave: the patio past the drip line stays smooth open ground (no step where the eave probes reach), the covered wall still reads its eave probes',
    url: '/tests/gi-volume/index.html',
    software: false,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.eaveRun({ auto: true }));
      console.log('  gi auto eave:', JSON.stringify({ zs: r.zs, before: r.before.ground, after: r.after.ground, wall: r.after.covered, info: r.info, layers: r.layers }));
      check(`auto placement baked (${JSON.stringify(r.info)}), eave probes in front of the wall (${JSON.stringify(r.layers)})`, r.info.state === 'ready' && r.layers.eave > 0, JSON.stringify(r.info));
      // the open patio with GI against the same patio without it (L0): the auto bricks read no open probe there, so every point keeps L0 x the openness there
      // (giCover.js CoverRing _open: the share of the sky the house and its eave leave the ground, 0.64..0.80 here), the same as a cell without a brick reads
      const ratio = r.after.ground.map((v, i) => v / Math.max(r.before.ground[i], 1e-6) / r.groundOpen[i]), lo = Math.min(...ratio), hi = Math.max(...ratio);
      check(`patio past the drip line (z ${r.zs[0]}..${r.zs[r.zs.length - 1]}): with / without GI over the openness ${lo.toFixed(3)}..${hi.toFixed(3)} within [0.9, 1.1], no step`, lo >= 0.9 && hi <= 1.1, JSON.stringify({ after: r.after.ground, before: r.before.ground, open: r.groundOpen }));
      const wall = r.after.covered.reduce((s, v) => s + v, 0) / r.after.covered.length, wall0 = r.before.covered.reduce((s, v) => s + v, 0) / r.before.covered.length;
      check(`the covered wall under the eave reads its eave probes, not the dimmed sky light (${wall.toFixed(4)} >= 0.25 x without GI ${wall0.toFixed(4)})`, wall >= 0.25 * wall0, JSON.stringify(r.after.covered));
    },
  },
  {
    // giBake.js captureScene: the capture's outside sky is scene.environment when there is one (the light every pixel outside the bricks reads); it was the engine's
    // neutral backdrop (0.26 against the default map's 0.30 sky): open ground in front of a house read 0.84 of no GI with a step back to 1 at the brick border.
    // giLayout.js _watchStatics: the house is built after start(); the cover drew before it existed and auto GI laid no brick until casters added later redraw it.
    // giLayout.js _poolOffsets + probeGridRead.tsl.js (COVER.sky): s0 = 1 m here. The open probe row nearest the wall (grid z 2.5) is snapped into the house (giSnap.js),
    // the auto brick captures the next row (z ~3.44, 26-neighbours of covered probes) and not the one after (z ~4.42). That row was written inactive, so the reader
    // renormalised over the captured row alone: one flat 0.787 from 0.5 to 2.2 m, then a 0.11 step per 0.1 m back to 1 at the brick edge. Uncaptured open probes
    // now stand for the environment light the reader uses past the brick: the reading ramps from the captured row to no-GI over one spacing.
    // Checked: the captured row reads the view-factor value (the capture's sky; measured 0.998..1.025 at z 3.3..3.6), and no step anywhere from 0.5 m to 4.2 m (the ramp
    // over one spacing is ~0.022 per 0.1 m sample, the old brick-edge step 0.10..0.11). Past the captured row the ramp ends at no-GI, which is the view-factor value
    // x 1.16 at the brick edge when the open ground beyond a brick read unoccluded L0; it now reads L0 x the openness, as the uncaptured row does. Ground within 0.3 m of the
    // wall: its probe cell is the snapped row and the room's, all behind the wall, so no probe sees it and it read no-GI (keep = 1, 1.5 x the view-factor value); now the
    // keep is the openness there (giCover.js CoverRing _open)
    name: 'gi auto open ground before a house: the captured probe row reads what the wall leaves of the environment sky (within 5 %), the ground ramps on to the openness past it with no step, the wall foot reads its view factor (10 %), a house built after start() gets bricks',
    url: '/tests/gi-volume/index.html',
    software: false,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.doorRun());
      console.log('  gi auto door:', JSON.stringify(r));
      check(`auto laid bricks around the house built after start() under the default map (${JSON.stringify(r.auto)})`, r.auto.environment && r.auto.candidates > 0 && r.auto.bricks > 0 && r.auto.ready, JSON.stringify(r.auto));
      const at = (z0, z1) => r.zs.map((z, i) => z >= z0 - 1e-6 && z <= z1 + 1e-6 ? i : -1).filter(i => i >= 0);
      const rel = at(3.3, 3.6).map(i => r.ratio[i] / r.expected[i]), lo = Math.min(...rel), hi = Math.max(...rel);
      check(`ground at the captured probe row (1.1..1.4 m from the wall), GI / no GI over the view-factor value: ${lo.toFixed(3)}..${hi.toFixed(3)} within [0.95, 1.05]`, lo >= 0.95 && hi <= 1.05, JSON.stringify({ ratio: r.ratio, expected: r.expected }));
      const span = at(2.7, 6.4), jumps = span.slice(1).map((i, k) => Math.abs(r.ratio[i] - r.ratio[span[k]])), worst = Math.max(...jumps);
      check(`no step on the open ground 0.5..4.2 m from the wall: largest change between 0.1 m samples ${worst.toFixed(3)} <= 0.05 (at z ${r.zs[span[jumps.indexOf(worst) + 1]]})`, worst <= 0.05, JSON.stringify(r.ratio));
      // the wall foot (0..0.3 m from the face) over the view-factor value: the openness is the cosine-weighted sky over 8 horizons and leaves out the wall's own bounce
      // (the view-factor value holds it), so it reads a few per cent under; 10 % either way, against 1.5 when the foot read the whole sky
      const foot = r.foot.zs.map((z, i) => z <= 2.5 + 1e-6 ? r.foot.ratio[i] / r.foot.expected[i] : NaN).filter(v => !Number.isNaN(v)), flo = Math.min(...foot), fhi = Math.max(...foot);
      check(`wall foot 0..0.3 m from the wall: GI / no GI over the view-factor value ${flo.toFixed(3)}..${fhi.toFixed(3)} within [0.9, 1.1]`, flo >= 0.9 && fhi <= 1.1, JSON.stringify(r.foot));
    },
  },
  {
    // giLayout.js _reconcile: a probe on a brick face is stored in both bricks, and _used judged each copy by its own brick's 26 neighbours. In front of the doorway the
    // copy at x = 0.5 had a snapped covered neighbour in one brick only: sampled there, sky (L0) in the other, and the ground stepped at the face (0.90 -> 0.69 of no-GI
    // at z 3.2, 0.97 -> 0.86 at z 4). Now a copy is captured when its twin is needed. The house moves across the lattice so the lines cross different faces; the
    // natural ramps (the captured row to L0 over one spacing) change by at most ~0.022 per 0.05 m sample
    name: 'gi auto ground across brick faces: continuous open ground before a house does not step at any brick face, with the house at three places on the lattice',
    url: '/tests/gi-volume/index.html',
    software: false,
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      for (const at of [{ dx: 0, dz: 0 }, { dx: 0.4, dz: 0.3 }, { dx: -1.3, dz: 0.6 }]) {
        const r = await ev(a => window.doorRun({ ...a, scan: true }), at);
        check(`house at ${JSON.stringify(at)}: auto bricks baked (${JSON.stringify(r.auto)})`, r.auto.ready && r.auto.bricks > 0, JSON.stringify(r.auto));
        for (const l of r.lines) {
          const steps = l.ratio.slice(1).map((v, i) => Math.abs(v - l.ratio[i])), worst = Math.max(...steps), k = steps.indexOf(worst);
          check(`house at ${JSON.stringify(at)}, ground along ${l.axis} at ${l.at.toFixed(2)}: largest change between 0.05 m samples ${worst.toFixed(3)} <= 0.03 (at ${(l.from + (k + 1) * 0.05).toFixed(2)})`,
            worst <= 0.03, JSON.stringify({ ratio: l.ratio, reads: l.reads?.slice(Math.max(0, k - 1), k + 3) }));
        }
      }
    },
  },
  {
    // giCover.js coverHeights: the bottom map draws every static mesh, casting or not. The showcase inn's floors cast no shadow; with casters only the face below
    // its ground floor was the ground under the slab or nothing, and the floor read open air (the roofless sky). Here a closed, unlit room (sun off) on a
    // non-casting floor slab: its true indirect light is 0, without GI the floor reads three's sky light. With GI the floor is covered (f = 1) and reads the
    // room's dark probes, or where none sees it the covered fallback L0 x the sky share under the roof; bound 0.2 of no GI: the sky share under a closed 3 m
    // room's ceiling (the fallback's largest factor) is below that, while an open floor reads about 1. late: the floor laid after the walls' bricks baked
    // (giLayout.js _watchStatics redraws the cover over a non-casting static mesh too)
    name: 'gi auto floor slab: a closed unlit room on a floor that casts no shadow reads its floor covered and dark with GI, at three places on the lattice and with the floor laid late',
    url: '/tests/gi-volume/index.html',
    software: false,
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      for (const at of [{ dx: 0, dz: 0 }, { dx: 0.4, dz: 0.3 }, { dx: -1.3, dz: 0.6 }, { dx: 0.4, dz: 0.3, late: true }]) {
        const r = await ev(a => window.floorRun(a), at);
        console.log('  gi floor slab', JSON.stringify(at), JSON.stringify(r));
        check(`room at ${JSON.stringify(at)}: auto bricks baked (${JSON.stringify(r.auto)})`, r.auto.ready && r.auto.bricks > 0, JSON.stringify(r.auto));
        check(`room at ${JSON.stringify(at)}: every floor point is covered (f ${r.reads.map(q => q.f).join(' ')})`, r.reads.every(q => q.f === 1), JSON.stringify(r.reads));
        const ratio = r.on.map((v, i) => v / Math.max(r.off[i], 1e-6)), worst = Math.max(...ratio);
        check(`room at ${JSON.stringify(at)}: floor with / without GI at most ${worst.toFixed(3)} <= 0.2 (${ratio.map(v => v.toFixed(3)).join(' ')})`, worst <= 0.2, JSON.stringify(r));
      }
    },
  },
  {
    // The showcase inn's lobby with the engine's default picture: the workflow a game AI follows. inspect gi before (✗ and a suggested box), the box added as it is
    // suggested, inspect gi after. The lobby has exposed beams under the ceiling: probes under a beam cannot see the ceiling beside it, and the read must leave
    // them out (DDGI renormalises over the probes that see the point) instead of falling back to the roof-blind sky light, which made bright spots along the beams.
    name: 'gi volume in the inn lobby: inspect gi suggests a box, the suggested volume bakes and covers the view, the ceiling beside the beams and the wall feet are not worse than the baseline',
    url: '/showcase-inn.html?cam=lobby_sunpatch&time=golden&preset=high',
    async run({ page, check, ev, frames }) {
      await page.waitForFunction(() => window.showcaseInn && engine.ready, null, { timeout: 120000 });
      // 这一项测的是「没有 GI 的页面按 inspect gi 的建议手放一个体积」的流程；客栈页现在自己开了自动 GI，所以先关掉，回到没有 GI 的起点（自动 GI 在客栈页上的状态由下面「gi auto buried in the showcase inn」测）
      await ev(() => engine.gfx.gi.set({ auto: false }));
      await frames(30);
      await frames(6);
      const before = await ev(async () => (await engine.dev.inspect.gi()));
      const box = before.data?.suggest?.box;
      check('inspect gi before: ✗ with a suggested box for the lobby', !before.ok && !!box, before.text);
      if (!box) return;
      const r = await ev(async b => {
        const t0 = performance.now(), h = engine.gfx.gi.add({ kind: 'volume', name: 'lobby', box: b });
        // first frames after the add: the GI reader's shaders compile here (the lit materials, then the capture variants on the first bake step)
        const first = [], batches = [];
        for (let i = 0; i < 600 && !(h.info().state === 'ready' && h.info().bakes >= 2); i++) {
          const t = performance.now(); engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); if (i < 3) first.push(Math.round(performance.now() - t));
          const last = engine.gfx.gi._last; if (last && last !== batches.at(-1)) batches.push(last);
        }
        for (let i = 0; i < 4; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
        return { info: h.info(), ms: Math.round(performance.now() - t0), first, batches, after: await engine.dev.inspect.gi() };
      }, box);
      // 每批的耗时拆分（gi.js lastBatch：vis = 可见性的等分层图第一次落地 / 采集 / 回读与这批的墙钟，shMs = SH 采集，captured = 实际采的探针）
      for (const b of r.batches.slice(0, 8)) console.log('  inn lobby batch:', JSON.stringify(b));
      console.log('  inn lobby before:', JSON.stringify(before.data), '| after:', JSON.stringify(r.after.data), '| volume:', JSON.stringify(r.info), r.ms, 'ms; first frames', r.first.join(' '), 'ms');
      check(`the suggested volume bakes to ready (${r.info.state}, ${r.info.probes} probes, ${r.info.inactive} inactive, ${r.info.relocated} relocated)`, r.info.state === 'ready', JSON.stringify(r.info));
      const a = r.after.data;
      check(`inspect gi after: the view is covered (${a.uncoveredShare}) and the wall-foot ratio ${a.now.wallFoot?.median} (${a.now.wallFoot?.pairs} pairs) is not worse than the baseline ${a.baseline.wallFoot?.median}`, a.uncoveredShare < 0.25 && a.now.wallFoot && a.now.wallFoot.median <= a.baseline.wallFoot.median * 1.1, r.after.text);
      // the same line inspect gi draws (✓ ceiling blotch): baseline x 1.25 + 0.01; the readings it is set between are listed at the first inspect gi test above
      check(`inspect gi after: ceiling blotch ${a.now.ceiling} within the baseline's line (${a.baseline.ceiling} x 1.25 + 0.01)`, a.now.ceiling <= a.baseline.ceiling * 1.25 + 0.01, r.after.text);
      console.log(`  inn lobby indoor ratio ${a.now.contrast} (baseline ${a.baseline.contrast})`);
    },
  },
  {
    // brick storage lives with the pool (giPool.js constructor): resizing it under the pool light's bindings left draws three does not refresh on destroyed
    // textures (docs/plans/native/2026-12-09-gi-auto-design.md, "空池不分配" reversed). The pool keeps its memory with and without bricks, the bake targets go
    // when it empties, and a bake after the round trip reads the same light
    name: 'gi pool storage: kept with the pool through an empty round trip, bake targets freed, a second bake after the round trip reads the same light',
    url: '/tests/gi-volume/index.html',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.storeRun());
      console.log('  gi storage:', JSON.stringify(r));
      const { one, two } = r, MB = b => Math.round(b / 104857.6) / 10;
      check(`no pool before the first volume (${JSON.stringify(r.before)})`, r.before.memoryMB === null, JSON.stringify(r.before));
      check(`the pool keeps its storage with and without bricks (${one.on.memoryMB} / ${one.off.memoryMB} MB); the bake targets go when it empties (${one.on.targets} -> ${one.off.targets})`,
        one.on.memoryMB === one.off.memoryMB && one.on.targets > 0 && one.off.targets === 0, JSON.stringify(one));
      check(`the second round holds the same (${two.on.memoryMB} / ${two.off.memoryMB} MB, three's texture bytes after ${MB(two.off.bytes)} vs ${MB(one.off.bytes)} MB)`,
        two.on.memoryMB === one.on.memoryMB && two.off.memoryMB === one.off.memoryMB && Math.abs(two.off.bytes - one.off.bytes) < 1048576, JSON.stringify(two));
      const worst = Math.max(...Object.keys(one.on.p).map(k => Math.abs(two.on.p[k] - one.on.p[k]) / Math.max(one.on.p[k], 1e-3)));
      check(`the second bake reads the same light as the first (worst point ${(worst * 100).toFixed(1)} %, both ${one.on.ready} / ${two.on.ready})`, one.on.ready === 'ready' && two.on.ready === 'ready' && worst < 0.03, JSON.stringify({ one: one.on.p, two: two.on.p }));
    },
  },
  {
    // render/gi.js _frame: with the switch off the window does no work while the camera moves; with no volume and no auto the frame winds down once (bricks and bake
    // targets freed; the brick storage stays with the pool) and then does nothing, keeping the pool and its light so the scene's light set does not change
    name: 'gi idle: the switch off, or no volume left, moves no window and re-lays no pool; the pool and its light stay',
    url: '/tests/gi-volume/index.html',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.giIdleRun());
      console.log('  gi idle:', JSON.stringify(r));
      check('switch off, camera 30 m away over 30 frames: no window move, no pool re-lay', r.off.moveTo === 0 && r.off.drop === 0, JSON.stringify(r.off));
      check('switched on again: the window is drawn where the camera is now', r.back.moveTo >= 1, JSON.stringify(r.back));
      check('no volume left, 30 frames with the camera moved: no window move, no sync, no pool lookup, no re-lay', r.idle.moveTo === 0 && r.idle.sync === 0 && r.idle.ensure === 0 && r.idle.drop === 0, JSON.stringify(r.idle));
      check('the wind-down finished: the frame hook is gone, and a volume added again hooks back in and bakes', r.hookGone && r.again.hook && r.again.state === 'ready', JSON.stringify([r.hookGone, r.again]));
      check(`the pool and its light are the same objects, the bake targets are freed and the brick storage stays (${r.freed.memoryMB} MB)`,
        r.samePool && r.sameLight && r.freed.targets === 0 && r.freed.memoryMB === r.freed.poolMB, JSON.stringify(r));
    },
  },
  {
    // render/giCover.js CoverRing scheduling on the real engine (tests/gi-volume/main.js burstRun): a streamed town block adds static casters every frame, and each frame's
    // bounds used to start a whole-scene redraw at once (procedural-town: 33 redraws of about a second each during loading). Now one rectangle is in flight and later
    // invalidations merge into the window's one pending rectangle: 10 back-to-back frames of adds cost 2 redraws (the first frame's, then the merged one), and what
    // lands equals a full redraw of the window drawn afterwards, texel by texel, buried counts and covered probes too
    name: 'gi cover burst: 300 static casters added over 10 back-to-back frames cost at most 2 cover redraws, and the landed cover equals a full redraw (heights, buried counts, covered probes)',
    url: '/tests/gi-volume/index.html',
    software: false,
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.burstRun());
      console.log('  gi cover burst:', JSON.stringify(r));
      const b = r.burst;
      check(`${b.meshes} casters over ${b.frames} frames: ${b.requests} invalidations, ${b.merged} merged, ${b.redraws} redraws (<= 2; ${b.redrawsWhileAdding} while adding), ${b.passes} passes, ${b.lands} landings`,
        b.meshes === 300 && b.requests === 10 && b.redraws <= 2 && b.merged >= 8, JSON.stringify(b));
      check(`the landed cover equals a full redraw: ${r.heightsDiffer} height texels and ${r.countsDiffer} buried counts differ (counted ${r.counted}), covered probes ${r.coveredAfterBurst} = ${r.coveredFull}`,
        r.sameWindow && r.counted && r.heightsDiffer === 0 && r.countsDiffer === 0 && r.coveredAfterBurst === r.coveredFull && r.coveredFull > 0, JSON.stringify(r));
    },
  },
  {
    // render/staticGeometry.js freezeContent: level content keeps its matrices, and so does the scene (Engine.js); a direct write to a kept part moves nothing and
    // core/inspect/staticWatch.js names it; leaving the scene gives the parts their matrixAutoUpdate back. A game object moved by thing.set still moves with nothing
    // above forcing its matrix (the world matrix the main view and the shadow pass draw with), and the move counts as leaving and entering (core/scene/sceneDelta.js
    // reenter), so the GI cover redraws where the roof was and where it is
    name: 'static content: level parts and the scene keep their matrices, a direct write is named (static-moved); a game roof moved by thing.set moves and the GI cover redraws at both places',
    url: '/tests/gi-volume/index.html',
    software: false,
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.staticMoveRun());
      const { kept: k, before: b, after: a, direct: d } = r;
      check(`level content and the scene keep their matrices, a game object does not (${JSON.stringify(k)}); the cover reads the level slab (${k.slabTop})`,
        k.level && k.scene && k.prop && Math.abs(k.slabTop - 3.15) < 0.1, JSON.stringify(k));
      check(`before the move the cover reads the roof at x = -12 (${b.old}) and not at x = -4 (${b.new})`, Math.abs(b.old - 4.15) < 0.1 && !(Math.abs(b.new - 4.15) < 0.1), JSON.stringify(b));
      check(`thing.set to x = -4: world position ${a.world.map(v => v.toFixed(2))}, ${a.requests} cover invalidations, the cover reads the roof at the new place (${a.new}) and not the old (${a.old})`,
        a.ok && Math.abs(a.world[0] + 4) < 1e-6 && a.requests >= 1 && Math.abs(a.new - 4.15) < 0.1 && !(Math.abs(a.old - 4.15) < 0.1), JSON.stringify(a));
      check(`a direct write to a kept part does not move it (world x ${d.world[0].toFixed(2)}) and the dev watch names it once`, Math.abs(d.world[0] + 20) < 1e-6 && d.said.length === 1, JSON.stringify(d));
      check('taken off the scene, the level parts compose their matrices again', r.thawed, JSON.stringify(r));
    },
  },
  {
    // render/giBricks.js lightWakes + render/gi.js _relight: a lamp moved 2 m (two spacings on the high tier) wakes only the bricks its old or new range sphere reaches
    // (three's Box3.distanceToPoint as the reference), at most 8 here, so one batch takes them all and they finish a bounce pass within 60 stepped frames
    name: 'gi moving light: a point lamp moved 2 m in the baked room wakes exactly the bricks its old or new range reaches, and they finish a bounce pass within 60 stepped frames',
    url: '/tests/gi-volume/index.html',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.lightMoveRun());
      console.log('  gi moving light:', JSON.stringify(r));
      check(`the room baked to rest first (${r.idle})`, r.idle, JSON.stringify(r));
      check(`woken = the old / new range bricks: ${r.count} of ${r.bricks} (at most 8, not all)`, r.woken === r.want && r.count > 0 && r.count <= 8 && r.count < r.bricks, JSON.stringify(r));
      check(`every woken brick finished a bounce pass ${r.frames} stepped frames after the move (<= 60)`, r.frames <= 60, JSON.stringify(r));
    },
  },
  {
    // userData.static = false on a light (the lightmap's convention, render/staticGeometry.js staticFlag): render/giBricks.js lightSignature leaves it out and
    // render/giBake.js captureScene turns it off for each capture and back on after, so a carried lamp lights the picture directly and never wakes or enters the bake
    name: 'gi moving light opted out: a lamp with userData.static = false wakes no brick when moved, adds nothing to the baked light, and still lights the picture directly',
    url: '/tests/gi-volume/index.html',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.optOutRun());
      console.log('  gi opted-out lamp:', JSON.stringify(r));
      check(`both bakes came to rest (${r.idle} / ${r.idle2}) and the lamp is visible after the captures (${r.shown})`, r.idle && r.idle2 && r.shown, JSON.stringify(r));
      check(`moved 2 m and twice as bright: no brick woken in 10 frames (${r.woke})`, r.woke === 0, JSON.stringify(r));
      // the second bake starts warm from the first (refresh keeps the refined mean while it is within CONVERGED), so the two agree to the bake's own tolerance; a lamp in the bake
      // was a hundred times the room's light here
      check(`the bricks baked with the lamp on read what they read with it off (worst brick ${(r.worst * 100).toFixed(2)} %, <= 5 %: the bounce stops at 2 % change)`, r.worst <= 0.05, JSON.stringify(r));
      check(`the lamp still lights the floor under it directly (${r.direct} on, ${r.dark} off)`, r.direct > 2 * r.dark + 0.01, JSON.stringify(r));
    },
  },
  {
    // A carried lamp at intensity 0, switched on only inside the reads (the clearcoat item's lamp): its light on the floor is the same with no GI, under a baked
    // volume, after the volume left and with auto GI on, on every one of four back-to-back reads. Each read is engine.gfx.renderOnce, its own node frame: three
    // writes a light's colour x intensity once per node frame, and two plain renderer.render() calls in one task drew the second with the first's intensity (0)
    name: 'gi carried lamp: a static = false lamp switched on between reads lights the floor the same with no GI, a volume, after its removal and under auto GI',
    url: '/tests/gi-volume/index.html',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.carriedLampRun());
      console.log('  gi carried lamp:', JSON.stringify(r));
      const ref = r.none[0];
      check(`the lamp lights the floor under it with no GI (${ref})`, ref > 1, JSON.stringify(r));
      check(`the volume baked (${r.state}) and auto GI laid bricks (${r.autoBricks})`, r.state === 'ready' && r.autoBricks > 0, JSON.stringify(r));
      for (const k of ['none', 'volume', 'removed', 'auto'])
        check(`${k}: every read sees the lamp's light (${r[k].join(', ')}, within 2 % of ${ref})`, r[k].every((/** @type {number} */ v) => Math.abs(v / ref - 1) < 0.02), JSON.stringify(r));
    },
  },
  {
    // render/gi.js windowSync + core/inspect/InspectGi.js / InspectHdr.js: the GI window moves in the frame hook, so a camera moved without a frame would be measured against the old
    // ring indices (a diagnosis read 6x too high). The check says so instead of measuring, and is silent where the window does not follow the camera at all.
    name: 'gi inspect camera move',
    url: '/tests/gi-volume/index.html',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.giInspectMoveRun());
      console.log('  gi inspect camera move:', JSON.stringify(r));
      check('the first reading is a real one (ok boolean, numbers)', r.first.notSynced === null && Number.isFinite(r.first.now.ceiling), JSON.stringify(r.first));
      check('a move inside the same window cell is still in sync', r.small.applies && r.small.synced, JSON.stringify(r.small));
      const names = ['far into negative x, +z', 'exactly one window width in x (same ring modulo)', 'three widths minus a metre in -x, one in -z'];
      r.trips.forEach((t, i) => {
        check(`${names[i]}: before a frame windowSync says not synced with a reason, inspect gi returns ok:false with it, inspect hdr refuses`,
          t.before.sync.applies && !t.before.sync.synced && /camera/.test(t.before.sync.why) && !t.before.gi.ok && t.before.gi.notSynced === t.before.sync.why && t.before.hdr === 'inspect-gi-window-stale', JSON.stringify(t.before));
        check(`${names[i]}: after one frame it is in sync and inspect hdr reads`, t.after.sync.synced && t.after.hdr === null, JSON.stringify(t.after));
      });
      const d = (a, b) => Math.abs(a - b) <= 0.02 * Math.abs(b) + 1e-3, f = r.first.now, b = r.back.now;
      check(`back at the first pose after the trips the reading is the first one (contrast ${b?.contrast} / ${f.contrast}, ceiling ${b?.ceiling} / ${f.ceiling}, wall foot ${b?.wallFoot?.median} / ${f.wallFoot?.median}) and in sync`,
        r.back2.synced && b && d(b.contrast, f.contrast) && d(b.ceiling, f.ceiling) && d(b.wallFoot?.median, f.wallFoot?.median), JSON.stringify([r.first, r.back]));
      check('the switch off: the window does not follow the camera, which is not reported as out of sync', !r.off.sync.applies && r.off.sync.synced && r.off.gi === null, JSON.stringify(r.off));
    },
  },
  {
    // One GI light for every volume (giPoolNode.tsl.js): the lit material's fragment shader binds the same textures and samplers with 1 volume and with 10. Before the pool
    // each volume was its own light with 3 textures, and 10 volumes asked for 17 samplers, more than WebGPU's 16 per stage: the pipeline did not build.
    name: 'gi pool: a lit material has as many samplers in its fragment shader with 10 volumes as with 1, the GI reader binds at most 4 textures, and the 10-volume pipeline builds without a validation error',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.samplerRun());
      console.log('  gi pool samplers:', JSON.stringify(r));
      check(`the fragment shader reads the GI pool (${r.one.pool})`, r.one.pool && r.ten.pool, JSON.stringify(r));
      check(`samplers in the fragment WGSL: 1 volume ${r.one.samplers}, 10 volumes ${r.ten.samplers} (textures ${r.one.textures} / ${r.ten.textures})`, r.one.samplers > 0 && r.one.samplers === r.ten.samplers && r.one.textures === r.ten.textures, JSON.stringify(r));
      // The binding budget (design §10-7): WebGL2 and WebGPU take 16 sampled textures per fragment stage, and a textured PBR material with 3 shadow maps and an
      // environment map already uses about 12; the GI reader keeps to 4 (index, SH, depth moments, offsets with the cover maps in its spare rows). 6 broke the inn's plaster.
      check(`the GI reader binds ${r.gi} textures in the fragment shader on ${r.backend} (budget 4; ${r.none.textures} without GI, ${r.ten.textures} with 10 volumes)`, r.gi > 0 && r.gi <= 4, JSON.stringify(r));
      check(`10 volumes: ${r.volumes} in describe, no validation error building the pipeline (${r.error ?? 'none'})`, r.volumes === 10 && !r.error, JSON.stringify(r));
    },
  },
  {
    // The inn's lobby, corridor and upstairs under 10 volumes at once on WebGPU: the case that stopped compiling when each volume was a light of its own.
    name: 'gi pool in the showcase inn: 10 volumes compile and draw without a validation error',
    url: '/showcase-inn.html?cam=lobby_sunpatch&time=golden&preset=high',
    async run({ page, check, ev, frames }) {
      await page.waitForFunction(() => window.showcaseInn && engine.ready, null, { timeout: 120000 });
      await frames(4);
      const r = await ev(async () => {
        const dev = engine.renderer.backend.device, c = engine.camera.position, hs = [];
        dev?.pushErrorScope('validation');
        // 10 boxes tiled around the lobby camera, 6 x 4 x 6 m each: overlapping volumes and plenty of bricks
        for (let i = 0; i < 10; i++) { const x = c.x + (i % 5 - 2) * 5, z = c.z + (Math.floor(i / 5) - 0.5) * 6; hs.push(engine.gfx.gi.add({ kind: 'volume', name: `v${i}`, box: { min: [x - 3, c.y - 2, z - 3], max: [x + 3, c.y + 2, z + 3] } })); }
        for (let i = 0; i < 30; i++) { engine.dev.step(1 / 60); await new Promise(requestAnimationFrame); }
        await engine.renderer.compileAsync(engine.scene, engine.camera);
        const err = await dev?.popErrorScope();
        const pool = engine.describe().render.gi.pool;
        for (const h of hs) h.remove();
        return { backend: engine.renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2', error: err ? String(err.message).slice(0, 300) : null, bricks: pool?.bricks, used: pool?.used };
      });
      console.log('  inn 10 volumes:', JSON.stringify(r));
      check(`WebGPU (${r.backend}): 10 volumes, ${r.bricks} bricks in the pool, no validation error (${r.error ?? 'none'})`, r.backend === 'webgpu' && r.bricks > 10 && !r.error, JSON.stringify(r));
    },
  },
  {
    // SH 采集精度（gi-opening 设计 §8.3 (c)）：一个常数 SH_FACE = 64，各档相同，静态烘焙的默认值与 GI 的采集都用它；可见性的 FACE = 16 是另一回事（距离矩，不受开口面积影响）
    name: 'gi capture precision: SH capture SH_FACE = 64 px for every tier (gi.shFace, the static probe bake default), visibility FACE stays 16',
    notRealWebGPU: 'Node constants',
    url: '/tests/threads/',
    async run({ check }) {
      const { SH_FACE } = await import('../../render/probes.js');
      const { FACE } = await import('../../render/probeVisibility.js');
      const { readFileSync } = await import('node:fs');
      const src = ['gi.js', 'giBake.js'].map(f => readFileSync(new URL(`../../render/${f}`, import.meta.url), 'utf8')).join('\n');
      check(`SH_FACE ${SH_FACE} = 64, visibility FACE ${FACE} = 16, gi.js / giBake.js capture SH at gi.shFace = SH_FACE (${/this\.shFace = SH_FACE/.test(src) && /resolution: shFace/.test(src)})`,
        SH_FACE === 64 && FACE === 16 && /this\.shFace = SH_FACE/.test(src) && /resolution: shFace/.test(src), '');
    },
  },
  {
    // render/gi.js 烘焙索引（Node 算术）：冷 brick（没烘完一遍，含这一批里正在烘第一遍的）写 BAKE_DARK（读者给 0 光、0 退路），不写 0。
    // 写 0 时读者只把光乘 0、退路 (1 - c) x L0 照写，看不见同层探针的被遮面（窗台、洞壁）第一遍就按 L0 x 遮天比例发光、被贴面探针采进去，那份光物理上没有。
    name: 'gi bake index: cold bricks (also the ones in the batch baking their first pass) are BAKE_DARK, baked ones bounce 1',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { Gi } = await import('../../render/gi.js');
      const { bakeIndexBounce } = await import('../../render/giBricks.js');
      const { BAKE_DARK } = await import('../../render/giPool.js');
      const cold = { slot: 0, cold: true, bakes: 0, onGpu: false }, warm = { slot: 1, cold: false, bakes: 2, onGpu: true }, idle = { slot: 2, cold: true, bakes: 0, onGpu: false };
      let rows = null;
      const self = { cells: [[0, 0, 0, cold, 1], [1, 0, 0, warm, 0.8], [2, 0, 0, idle, 1]], job: { bricks: [cold, warm] }, pool: { writeIndex: r => { rows = r; } } };
      Gi.prototype._writeIndex.call(self);
      const bake = rows?.map(r => r[5]);
      check(`bakeIndexBounce: cold ${bakeIndexBounce(cold)}, warm ${bakeIndexBounce(warm)} (BAKE_DARK = ${BAKE_DARK})`, bakeIndexBounce(cold) === BAKE_DARK && bakeIndexBounce(warm) === 1, '');
      check(`bake index rows: cold in batch ${bake?.[0]}, warm in batch ${bake?.[1]}, cold outside the batch ${bake?.[2]}; shown bounce only for the brick on the GPU (${rows?.map(r => r[4]).join(', ')})`,
        bake?.[0] === BAKE_DARK && bake?.[1] === 1 && bake?.[2] === BAKE_DARK && rows[0][4] === null && rows[1][4] === 0.8, '');
      // 测量口 firstHopOnly（gi-room-check --gi-pass 1）：一遍分几批时，后面一批的第一遍读得到前面一批刚烘好的光（逐批更新，收敛更快），不再是纯第一跳；
      // 量第一跳时烘焙索引里每个 brick 都按冷的写，显示索引不变
      Gi.prototype._writeIndex.call({ ...self, firstHopOnly: true });
      check(`firstHopOnly: every brick BAKE_DARK in the bake index (${rows?.map(r => r[5]).join(', ')}), shown bounce unchanged (${rows?.map(r => r[4]).join(', ')})`,
        rows?.every(r => r[5] === BAKE_DARK) && rows[1][4] === 0.8, '');
    },
  },
  {
    // render/gi.js 待烘只沿共用面传（第 7 步，Node 算术）：faceNeighbours 给出的面探针号按 SH 数组的序（shIndex：x 向邻居 = ix 为 4 的 25 个，y 向 = iy 为 4 的，z 向 = iz 为 4 的）；
    // 两个 brick 的长房间（沿 x、沿 y 各一次）（窗在 A 的远端），每遍采集 = 窗的光 + α x 格邻居（跨面读对方的烘焙池）的均值，调度按 _finish 的规矩（收敛就停、面上变了才叫邻居）跑到没有待烘的：
    // 结果与两块各跑满 MAX_PASSES 遍的差在收敛判据的量级以内，B 被 A 的面变化叫醒过不止一遍，总遍数少于跑满
    name: 'gi shared-face wake: face probe indices follow the SH order (y and z faces told apart), a two-brick room baked with face-only waking ends within the convergence tolerance of running every pass',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { Gi } = await import('../../render/gi.js');
      const { finishBatch, faceNeighbours } = await import('../../render/giBake.js');
      const { shIndex } = await import('../../render/probeGridRead.tsl.js');
      // _change 读的是 SH 数组（readGrid 的序 ix + iy·N + iz·N²），合成数据也按这个序写；探针序（ix + iz·N + iy·N²）在这里写错会把 y 面与 z 面互换
      const N = 5, NP = 125, SH = 27, at = shIndex, ijk = k => [k % N, Math.floor(k / N) % N, Math.floor(k / (N * N))];
      const brick = (origin, slot) => ({ lvl: 0, s: 1, origin, slot, gone: false, failed: null, pending: 32, bakes: 0, cold: true, baked: null, ref0: null, m: null, mRef: null,
        refine: 0, acc: null, target: null, shown: null, faded: -1, fadeAt: 0, dirty: false, change: 1, mean: 0, sigPasses: 0 });
      const make = list => { const self = Object.create(Gi.prototype); Object.defineProperty(self, 'tierInfo', { value: { refine: 1 } });
        Object.assign(self, { list: [], bricks: new Map(list.map((b, i) => [i, b])), pool: { upload() {} }, passLimit: Infinity, _last: null }); return self; };
      // 面的探针号：x、y、z 三个方向的邻居各一个；每个面 25 个探针，那条轴上的下标全是 4
      const X0 = brick([0, 0, 0], 0), X1 = brick([4, 0, 0], 1), Y1 = brick([0, 4, 0], 2), Z1 = brick([0, 0, 4], 3);
      const faces = faceNeighbours(make([X0, X1, Y1, Z1]), X0), face = n => faces.find(f => f[0] === n)?.[1] ?? [];
      const onFace = (list, a) => list.length === 25 && list.every(k => ijk(k)[a] === 4);
      check(`x / y / z neighbour: 25 face probes each, all with index 4 on that axis in the SH order (${face(X1).length} ${face(Y1).length} ${face(Z1).length})`,
        onFace(face(X1), 0) && onFace(face(Y1), 1) && onFace(face(Z1), 2), JSON.stringify({ y: face(Y1).slice(0, 6), z: face(Z1).slice(0, 6) }));
      // 两 brick 长房间，沿 x 与沿 y 各一次：全局格沿 ax 9 格、另两轴 5 格（ax = 4 的面两块各存一份），A 在 ax = 0 的一面是窗
      const alpha = 0.6, light = (pools, me, other, o, ax) => {
        const out = new Float32Array(NP * SH);
        const value = g => { if (g.some((v, a) => v < 0 || v > (a === ax ? 8 : 4))) return null;
          const mine = g[ax] - o >= 0 && g[ax] - o <= 4, p = mine ? pools.get(me) : pools.get(other), l = g.slice();
          l[ax] = mine ? g[ax] - o : g[ax] - (o ? 0 : 4);
          return p ? p[at(l[0], l[1], l[2]) * SH] : 0; };
        for (let k = 0; k < NP; k++) {
          const l = ijk(k), g = l.slice(); g[ax] += o;
          const nb = [0, 1, 2].flatMap(a => [-1, 1].map(d => { const q = g.slice(); q[a] += d; return value(q); })).filter(v => v !== null);
          const v = (g[ax] === 0 ? 1 : 0) + alpha * nb.reduce((x, y) => x + y, 0) / nb.length;
          for (let c = 0; c < 3; c++) out[at(l[0], l[1], l[2]) * SH + c] = v;
        }
        return out;
      };
      const bake = (schedule, ax) => {
        const step = [0, 0, 0]; step[ax] = 4;
        const A = brick([0, 0, 0], 0), B = brick(step, 1), self = make([A, B]), pools = new Map(), o = new Map([[A, 0], [B, 4]]);
        let passes = 0;
        for (let round = 0; round < 200; round++) {
          const todo = [A, B].filter(b => schedule ? b.pending > 0 : b.bakes < 32);
          if (!todo.length) break;
          const rows = todo.map(b => ({ b, sh: light(pools, b, b === A ? B : A, o.get(b), ax) }));
          const j = { refine: false, bricks: todo, sig: 1, t0: 0, visMs: 0, shMs: 0, stepMaxMs: 0, visCpuMs: 0, captured: 0, vis: {} };
          self.job = j; finishBatch(self, j, rows); passes += todo.length;
          for (const r of rows) pools.set(r.b, r.sh);   // 烘焙池 = 这一遍的采集（copyBake）
        }
        return { A, B, pools, passes };
      };
      for (const ax of [0, 1]) {
        const ref = bake(false, ax), got = bake(true, ax);
        let worst = 0;
        for (const k of ['A', 'B']) for (let i = 0; i < NP; i++) { const r = ref.pools.get(ref[k])[i * SH], g = got.pools.get(got[k])[i * SH]; if (r > 1e-3) worst = Math.max(worst, Math.abs(g - r) / r); }
        check(`${'xy'[ax]}-stacked: face-only waking, worst probe ${(worst * 100).toFixed(2)}% from running all ${ref.passes} passes (<= 5%: the bounce stops at 2% change); ${got.passes} passes, B baked ${got.B.bakes} times, nothing left pending`,
          worst <= 0.05 && got.passes < ref.passes && got.B.bakes > 1 && got.A.pending === 0 && got.B.pending === 0, JSON.stringify({ worst, passes: got.passes, A: got.A.bakes, B: got.B.bakes }));
      }
    },
  },
  {
    // render/giBake.js lightChange (Node arithmetic): a probe that went black counts against the light it had, so a brick whose light went out wakes its neighbour
    // across the shared face (the neighbour would otherwise keep the extinguished bounce), and black probes that stay black converge
    name: 'gi dark face: an extinguished brick wakes its neighbour across the shared face, the neighbour goes dark too, unchanged darkness converges',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { Gi } = await import('../../render/gi.js');
      const { finishBatch } = await import('../../render/giBake.js');
      const NP = 125, SH = 27, fill = v => { const a = new Float32Array(NP * SH); for (let i = 0; i < NP; i++) for (let c = 0; c < 3; c++) a[i * SH + c] = v; return a; };
      const brick = origin => ({ lvl: 0, coord: [0, 0, 0], s: 1, origin, slot: origin[0] / 4, gone: false, failed: null, pending: 0, bakes: 4, cold: false, baked: null, ref0: fill(0.5), m: null, mRef: null,
        refine: 0, acc: null, target: fill(0.5), shown: fill(0.5), faded: -1, fadeAt: 0, dirty: false, change: 0, mean: 0, sigPasses: 4, refinedSig: false, gen: 0, jobGen: 0 });
      const A = brick([0, 0, 0]), B = brick([4, 0, 0]);
      const self = Object.create(Gi.prototype); Object.defineProperty(self, 'tierInfo', { value: { refine: 1 } });
      Object.assign(self, { list: [], bricks: new Map([['a', A], ['b', B]]), pool: { upload() {} }, passLimit: Infinity, _last: null });
      self._wake = Gi.prototype._wake;
      const pass = (b, v) => { const j = { refine: false, bricks: [b], sig: 1, t0: 0, visMs: 0, shMs: 0, stepMaxMs: 0, visCpuMs: 0, captured: 0, vis: {} }; self.job = j; b.pending = Math.max(b.pending, 1); finishBatch(self, j, [{ b, sh: fill(v) }]); };
      pass(A, 0);
      check(`A's light went out: its change is whole (${A.change}) and B across the shared face is woken (pending ${B.pending})`, A.change >= 0.99 && B.pending > 0, JSON.stringify({ A: A.change, B: B.pending }));
      pass(B, 0);
      check(`B baked dark: the extinguished bounce is gone from its target (${B.target?.[0]})`, B.target?.[0] === 0, '');
      pass(A, 0); pass(B, 0);
      check(`black probes that stay black converge: change ${A.change} / ${B.change}, nothing pending (${A.pending} / ${B.pending})`, A.change === 0 && B.change === 0 && A.pending === 0 && B.pending === 0, '');
    },
  },
  {
    // render/gi.js 精修每签名一次（Node 算术）：灯光变了之后开始的精修被反弹段打断（邻居叫醒，_finish 清掉 refine / acc），
    // 收敛后要重新精修，不能走"这个签名精修过"的 m 跟随（m = m旧 + (y0新 − mRef旧)，带着旧灯光的走样修正量）；refinedSig 只在精修做完时置真
    name: 'gi refine: a refine interrupted by a bounce pass after a light change starts again, refinedSig is set only when it finishes',
    notRealWebGPU: 'Node arithmetic on a synthetic brick',
    url: '/tests/threads/',
    async run({ check }) {
      const { Gi } = await import('../../render/gi.js');
      const { finishBatch, finishRefine } = await import('../../render/giBake.js');
      const NP = 125, SH = 27, fill = v => { const a = new Float32Array(NP * SH); for (let i = 0; i < NP; i++) for (let c = 0; c < 3; c++) a[i * SH + c] = v; return a; };
      // 旧签名下精修过：m = 1.0、mRef（做 m 时的 k = 0）= 0.9；签名变了（refinedSig 清掉），新灯光下反弹段已收敛在 0.3
      const b = { lvl: 0, s: 1, origin: [0, 0, 0], slot: 0, gone: false, failed: null, pending: 1, bakes: 5, cold: false, baked: null, ref0: fill(0.3), m: fill(1), mRef: fill(0.9),
        refine: 0, acc: null, target: null, shown: null, faded: -1, fadeAt: 0, dirty: false, change: 1, mean: 0, sigPasses: 1, refinedSig: false };
      const self = Object.create(Gi.prototype); Object.defineProperty(self, 'tierInfo', { value: { refine: 4 } });
      Object.assign(self, { list: [], bricks: new Map([[0, b]]), pool: { upload() {} }, passLimit: Infinity, _last: {} });
      const bounce = () => { const j = { refine: false, bricks: [b], sig: 2, t0: 0, visMs: 0, shMs: 0, stepMaxMs: 0, visCpuMs: 0, captured: 0, vis: {} }; self.job = j; b.pending = 1; finishBatch(self, j, [{ b, sh: fill(0.3) }]); };
      bounce();
      const started = b.refine === 1 && !b.refinedSig;
      bounce();   // 邻居叫醒的一遍反弹段落在精修第一遍之前：精修作废
      const restarted = b.refine === 1 && !b.refinedSig;
      const j = { refine: true, bricks: [b], t0: 0, stepMaxMs: 0 }; self.job = j; finishRefine(self, j, [{ b, sh: fill(0.3) }]);
      const m = /** @type {Float32Array} */ (b.m)[0];
      check(`refine starts (${started}), starts again after the interrupting bounce pass (${restarted}), finishes with m = the new light 0.3 (${m.toFixed(3)}; following the old m gives 0.4) and refinedSig set (${b.refinedSig})`,
        started && restarted && Math.abs(m - 0.3) < 1e-6 && b.refinedSig === true && b.refine === 0, '');
    },
  },
  {
    // render/gi.js h.refresh() 落在一批进行中（Node 算术）：refresh 给 brick 的代号加一，这一批收尾时代号变了就丢掉结果。
    // 不丢的话，这一批的 change 小于 CONVERGED 时 pending 被写成 0、cold 写成 false，refresh 要的可见性与重烘不再做，info 报 ready
    name: 'gi refresh mid-batch: a refresh during a bounce or refine batch survives its finish (needVis, cold and pending stay, the result is dropped)',
    notRealWebGPU: 'Node arithmetic on a synthetic brick',
    url: '/tests/threads/',
    async run({ check }) {
      const { Gi } = await import('../../render/gi.js');
      const { finishBatch, finishRefine } = await import('../../render/giBake.js');
      const { refreshBrick } = await import('../../render/giBricks.js');
      const NP = 125, SH = 27, fill = v => { const a = new Float32Array(NP * SH); for (let i = 0; i < NP; i++) for (let c = 0; c < 3; c++) a[i * SH + c] = v; return a; };
      const b = { lvl: 0, s: 1, origin: [0, 0, 0], slot: 0, gone: false, failed: null, pending: 1, bakes: 5, cold: false, needVis: false, baked: null, ref0: fill(0.3), m: null, mRef: null,
        refine: 0, acc: null, target: null, shown: null, faded: -1, fadeAt: 0, dirty: false, change: 1, mean: 0, sigPasses: 1, refinedSig: false, gen: 0, jobGen: 0 };
      const self = Object.create(Gi.prototype); Object.defineProperty(self, 'tierInfo', { value: { refine: 4 } });
      Object.assign(self, { list: [], bricks: new Map([[0, b]]), pool: { upload() {} }, passLimit: Infinity, _last: {} });
      // 反弹段：开始时记代号（_start），采集中 refresh，收尾的 change 是 0（维持性重烘）
      const j = { refine: false, bricks: [b], sig: 1, t0: 0, visMs: 0, shMs: 0, stepMaxMs: 0, visCpuMs: 0, captured: 0, vis: {} }; self.job = j; b.jobGen = b.gen;
      refreshBrick(b);
      finishBatch(self, j, [{ b, sh: fill(0.3) }]);
      const bounce = { needVis: b.needVis, cold: b.cold, pending: b.pending, bakes: b.bakes };
      // 对照：没 refresh 的同一批收尾，pending 归 0（收敛）
      const c = { ...b, gen: 0, jobGen: 0, needVis: false, cold: false, pending: 1 }; self.bricks.set(1, c);
      const jc = { ...j }; self.job = jc; finishBatch(self, jc, [{ b: c, sh: fill(0.3) }]);
      // 精修段：精修中 refresh，这一遍作废，m 不写
      Object.assign(b, { refine: 1, acc: fill(0.3), pending: 0, needVis: false, cold: false }); b.jobGen = b.gen;
      const jr = { refine: true, bricks: [b], t0: 0, stepMaxMs: 0 }; self.job = jr;
      refreshBrick(b);
      finishRefine(self, jr, [{ b, sh: fill(0.3) }]);
      check(`bounce batch: refresh survives (needVis ${bounce.needVis}, cold ${bounce.cold}, pending ${bounce.pending}, bakes still ${bounce.bakes}); without refresh the same finish converges (pending ${c.pending})`,
        bounce.needVis && bounce.cold && bounce.pending === 32 && bounce.bakes === 5 && c.pending === 0 && !c.cold, '');
      check(`refine batch: refresh drops the pass (m ${b.m}, needVis ${b.needVis}, pending ${b.pending})`, b.m === null && b.needVis && b.pending === 32, '');
    },
  },
  {
    // render/giCover.js CoverRing.settled（Node 算术）：h.refresh() 的 invalidate 入队后，要等某帧 advance() 画、回读完、再等下一帧 advance() 落地才进 CPU 分层图；
    // 可见性在建吸附之前等"足迹上的队列项都落地"（gi.js），帧慢、屋顶晚到时吸附也按新图。不相交的矩形不等；连败放弃的项不让等待卡死
    name: 'gi cover settled: a wait on a rect resolves only after the queued invalidation over it landed (the late roof is in the CPU map by then), not for disjoint rects, and after a lost rect',
    notRealWebGPU: 'Node arithmetic on a CoverRing with a fake draw',
    url: '/tests/threads/',
    async run({ check }) {
      const { CoverRing } = await import('../../render/giCover.js');
      const S = 32, t = 0.5, pending = [], tick = () => new Promise(r => setTimeout(r, 0));
      let roof = false, broken = false;
      const draw = function* (r) { return new Promise((res, rej) => pending.push(() => {
        if (broken) { rej(new Error('readback lost')); return; }
        const w = r.x1 - r.x0, h = r.z1 - r.z0, top = new Float32Array(w * h), bottom = new Float32Array(w * h);
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
          const x = (r.x0 + i + 0.5) * t, z = (r.z0 + j + 0.5) * t;
          top[j * w + i] = roof && x > 4 && x < 8 && z > 4 && z < 8 ? 3 : 0;
        }
        res({ top, bottom });
      })); };
      const flush = async () => { for (const f of pending.splice(0)) f(); await tick(); };
      const ring = new CoverRing({ size: S, texel: t, lat0: 0 }, { draw, error() {} });
      ring.moveTo(0, 0); ring.advance(); await flush(); ring.advance();
      const box = (a, b) => ({ min: { x: a, z: a }, max: { x: b, z: b } });
      // 屋顶晚到：refresh 让盒子失效；回读回来了但还没落地（这一帧的 land 还没跑）
      roof = true; ring.invalidate(box(4, 8));
      let near = false, far = false;
      ring.settled(box(3, 9)).then(() => { near = true; }); ring.settled(box(12, 14)).then(() => { far = true; });
      ring.advance(); await flush();
      const early = { near, far, top: ring.maps().top(6, 6) };
      ring.advance(); await tick();
      check(`over the invalidated box the wait holds until land (${early.near} before, ${near} after) and the roof is in the CPU map by then (${early.top} -> ${ring.maps().top(6, 6)}); a disjoint rect does not wait (${early.far})`,
        !early.near && near && early.far && early.top === 0 && ring.maps().top(6, 6) === 3, '');
      // 回读不能用：三次都失败的项进 lost，不让等待卡死
      broken = true; ring.invalidate(box(4, 8));
      let gaveUp = false; ring.settled(box(4, 8)).then(() => { gaveUp = true; });
      for (let k = 0; k < 3; k++) { ring.advance(); await flush(); }
      await tick();
      check(`a rect lost after three failed reads releases its waiters (${gaveUp}, lost ${ring.lost.length})`, gaveUp && ring.lost.length === 1, '');
    },
  },
  {
    // 自动铺与只采要用的探针（第 7 步，Node 算术）：池满时谁留下（keepBricks：游戏体积的先，自动铺的按被遮探针数从多到少、同数近的先，丢的是被遮最少、再是最远的）；
    // 一个半埋的 brick（盒子房的地板在它中间，下半截在 3 m 厚的地基里，可见性把实心里的探针标停用）只采屋里那层：自动铺的 = 被遮且没停用的，
    // 体积的 = 盒外扩一个间距以内且没停用的；池里的偏移把不采的标停用（读者跳过），CPU 的偏移保留真分层
    name: 'gi auto: pool-full keep order, a half-buried brick captures only its covered (auto) or in-box (volume) active probes, the pool offsets mark the rest inactive',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { decodeW, encodeW, COVER } = await import('../../render/giCover.js'), { keepBricks, classifyBrick } = await import('../../render/giClassify.js');
      const { Gi } = await import('../../render/gi.js');
      const want = [{ b: 'auto-few-near', game: false, covered: 3, dist: 1 }, { b: 'auto-many-far', game: false, covered: 90, dist: 30 }, { b: 'game-few', game: true, covered: 1, dist: 50 },
        { b: 'auto-few-far', game: false, covered: 3, dist: 9 }, { b: 'auto-mid', game: false, covered: 40, dist: 5 }];
      const keep = n => [...keepBricks(want, n)].sort().join(' ');
      check(`capacity 3 keeps the game brick, then the most covered (${keep(3)}); capacity 4 adds the nearer of the two 3-probe bricks (${keep(4)})`,
        keep(3) === 'auto-many-far auto-mid game-few' && keep(4) === 'auto-few-near auto-many-far auto-mid game-few', '');
      // 盒子房：内 x, z -4..4，地板 0（地基 -3..0），屋顶 3..3.2；brick 原点 (-2, -2, -2)，间距 1：iy 0..1 在地基里，iy 2 贴地板上 0，iy 3..4 在屋里
      const maps = { top: (x, z) => Math.abs(x) <= 4.2 && Math.abs(z) <= 4.2 ? 3.2 : 0, bottom: () => -3 };
      const origin = [-2, -2, -2], s = 1, off = new Float32Array(125 * 4), N = 5;
      // 可见性：实心里的探针（y < 0）背面多、标停用；贴地板的那排（y = 0）挪到地板上 0.1 m（偏移 y），仍在屋里
      for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) for (let ix = 0; ix < N; ix++) {
        const k = (ix + iz * N + iy * N * N) * 4, y = origin[1] + iy * s;
        if (y < 0) off[k + 3] = encodeW({ inactive: true }); else if (y === 0) off[k + 1] = 0.1;
      }
      const layers = classifyBrick(off, origin, s, s, maps);
      const roomProbes = 3 * 25;   // y = 0（挪到 0.1）、1、2 三排都在屋里、都被遮
      const self = Object.create(Gi.prototype), auto = { origin, s, offsets: off, owner: null }, used = self._used(auto), count = u => u.reduce((n, v) => n + v, 0);
      check(`half-buried auto brick: ${layers.covered} covered of the active probes, ${count(used)} captured (= ${roomProbes}: the floor row and the two rows above; the 50 in the ground slab are inactive)`,
        layers.covered === roomProbes && count(used) === roomProbes, JSON.stringify(layers));
      // 体积盒只到 y 1.2：盒外扩一个间距 = y 2.2，y = 2 的那排还要，没有更高的；全是屋里的探针
      const T = (await import('three')), box = new T.Box3(new T.Vector3(-3, 0, -3), new T.Vector3(3, 1.2, 3));
      const vol = { origin, s, offsets: off, owner: { box } }, vused = self._used(vol);
      check(`half-buried volume brick (box y 0..1.2): ${count(vused)} captured = the three active rows inside the box widened by a spacing (75)`, count(vused) === 75, '');
      auto.used = used; auto.captured = null;
      const po = self._poolOffsets(auto);
      let marked = 0, kept = 0;
      for (let k = 0; k < 125; k++) { if (!used[k] && decodeW(po[k * 4 + 3]).inactive) marked++; if (used[k] && po[k * 4 + 3] === off[k * 4 + 3]) kept++; }
      check(`pool offsets: the ${125 - roomProbes} probes not captured are inactive in the pool (${marked}), the captured keep their layer (${kept}); the CPU copy is untouched (layer ${off[(2 * 25 + 12) * 4 + 3]} = covered ${COVER.covered})`,
        marked === 125 - roomProbes && kept === roomProbes && off[(2 * 25 + 12) * 4 + 3] === COVER.covered, '');
    },
  },
  {
    // 自动铺的 brick 也采和被遮探针同格的露天探针（Node 算术）：读者的露天份额先读看得见的露天探针，看不见的再借被遮层；格里没有露天探针时门窗洞外的露天点整份借到屋里的光。
    // brick 原点 (-2, 0.5, -2)、间距 1，屋顶边在 x = 0.5：x <= 0 且 y < 3 的被遮（3 x 3 x 5 = 45），其余露天；挨着被遮的露天探针要采（x = 1 的四排 20 个、屋顶上 y = 3.5 那排 15 个），
    // 隔一格的（x = 2、y = 4.5）不采；停用的探针挨着被遮也不采；池里采到的露天探针保留露天层，读者读得到
    name: 'gi auto open neighbours: an auto brick also captures the open probes that share a cell with a covered probe, not the ones a cell farther, the pool keeps them open',
    notRealWebGPU: 'Node arithmetic on a synthetic brick',
    url: '/tests/threads/',
    async run({ check }) {
      const { decodeW, encodeW } = await import('../../render/giCover.js');
      const { Gi } = await import('../../render/gi.js');
      const { probeIndex } = await import('../../render/probeGridRead.tsl.js');
      const N = 5, origin = [-2, 0.5, -2], s = 1, off = new Float32Array(125 * 4);
      for (let iy = 0; iy < N; iy++) for (let iz = 0; iz < N; iz++) for (let ix = 0; ix < N; ix++) {
        const x = origin[0] + ix * s, y = origin[1] + iy * s;
        off[probeIndex(ix, iy, iz) * 4 + 3] = encodeW({ covered: x <= 0 && y < 3 });
      }
      off[probeIndex(3, 0, 2) * 4 + 3] = encodeW({ inactive: true });   // x = 1, y = 0.5：挨着被遮，但停用
      const self = Object.create(Gi.prototype), b = { origin, s, offsets: off, owner: null }, used = self._used(b);
      const at = (x, y, z) => used[probeIndex(x - origin[0], y - origin[1], z - origin[2])];
      let n = 0; for (const v of used) n += v;
      check(`${n} captured = 45 covered + 19 open beside them at x = 1 (one inactive) + 15 open above the roof row (79)`, n === 79, '');
      check(`beside the roof edge (1, 1.5, 0) ${at(1, 1.5, 0)}, above the roof (-1, 3.5, 0) ${at(-1, 3.5, 0)}: captured; a cell farther (2, 1.5, 0) ${at(2, 1.5, 0)}, (-1, 4.5, 0) ${at(-1, 4.5, 0)}: not; the inactive one ${at(1, 0.5, 0)}: not`,
        at(1, 1.5, 0) === 1 && at(-1, 3.5, 0) === 1 && at(2, 1.5, 0) === 0 && at(-1, 4.5, 0) === 0 && at(1, 0.5, 0) === 0, '');
      b.used = used; b.captured = null;
      const po = self._poolOffsets(b), k = probeIndex(3, 1, 2);
      const w = decodeW(po[k * 4 + 3]);
      check(`pool offset of the captured open probe (1, 1.5, 0): open (inactive ${w.inactive}, covered ${w.covered}, eave ${w.eave})`, !w.inactive && !w.covered && !w.eave, '');
    },
  },
  {
    // the capture's stand-in sun map side (Node arithmetic): set by the tier's spacing alone, never by the box, so the shadow node (in three's light-set key) and the
    // capture programs the startup compile built stay valid for the whole run; a texel no coarser than spacing / 24 over the 100 m an auto-lay window spans, capped by the device
    name: 'gi sun proxy map size: follows the tier spacing only (no box), a texel no coarser than a 24th of the spacing over 100 m, capped by the device limit',
    notRealWebGPU: 'Node arithmetic',
    url: '/tests/threads/',
    async run({ check }) {
      const { sunProxyMapSize } = await import('../../render/giBake.js');
      const high = sunProxyMapSize(1, 4096), medium = sunProxyMapSize(1.25, 4096), low = sunProxyMapSize(1.5, 4096), fine = sunProxyMapSize(0.5, 4096), soft = sunProxyMapSize(2, 4096);
      check(`high ${high} px, medium ${medium}, low ${low}, software (2 m) ${soft}: 100 m at <= spacing / 24, multiples of 64`,
        [[high, 1], [medium, 1.25], [low, 1.5], [soft, 2]].every(([n, s]) => 100 / n <= s / 24 && n % 64 === 0), '');
      check(`a 0.5 m spacing is capped at the device limit (${fine})`, fine === 4096, '');
    },
  },
  {
    // 合批的房子进高度图（heightField.js 相机多开 RESERVED_LAYERS.batched）：8 栋只经 engine.gfx.batching 合批的房子（墙、地板、屋顶），原件在合批层、画的是 InstancedMesh；
    // 房子之间一片 InstancedMesh 草。自上 / 自下两张图（层掩码 = 主相机的，GI 与雾都这样传）合批时与关掉合批时逐纹素相同；屋里一点按两张图被遮、遮天比例相同（雾的遮天读同一张图）；草不进图
    name: 'gi cover batched: a house drawn through engine.gfx.batching is in the height maps through its originals (equal to unbatched texel by texel), grass instances are not',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.batchedHeightRun());
      console.log('  batched heights:', JSON.stringify(r));
      check(`batched: ${r.on.batched} of ${r.parts} house meshes in batches, ${r.on.offDefault} of them off the main camera's layers; batching off: ${r.off.batched} batched, ${r.off.offDefault} off`,
        r.on.batched === r.parts && r.on.offDefault === r.parts && r.off.batched === 0 && r.off.offDefault === 0, JSON.stringify(r));
      check(`top and bottom maps equal batched and unbatched (${r.topDiff} / ${r.bottomDiff} texels differ); roof ${r.on.roof} (3.2), floor below ${r.on.floor}`, r.topDiff === 0 && r.bottomDiff === 0 && Math.abs(r.on.roof - 3.2) < 1e-3, '');
      check(`inside the batched house: covered (${r.on.covered}), sky share ${r.on.sky} = unbatched ${r.off.sky}; the grass is not in the map (top ${r.on.grassTop} = the ground -0.2)`,
        r.on.covered && r.off.covered && r.on.sky === r.off.sky && Math.abs(r.on.grassTop + 0.2) < 1e-3, '');
    },
  },
  {
    // heightField.js drawStatic draws with three's Lighting off: the scene's light set is out of its render objects' keys, so a light added or removed between two
    // passes builds nothing (with it in, every static's render object was rebuilt: a 1-2 s cover pass in a 27k-mesh town each time the light pool swapped a lamp).
    // The renderer's lighting is on again after each pass; the heights do not change
    name: 'gi cover lights: a height-map pass builds no program when the scene\'s lights change between passes, the renderer is lit again after it',
    url: '/tests/gi-volume/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const d = await ev(() => window.heightLightsRun());
      console.log('  height passes:', JSON.stringify(d));
      check(`programs built per pass: ${d.map(x => `${x.name} ${x.built}`).join(', ')}; none after the first`, d.slice(1).every(x => x.built === 0), JSON.stringify(d));
      check(`lighting on after every pass, roof 3.1 in each (${d.map(x => x.roof).join(', ')})`, d.every(x => x.lighting && Math.abs(x.roof - 3.1) < 1e-3), JSON.stringify(d));
    },
  },
  {
    // 埋入判据（Node 算术）：自动铺选候选时，探针下方的有符号面数（朝下 +1、朝上 −1，heightField.js solidCount 的定义，这里由解析的面表算）> 0 = 埋在实心里，
    // probeCover 判停用、coveredProbeCounts 不算。3 m 厚地基上一间 3 m 单层房（屋顶板 3..3.2），两种间距 x 四种格对齐：地基里的格点探针全停用，屋里的全被遮（间距 1 时三排）；
    // 没有它时地基里的也算被遮（旅馆整窗那一层格 4248 个候选的来由）。单片地形上方计数 −1、单片屋顶下 0（在上方不计），都不停用；有顶无底的盒子（漏判情形）
    // 照旧被遮。CoverRing 的计数：按项入队时的 y 落地、竖直换格只重画计数（不重分层、经 io.buried 通知）、不在格点上的点读 0。半埋 brick 的采集数仍为 75。
    name: 'gi buried: probes inside a thick foundation are not auto-lay candidates (signed face count below > 0), the room above stays covered on four alignments, sheets and a bottomless box are not buried, the ring lands counts per row',
    notRealWebGPU: 'Node arithmetic on analytic faces',
    url: '/tests/threads/',
    async run({ check }) {
      const { CoverRing, COVER, TEXELS_PER_SPACING, encodeW } = await import('../../render/giCover.js'), { probeCover, coveredProbeCounts, classifyBrick } = await import('../../render/giClassify.js');
      const { Gi } = await import('../../render/gi.js');
      // 面表：{ y, up, x0, x1, z0, z1 }；盒子 = 朝上的顶面 + 朝下的底面（侧面从上看没有面积）。面在探针高度上也算在下方（与 solidCount 的 step 同：贴着地板面的探针得 0）
      const box = (x0, x1, y0, y1, z0, z1, o = {}) => [...(o.noTop ? [] : [{ y: y1, up: true, x0, x1, z0, z1 }]), ...(o.noBottom ? [] : [{ y: y0, up: false, x0, x1, z0, z1 }])];
      const count = faces => (x, y, z) => faces.reduce((n, f) => n + (f.y <= y && x > f.x0 && x < f.x1 && z > f.z0 && z < f.z1 ? (f.up ? -1 : 1) : 0), 0);
      const mapsOf = (faces, solid = true) => {
        const at = (x, z) => faces.filter(f => x > f.x0 && x < f.x1 && z > f.z0 && z < f.z1).map(f => f.y);
        return { top: (x, z) => { const ys = at(x, z); return ys.length ? Math.max(...ys) : NaN; }, bottom: (x, z) => { const ys = at(x, z); return ys.length ? Math.min(...ys) : NaN; }, ...(solid ? { solid: count(faces) } : {}) };
      };
      // 房子 x, z -4.2..4.2：地基 y -3..0（厚板），屋顶板 3..3.2
      const house = [...box(-4.2, 4.2, -3, 0, -4.2, 4.2), ...box(-4.2, 4.2, 3, 3.2, -4.2, 4.2)];
      let worst = { foundationActive: 0, roomRows: Infinity, roomNotCovered: 0, candWith: 0, candWithout: 0, buried: 0 };
      for (const s of [1, 1.5]) for (const a of [0, 0.25, 0.5, 0.75]) {
        const shift = s / 2 + a * s, maps = mapsOf(house), rows = new Set();
        for (let iz = -2; iz <= 2; iz++) for (let ix = -2; ix <= 2; ix++) for (let iy = -4; iy <= 4; iy++) {
          const x = ix * s + shift, z = iz * s + shift, y = iy * s + shift;
          if (Math.abs(x) > 4.2 - s || Math.abs(z) > 4.2 - s) continue;   // 足迹整个在房里
          const w = probeCover(maps, x, y, z, s, s);
          if (y > -3 && y < 0 && w !== COVER.inactive) worst.foundationActive++;
          if (y > 0 && y < 3 - 0.1 * s) { if (w === COVER.covered) rows.add(iy); else worst.roomNotCovered++; }
        }
        worst.roomRows = Math.min(worst.roomRows, rows.size);
        // 候选：同一列，有 / 没有计数
        const g = { s, shift, n: 5 }, tally = { eaveFlips: 0, overGuard: 0, buried: 0 };
        const sum = m => { let n = 0; for (const v of m.values()) n += v; return n; };
        worst.candWith = Math.max(worst.candWith, sum(coveredProbeCounts(maps, -1, -1, -2, 1, g, tally)) - sum(coveredProbeCounts(mapsOf(house, false), -1, -1, -2, 1, g)));
        worst.buried = Math.max(worst.buried, tally.buried);
        if (s === 1 && a === 0) worst.candWithout = sum(coveredProbeCounts(mapsOf(house, false), -1, -1, -2, 1, g)) - sum(coveredProbeCounts(maps, -1, -1, -2, 1, g));
      }
      check(`3 m foundation under a 3 m room, 2 spacings x 4 alignments: every lattice probe in the foundation inactive (${worst.foundationActive} active), every probe in the room covered (${worst.roomNotCovered} not, fewest rows ${worst.roomRows})`,
        worst.foundationActive === 0 && worst.roomNotCovered === 0 && worst.roomRows >= 1, JSON.stringify(worst));
      check(`candidates: the count drops the buried probes (${worst.candWithout} fewer on one column) and never adds any (${worst.candWith}); ${worst.buried} counted as buried`, worst.candWithout > 0 && worst.candWith <= 0 && worst.buried > 0, '');
      const terrain = box(-20, 20, -1, 0, -20, 20, { noBottom: true }), sheetCount = count(terrain)(0, 1.5, 0), roof = box(-4, 4, 3, 3, -4, 4, { noBottom: true });
      const roofCount = count([...roof, ...terrain])(0, 1.5, 0);
      const bottomless = [...terrain, ...box(-4, 4, 0.5, 2.5, -4, 4, { noBottom: true })];   // a box with top and sides only, on terrain
      const inBox = probeCover(mapsOf(bottomless), 0.5, 1.5, 0.5, 1, 1), inBoxBefore = probeCover(mapsOf(bottomless, false), 0.5, 1.5, 0.5, 1, 1);
      check(`single-sheet terrain: count ${sheetCount} <= 0; under a single-sheet roof: ${roofCount} <= 0; inside a bottomless box: ${inBox} as before (${inBoxBefore}, covered ${COVER.covered})`,
        sheetCount <= 0 && roofCount <= 0 && inBox === inBoxBefore && inBox === COVER.covered, '');
      // 半埋 brick（与 pool-full 同一个）：分层带着计数也只采屋里三排
      const maps2 = { ...mapsOf([...box(-4.2, 4.2, -3, 0, -4.2, 4.2), ...box(-4.2, 4.2, 3, 3.2, -4.2, 4.2)]) }, origin = [-2, -2, -2], off = new Float32Array(500);
      for (let iy = 0; iy < 5; iy++) for (let k = 0; k < 25; k++) { const p = (iy * 25 + k) * 4, y = -2 + iy; if (y < 0) off[p + 3] = encodeW({ inactive: true }); else if (y === 0) off[p + 1] = 0.1; }
      classifyBrick(off, origin, 1, 1, maps2);
      const self = Object.create(Gi.prototype), used = self._used({ origin, s: 1, offsets: off, owner: null }), captured = used.reduce((n, v) => n + v, 0);
      check(`half-buried auto brick with the counts: ${captured} captured (75)`, captured === 75, '');
      // CoverRing：假的 io.draw 按解析面表交回格点计数
      const s = 1, t = s / TEXELS_PER_SPACING, L = TEXELS_PER_SPACING, size = 64, R = 9, truth = count(house), calls = { buried: 0, relayer: 0, solidOnly: 0 };
      const ring = new CoverRing({ size, texel: t, lat0: s / 2 - t / 2, rows: R }, {
        draw: function* (r, o) {
          if (o.solidOnly) calls.solidOnly++;
          const X0 = Math.ceil(r.x0 / L), X1 = Math.ceil(r.x1 / L), Z0 = Math.ceil(r.z0 / L), Z1 = Math.ceil(r.z1 / L), counts = new Int8Array((X1 - X0) * (Z1 - Z0) * R);
          for (let Z = Z0; Z < Z1; Z++) for (let X = X0; X < X1; X++) for (let k = 0; k < R; k++) counts[((Z - Z0) * (X1 - X0) + (X - X0)) * R + k] = truth(X * s + s / 2, (o.y + k) * s + s / 2, Z * s + s / 2);
          const n = (r.x1 - r.x0) * (r.z1 - r.z0), solid = { x0: X0, z0: Z0, w: X1 - X0, h: Z1 - Z0, counts };
          return Promise.resolve(o.solidOnly ? { solid } : { top: new Float32Array(n).fill(NaN), bottom: new Float32Array(n).fill(NaN), solid });
        },
        relayer: () => calls.relayer++, buried: () => calls.buried++,
      });
      const settle = async () => { for (let i = 0; i < 20 && (ring.queue.length || !ring.at); i++) { await new Promise(r => setTimeout(r, 0)); ring.advance(); } };
      const wrongAt = () => { let bad = 0, pos = 0; const at = ring.at; for (let X = at.x / L; X < (at.x + size) / L; X++) for (let Z = at.z / L; Z < (at.z + size) / L; Z++) for (let k = 0; k < R; k++) { const x = X + 0.5, y = at.y + k + 0.5, z = Z + 0.5, v = ring.solidAt(x, y, z); if (v !== truth(x, y, z)) bad++; if (v > 0) pos++; } return { bad, pos }; };
      ring.moveTo(-32, -32, -4); await settle();
      const first = wrongAt(), relayer0 = calls.relayer;
      ring.moveTo(-32, -32, -2); await settle();
      const moved = wrongAt();
      check(`ring counts: every lattice point and row equals the faces (${first.bad} wrong, ${first.pos} buried); one cell up redraws only the counts (${calls.solidOnly} solid-only draw, relayer ${calls.relayer - relayer0} more, buried notice ${calls.buried}) and still equals them (${moved.bad} wrong, ${moved.pos} buried)`,
        first.bad === 0 && first.pos > 0 && moved.bad === 0 && moved.pos > 0 && moved.pos < first.pos && calls.solidOnly === 1 && calls.relayer === relayer0 && calls.buried === 1, '');
      check(`off the lattice (a moved probe) and outside the rows the count reads 0: ${ring.solidAt(0.8, -0.5, 0.5)}, ${ring.solidAt(0.5, -40.5, 0.5)}; on the lattice inside the foundation ${ring.solidAt(0.5, -0.5, 0.5)}`,
        ring.solidAt(0.8, -0.5, 0.5) === 0 && ring.solidAt(0.5, -40.5, 0.5) === 0 && ring.solidAt(0.5, -0.5, 0.5) === 1, '');
    },
  },
  ...['webgpu', 'webgl2'].map(backend => ({
    // 埋入计数的真回读（tests/gi-volume/solidCountCheck.js，native 跑同一段）：一块 1 m 厚板、3 m 地基 + 屋顶板、单片地形，窗口整窗画一次、再往上一格只重画计数，
    // 每个格点每行的计数 = 解析值（加法混合、frontFacing、半精度回读的行距、格点纹素中心在这个后端都对）；dispose 后纹理数回到原值
    name: `gi buried readback (${backend}): the signed face counts at every lattice point and probe row equal the analytic ones, before and after a cell up`,
    url: `/tests/gi-volume/index.html${backend === 'webgl2' ? '?webgl2' : ''}`,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 90000 });
      const r = await ev(() => window.solidCountRun());
      console.log(`  solid count (${backend}):`, JSON.stringify(r));
      check(`${r.points} lattice points x rows: ${r.wrong} wrong (${r.buried} buried, ${r.sheet} over the sheet), after a cell up ${r.wrongAfterMove} wrong (${r.buriedAfterMove} buried), the move drew only counts (${r.solidOnlyDrawn})`,
        r.wrong === 0 && r.buried === 64 && r.sheet > 0 && r.wrongAfterMove === 0 && r.buriedAfterMove === 32 && r.solidOnlyDrawn, JSON.stringify(r.firstWrong));
      check(`dispose hands the textures back (${r.texturesLeft} left)`, r.texturesLeft === 0, '');
    },
  })),
  {
    // 旅馆（高档）开自动铺：埋在厚地面板里的探针不再算候选。没有埋入判据时整窗那一层格 4248 个候选、池满 512；现在候选 ≤ 池容量、没有丢的，buried > 0
    name: 'gi auto buried in the showcase inn: candidates fit the high pool (<= 512) with none dropped, buried probes counted',
    url: '/showcase-inn.html?cam=lobby_sunpatch&time=golden&preset=high',
    timeout: 300000,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.showcaseInn && engine.ready, null, { timeout: 120000 });
      const r = await ev(async () => {
        const gi = engine.gfx.gi;
        gi.set({ auto: true });
        const t0 = performance.now();
        for (let i = 0; i < 600; i++) {
          engine.dev.step(1 / 60); await new Promise(requestAnimationFrame);
          const c = gi.pool?.cover;
          if (c?.at && !c.queue.length && !gi.dirty && i > 10) break;
        }
        const ms = Math.round(performance.now() - t0), pool = engine.describe().render.gi.pool;
        gi.set({ auto: false });
        return { ms, capacity: pool?.capacity, auto: pool?.auto, buried: pool?.cover?.buried, landMs: pool?.cover?.lastMs, cpuMB: pool?.cpuMB };
      });
      console.log('  inn auto buried:', JSON.stringify(r));
      check(`${r.auto?.candidates} candidates <= ${r.capacity} (high), dropped ${r.auto?.dropped ?? 0}, buried ${r.buried}`, r.capacity === 512 && r.auto?.candidates > 0 && r.auto.candidates <= 512 && !r.auto.dropped && r.buried > 0, JSON.stringify(r));
    },
  },
  {
    // render/gi.js 两段式（gi-opening 设计 §8.7.3，Node 算术）：反弹段 change 只拿 k = 0 比 ref0；收敛后精修到 K 次、等权平均、写回烘焙池一次；k = 1 与 k = 0 一样就提前停；
    // 暖重烘签名不变时留着 m、写回一次、不精修、不触发邻居（Fable 审 M1 的回归：拿 target 比会每次重烘都判"变了"，A↔B 永远停不下来）；光变了时显示 m + (y0 − mRef)
    name: 'gi refine: bounce change against ref0, K captures averaged and written back once, early stop, a warm rebake with unchanged light keeps m and leaves the neighbours alone',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { Gi } = await import('../../render/gi.js');
      const { finishBatch } = await import('../../render/giBake.js');
      const NP = 125, SHN = NP * 27, K = 4, uploads = [];
      const sh = f => Float32Array.from({ length: SHN }, (_, i) => (1 + (i % 27 < 3 ? 0 : 0.01 * (i % 27))) * f);
      const brick = origin => ({ lvl: 0, coord: [0, 0, 0], s: 1, origin, slot: 0, gone: false, failed: null, pending: 32, bakes: 0, cold: true, baked: null, ref0: null, m: null, mRef: null,
        refine: 0, acc: null, target: null, shown: null, faded: -1, fadeAt: 0, dirty: false, change: 1, mean: 0, sigPasses: 0, refinedSig: false });
      const A = brick([0, 0, 0]), B = brick([20, 0, 0]), Nb = brick([4, 0, 0]);
      Object.assign(Nb, { bakes: 3, pending: 0, cold: false, target: sh(1), shown: sh(1) });
      const self = Object.create(Gi.prototype);
      Object.defineProperty(self, 'tierInfo', { value: { refine: K } });
      Object.assign(self, { list: [], bricks: new Map([['a', A], ['b', B], ['n', Nb]]), pool: { upload: (l, to) => uploads.push([to, l.length]) }, _last: null });
      const run = (refine, rows) => { const j = { refine, bricks: rows.map(r => r.b), sig: 1, t0: 0, visMs: 0, shMs: 0, stepMaxMs: 0, visCpuMs: 0, captured: 0, vis: {} }; self.job = j; finishBatch(self, j, rows); };
      run(false, [{ b: A, sh: sh(1) }, { b: B, sh: sh(1) }]);
      run(false, [{ b: A, sh: sh(1) }, { b: B, sh: sh(1) }]);
      check(`bounce converged (change ${A.change}) -> refine starts at k = 1 for both`, A.pending === 0 && A.refine === 1 && B.refine === 1, JSON.stringify([A.pending, A.refine]));
      run(true, [{ b: A, sh: sh(1.1) }, { b: B, sh: sh(1) }]);
      check(`B: k = 1 equal to k = 0 stops early (m = the two, ${B.m?.[0]})`, B.refine === 0 && B.m?.[0] === 1, '');
      Nb.pending = 0;
      run(true, [{ b: A, sh: sh(1.2) }]); run(true, [{ b: A, sh: sh(1.3) }]);
      const want = (1 + 1.1 + 1.2 + 1.3) / 4;
      check(`A: K = ${K} captures averaged with equal weights (m ${A.m?.[0].toFixed(4)} = ${want.toFixed(4)}), shown as the target, written back to the bake pool once`,
        A.refine === 0 && Math.abs(A.m[0] - want) < 1e-6 && Math.abs(A.target[0] - want) < 1e-6 && uploads.filter(u => u[0] === 'bake').length === 2, JSON.stringify(uploads));
      check(`m differs from k = 0 by more than CONVERGED: the baked neighbour's bounce runs once more (pending ${Nb.pending})`, Nb.pending === 1, '');
      // 暖重烘，光没变：反弹一遍 change 0，留着 m，不精修，不触发邻居；m 写回烘焙池一次（反弹段的 copyBake 把 k = 0 拷进了池，不写回邻居读到的是 k = 0）
      const m0 = A.m, before = uploads.length; A.pending = 32; Nb.pending = 0;
      run(false, [{ b: A, sh: sh(1) }]);
      check(`warm rebake, same light: m kept (${A.m === m0}), no refine (${A.refine}), target = m, neighbour untouched (pending ${Nb.pending}), m written back to the bake pool once`,
        A.m === m0 && A.refine === 0 && Math.abs(A.target[0] - want) < 1e-6 && Nb.pending === 0 && uploads.length === before + 1 && uploads.at(-1)[0] === 'bake' && uploads.at(-1)[1] === 1, JSON.stringify(uploads.slice(before)));
      // 暖重烘，光变亮一半：反弹期间显示 m + (y0 − mRef)；收敛后与 mRef 差过 CONVERGED，重新精修。灯光签名变了时 _frame 清 sigPasses / refinedSig，这里照做
      A.pending = 32; A.sigPasses = 0; A.refinedSig = false;
      run(false, [{ b: A, sh: sh(1.5) }]);
      check(`warm rebake, brighter light: shown m + (y0 - mRef) = ${A.target[0].toFixed(4)} (${(want + 0.5).toFixed(4)}) while bouncing`, Math.abs(A.target[0] - (want + 0.5)) < 1e-6 && A.refine === 0, '');
      run(false, [{ b: A, sh: sh(1.5) }]);
      check(`warm rebake converged on new light: refine again from the new ref0 (k = ${A.refine}), old m still shown meanwhile`, A.refine === 1 && A.acc[0] === 1.5 && A.m === m0, '');
      const { brickCpuBytes } = await import('../../render/giBricks.js');
      const per = SHN * 4, have = [A.target, A.shown, A.ref0, A.m, A.mRef, A.acc].filter(Boolean).length;
      check(`cpuMB counts the brick's SH arrays incl. ref0 / m / mRef (${brickCpuBytes([A])} B = ${have} x ${per})`, have >= 5 && brickCpuBytes([A]) === have * per, '');
      // 暖重烘，光暗了很多：m + (y0 − mRef) 的 L0 成负的探针整只退回 y0，别的探针照常
      const { warmShown } = await import('../../render/giBricks.js');
      const mm = sh(1.5), ref = sh(1), y = sh(0.2); for (let i = 0; i < 27; i++) { ref[i] = 2; mm[i] = 1; }   // 第 0 只探针 m − mRef = −1，y0 = 0.2 补不回来
      const w = warmShown(mm, y, ref);
      check(`warm rebake, much darker light: a probe whose L0 would go negative falls back to y0 (${w[0].toFixed(3)} = ${y[0].toFixed(3)}), the others keep m + (y0 - mRef) (${w[27].toFixed(3)})`,
        Math.abs(w[0] - y[0]) < 1e-6 && Math.abs(w[5] - y[5]) < 1e-6 && Math.abs(w[27] - (mm[27] + y[27] - ref[27])) < 1e-6 && w.every((v, i) => i % 27 >= 3 || v >= 0), '');
    },
  },
  {
    // render/giPool.js syncFaces (Node arithmetic): a brick just baked writes its shared-face probes into a resident neighbour. Same level: the neighbour's face probes become the
    // source's probes at the same points, nothing else changes. Coarse source (level 1) into a fine neighbour: the fine face probes on coarse probe points take them, the ones between take
    // the trilinear value (C0 across the seam). Fine source into a coarse neighbour: nothing (the coarse side wins, the caller writes the other way).
    name: 'gi pool: syncFaces copies shared-face probes between neighbours, interpolates coarse into fine, leaves coarse alone',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { syncFaces } = await import('../../render/giPool.js');
      const N = 5, SH = 27, idx = (ix, iy, iz) => ((iz * N + iy) * N + ix) * SH;
      // a brick whose SH coefficient k at probe p is a linear function of the world position: trilinear reproduces it exactly
      const field = (b, f) => { const a = new Float32Array(N * N * N * SH); for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) for (let k = 0; k < SH; k++) a[idx(ix, iy, iz) + k] = f(b.origin[0] + ix * b.s, b.origin[1] + iy * b.s, b.origin[2] + iz * b.s, k); return a; };
      const lin = (x, y, z, k) => 1 + 0.5 * x + 0.25 * y - 0.125 * z + k;
      const src = { origin: [0.5, 0.5, 0.5], s: 1 }, east = { origin: [4.5, 0.5, 0.5], s: 1 };
      const srcSh = field(src, lin), dst = new Float32Array(N * N * N * SH), shown = new Float32Array(N * N * N * SH);
      const n = syncFaces(src, srcSh, east, [dst, shown]);
      let face = 0, rest = 0;
      for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) for (let k = 0; k < SH; k++) {
        const v = dst[idx(ix, iy, iz) + k];
        if (ix === 0) face = Math.max(face, Math.abs(v - srcSh[idx(4, iy, iz) + k]), Math.abs(shown[idx(ix, iy, iz) + k] - v)); else rest = Math.max(rest, Math.abs(v));
      }
      check(`same level: 25 face probes written (${n}), equal to the source's (max diff ${face}), the rest untouched (${rest})`, n === 25 && face < 1e-6 && rest === 0);
      const coarse = { origin: [0.5, 0.5, 0.5], s: 2 }, fine = { origin: [8.5, 0.5, 0.5], s: 1 };
      const fineSh = new Float32Array(N * N * N * SH), m = syncFaces(coarse, field(coarse, lin), fine, [fineSh]);
      let err = 0, touched = 0;
      for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let k = 0; k < SH; k++) {
        const y = 0.5 + iy, z = 0.5 + iz, want = y <= 8.5 && z <= 8.5 ? lin(8.5, y, z, k) : 0;
        err = Math.max(err, Math.abs(fineSh[idx(0, iy, iz) + k] - want)); if (fineSh[idx(0, iy, iz) + k]) touched++;
      }
      check(`coarse into fine: the fine face probes inside the coarse face (${m}) take the coarse trilinear value (max diff ${err.toExponential(2)})`, m === 25 && err < 1e-5 && touched === 25 * SH);
      const back = syncFaces(fine, fineSh, coarse, [new Float32Array(N * N * N * SH)]);
      check(`fine into coarse: nothing written (${back})`, back === 0);
    },
  },
  {
    // render/giCover.js (Node arithmetic on synthetic height maps): the per-probe indoor / outdoor layer. A box house (inside x, z -4..4, floor slab -0.2..0, roof slab 3..3.2):
    // probes inside are covered, outside, above the roof and under the floor are open, an inactive probe keeps its flag; a probe 0.05 m outside the outer wall face is open
    // (its footprint is mostly outside: the case that leaked when it was read by the inside); a table top (span < 2 m) and a 30 m high viaduct are not roofs. A single-storey
    // 3 m room has covered probes in every alignment of the probe grid, on both tier spacings.
    name: 'gi cover: probe layers inside / outside / inactive, the wall-hugging outside probe is open, a 3 m room is covered on any grid alignment, shading points under a thin roof are covered',
    notRealWebGPU: 'Node arithmetic on synthetic height maps',
    url: '/tests/threads/',
    async run({ check }) {
      const { coveredAt, COVER } = await import('../../render/giCover.js'), { probeCover, classifyBrick } = await import('../../render/giClassify.js');
      const house = (hx, hz, roof = 3.2, floor = -0.2) => ({ top: (x, z) => Math.abs(x) <= hx && Math.abs(z) <= hz ? roof : NaN, bottom: (x, z) => Math.abs(x) <= hx && Math.abs(z) <= hz ? floor : NaN });
      const h = house(4.2, 4.2), s = 1.5;
      const at = (x, y, z) => probeCover(h, x, y, z, s, s);
      check('inside the house: covered', at(0, 1.5, 0) === COVER.covered && at(3.5, 0.3, -3.5) === COVER.covered);
      check('outside, above the roof, under the floor: open', at(7, 1.5, 0) === COVER.open && at(0, 3.6, 0) === COVER.open && at(0, -0.6, 0) === COVER.open);
      check('0.05 m outside the outer wall face (x 4.25): open; 0.3 m inside it: covered', at(4.25, 1.5, 0) === COVER.open && at(3.9, 1.5, 0) === COVER.covered);
      // no span limits (design 11.2(c)): a point under a table is under a roof (it falls back to L0 x sky share: darker, the safe way), and so is one under a 30 m viaduct;
      // only more than H_GUARD (40 m) above the point is open (a sky dome / far mesh marked static), counted
      check('a point under a table top (0.75 over a floor at 0) is covered; a point under a 30 m viaduct is covered; 50 m above is open', coveredAt(0.75, 0, 0.5, 0) && coveredAt(30, 0, 5, 0) && !coveredAt(50, 0, 5, 0));
      const guardTally = { eaveFlips: 0, overGuard: 0 };
      check('a probe under a 60 m slab is open and counted in overGuard', probeCover({ top: () => 60, bottom: () => -1 }, 0, 5, 0, s, s, null, guardTally) === COVER.open && guardTally.overGuard === 1);
      // thin roofs (ceiling at 3.0): a 0.02 m slab (top 3.02) and a single sheet (top 3.0). A shading point under the ceiling sits a few centimetres below it (pushed off
      // the ceiling along the normal; far ceiling seen at a grazing angle) and the top of a wall a few centimetres below too: both are under the roof (no margin for
      // shading points, giCover.js EPS). A probe 5 cm under a single sheet is still open (the margin stays for probes: one embedded in or hugging a roof slab).
      for (const [name, top] of [['0.02 m slab', 3.02], ['single sheet', 3.0]]) {
        const pts = { 'far ceiling (2.905)': 2.905, 'ceiling, pushed one texel (2.75)': 2.75, 'wall top (2.99)': 2.99, 'wall top (2.9)': 2.9 };
        for (const [k, y] of Object.entries(pts)) check(`${name}: shading point at ${k} is covered`, coveredAt(top, -0.2, y, 0));
      }
      check('a probe 5 cm under a single-sheet roof is open', probeCover(house(4.2, 4.2, 3.0), 0, 2.95, 0, s, s) === COVER.open);
      // the covered fallback's sky share (heightField.js skyShareAt, precomputed per cover texel): open ground sees all the sky, the middle of a house almost none,
      // a point by a wall about half (the wall hides one side)
      const { skyShareAt } = await import('../../render/heightField.js'), big = house(10, 10);
      const open = skyShareAt(big.top, 30, 1.5, 0), mid = skyShareAt(big.top, 0, 1.5, 0), wall = skyShareAt((x, z) => x > 0 ? 6 : NaN, -0.3, 1.5, 0);
      check(`sky share: open ground ${open.toFixed(3)} = 1, under a roof ${mid.toFixed(3)} < 0.1, beside a tall wall ${wall.toFixed(3)} in 0.4..0.7`, open === 1 && mid < 0.1 && wall > 0.4 && wall < 0.7);
      const off = new Float32Array(125 * 4); off[3] = COVER.inactive;
      const n = classifyBrick(off, [-2.25, 0.75, -2.25], s, s, h);
      check(`classifyBrick: the inactive probe keeps its flag (${off[3]}), ${n.covered} covered + ${n.open} open = 124`, off[3] === COVER.inactive && n.covered + n.open === 124 && n.covered > 0 && n.open > 0, JSON.stringify(n));
      let worst = Infinity;
      for (const sp of [1, 1.5]) for (let ox = 0; ox < 1; ox += 1 / 7) for (let oy = 0; oy < 1; oy += 1 / 7) {
        const room = house(2.2, 2.2, 3.2, -0.2), o = new Float32Array(125 * 4);
        const r = classifyBrick(o, [-3 + ox * sp, -1 + oy * sp, -3 + ox * sp], sp, sp, room);
        let inRoom = 0;
        for (let iy = 0; iy < 5; iy++) for (let iz = 0; iz < 5; iz++) for (let ix = 0; ix < 5; ix++) {
          const x = -3 + ox * sp + ix * sp, z = -3 + ox * sp + iz * sp, w = o[(ix + iz * 5 + iy * 25) * 4 + 3];
          if (w === COVER.covered && Math.abs(x) < 2 && Math.abs(z) < 2) inRoom++;
          if (w === COVER.covered && (Math.abs(x) > 2.2 + sp / 2 || Math.abs(z) > 2.2 + sp / 2)) inRoom = -1e9;
        }
        worst = Math.min(worst, inRoom);
        if (r.covered < 1) worst = -1;
      }
      check(`a single-storey 3 m room: covered probes inside on every grid alignment and spacing, none beyond half a spacing outside (fewest ${worst})`, worst >= 1);
    },
  },
  {
    // giClassify.js eaveOpen / probeCover / classifyBrick with a synthetic per-probe free distance (analytic walls, the 10 FREE_DIRS rays against boxes, the same number the visibility
    // pass writes): "eave room" = a 6 x 6 x 3 m room (inside), 0.2 m walls, a 0.5 m eave all round, a window (1.2 or 2 m wide, y 0.9..2.1) in the +x wall and a 0.9 m door in the -z
    // wall. Both tiers (s0 1.5 and 1) x 4 grid alignments x both windows: every probe inside the room is covered (the first row behind the window at window height is listed),
    // the row of probes under the eave beside a solid outer wall is in the eave layer (COVER.eave; the heightmap alone says covered); probes in front of the window / door under the eave keep the
    // heightmap's layer (their back is the opening: a limit, counted). The same room on a 0.05 m, a 3 m thick and a 60 m thick ground: the same covered probe set above the ground.
    // A 15 m hall: the same layers on both tiers. Before the span limits went, the thick grounds had no covered probe and the 15 m hall was open on the high tier.
    name: 'gi cover reach: under-the-eave probes are in the eave layer, every probe inside the room stays covered (both tiers, 4 alignments, 2 windows), thick grounds and a 15 m hall give the same layers',
    notRealWebGPU: 'Node arithmetic on synthetic height maps and analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const { COVER, decodeW, encodeW } = await import('../../render/giCover.js'), { classifyBrick, probeCover, FREE_DIRS, FREE_N, eaveOpen } = await import('../../render/giClassify.js');
      const { probeMaxDist } = await import('../../render/probeGridRead.tsl.js');
      // boxes [x0, x1, y0, y1, z0, z1]
      const wallsOf = (win) => {
        const t = 3.2, hw = win / 2, B = [];
        B.push([-3.7, 3.7, 3, 3.2, -3.7, 3.7]);   // roof slab, 0.5 m past the walls (the eave)
        B.push([-t, t, -0.2, 0, -t, t]);   // floor slab
        B.push([-t, -3, 0, 3, -t, t]);   // west wall
        B.push([3, t, 0, 3, -t, -hw], [3, t, 0, 3, hw, t], [3, t, 0, 0.9, -hw, hw], [3, t, 2.1, 3, -hw, hw]);   // east wall with the window
        B.push([-t, t, 0, 3, 3, t]);   // south wall (+z)
        B.push([-t, -0.45, 0, 3, -t, -3], [0.45, t, 0, 3, -t, -3], [-0.45, 0.45, 2.1, 3, -t, -3]);   // north wall (-z) with the door
        return B;
      };
      const hit = (B, o, d) => {
        let best = Infinity;
        for (const b of B) {
          let t0 = 0, t1 = Infinity;
          for (let a = 0; a < 3; a++) {
            const lo = b[a * 2], hi = b[a * 2 + 1];
            if (Math.abs(d[a]) < 1e-12) { if (o[a] < lo || o[a] > hi) { t1 = -1; break; } continue; }
            let u = (lo - o[a]) / d[a], v = (hi - o[a]) / d[a]; if (u > v) [u, v] = [v, u];
            t0 = Math.max(t0, u); t1 = Math.min(t1, v);
          }
          if (t1 >= t0 && t1 > 0 && t0 > 1e-9) best = Math.min(best, t0);
        }
        return best;
      };
      const freeOf = (B, x, y, z, md) => { const d = new Float32Array(FREE_N); for (let k = 0; k < FREE_N; k++) d[k] = Math.min(hit(B, [x, y, z], FREE_DIRS[k]), md); return d; };
      // the height maps of the room: roof over |x|, |z| <= 3.7, floor slab bottom -0.2 over <= 3.2, ground at 0 elsewhere under the eave; `floor` = the bottom of the ground under the house
      const mapsOf = (floor) => {
        const inRoof = (x, z) => Math.abs(x) <= 3.7 && Math.abs(z) <= 3.7, inFloor = (x, z) => Math.abs(x) <= 3.2 && Math.abs(z) <= 3.2;
        return { top: (x, z) => inRoof(x, z) ? 3.2 : 0, bottom: (x, z) => inFloor(x, z) ? floor : 0 };
      };
      const inside = (x, y, z) => Math.abs(x) < 3 && Math.abs(z) < 3 && y > 0 && y < 3;
      const underEave = (x, y, z) => y > 0 && y < 3 && Math.max(Math.abs(x), Math.abs(z)) > 3.2 && Math.max(Math.abs(x), Math.abs(z)) < 3.7 && Math.abs(x) < 3.7 && Math.abs(z) < 3.7;
      let insideBad = 0, insideN = 0, eaveSolidOpen = 0, eaveSolidN = 0, eaveHoleN = 0, eaveHoleOpen = 0, eaveCornerN = 0, eaveCornerOpen = 0, windowRow = [], baseEave = 0, flips = 0;
      for (const [s0] of [[1.5], [1]]) for (const win of [1.2, 2]) for (const [ax, ay, az] of [[0, 0, 0], [0.25, 0.4, 0.5], [0.5, 0.5, 0.25], [0.75, 0.1, 0.75]]) {
        const B = wallsOf(win), maps = mapsOf(-0.2), md = probeMaxDist(Math.hypot(s0, s0, s0));
        let row = { covered: 0, n: 0 };
        for (let iy = 0; iy < 8; iy++) for (let iz = -8; iz <= 8; iz++) for (let ix = -8; ix <= 8; ix++) {
          const x = (ix + ax) * s0, y = (iy + ay) * s0 + 0.05, z = (iz + az) * s0;
          if (y > 3.5) continue;
          const tally = { eaveFlips: 0, overGuard: 0 }, free = { d: freeOf(B, x, y, z, md), maxDist: md };
          const w = probeCover(maps, x, y, z, s0, s0, free, tally), base = probeCover(maps, x, y, z, s0, s0);
          if (inside(x, y, z)) {
            insideN++; if (w !== COVER.covered) insideBad++;
            if (x > 3 - 1.5 * s0 && Math.abs(z) < win / 2 + 0.3 && y > 0.9 && y < 2.1) { row.n++; if (w === COVER.covered) row.covered++; }
          } else if (underEave(x, y, z) && base === COVER.covered) {
            // behind the probe (towards the wall): an opening if the wall piece at the probe's lateral position is the window or the door
            const nearX = Math.abs(x) >= Math.abs(z), lat = nearX ? z : x, side = nearX ? Math.sign(x) : Math.sign(z), corner = Math.abs(x) > 3.2 && Math.abs(z) > 3.2;
            const opening = (nearX && side > 0 && Math.abs(lat) < win / 2 + 0.3 && y > 0.6 && y < 2.4) || (!nearX && side < 0 && Math.abs(lat) < 0.75 && y < 2.4);
            baseEave++;
            // the square beyond a corner of the walls: only one wall is behind a probe there (diagonally), never three adjacent directions: a limit, counted apart
            if (corner) { eaveCornerN++; if (w === COVER.eave) eaveCornerOpen++; } else if (opening) { eaveHoleN++; if (w === COVER.eave) eaveHoleOpen++; } else { eaveSolidN++; if (w === COVER.eave) eaveSolidOpen++; }
          }
          flips += tally.eaveFlips;
        }
        windowRow.push(`${s0}/${win}/${ax}: ${row.covered}/${row.n}`);
      }
      console.log(`  eave room: inside ${insideN - insideBad}/${insideN} covered; under the eave (covered by the heightmap alone: ${baseEave}): beside a solid wall ${eaveSolidOpen}/${eaveSolidN} eave, in front of the window / door ${eaveHoleOpen}/${eaveHoleN} open, in the corner squares ${eaveCornerOpen}/${eaveCornerN} open; first row behind the window ${windowRow.join(' | ')}`);
      check(`every probe inside the room is covered on both tiers, 4 alignments, both windows (${insideN - insideBad} of ${insideN})`, insideN > 500 && insideBad === 0);
      check(`under the eave beside a solid outer wall every probe is in the eave layer (${eaveSolidOpen} of ${eaveSolidN}; the heightmap alone calls them covered)`, eaveSolidN > 20 && eaveSolidOpen === eaveSolidN);
      check(`the eave flips are counted (${flips} in eaveFlips)`, flips >= eaveSolidOpen);
      // the same room on a thin, a 3 m and a 60 m thick ground: the covered probe set above the ground is the same
      const sets = [-0.05, -3, -60].map(floor => {
        const B = wallsOf(2), maps = mapsOf(floor), s0 = 1.5, md = probeMaxDist(Math.hypot(s0, s0, s0)), set = [];
        for (let iy = 0; iy < 3; iy++) for (let iz = -6; iz <= 6; iz++) for (let ix = -6; ix <= 6; ix++) {
          const x = (ix + 0.3) * s0, y = (iy + 0.4) * s0, z = (iz + 0.6) * s0;
          set.push(probeCover(maps, x, y, z, s0, s0, { d: freeOf(B, x, y, z, md), maxDist: md }) === COVER.covered ? 1 : 0);
        }
        return set;
      });
      const n0 = sets[0].reduce((a, b) => a + b, 0);
      check(`thin (0.05 m), 3 m and 60 m ground: the same covered probes above the ground (${sets.map(a => a.reduce((x, y) => x + y, 0))} of ${sets[0].length})`, n0 > 10 && sets.every(a => a.join('') === sets[0].join('')));
      // a 15 m hall (inside 12 x 12, roof at 15): shading points on a 0.5 m grid and probes, both tiers, one answer
      const { coveredAt } = await import('../../render/giCover.js');
      const hall = { top: (x, z) => Math.abs(x) <= 6.2 && Math.abs(z) <= 6.2 ? 15.2 : 0, bottom: (x, z) => Math.abs(x) <= 6.2 && Math.abs(z) <= 6.2 ? -0.2 : 0 };
      let agree = 0, cnt = 0, probesCovered = [];
      for (let x = -5.5; x <= 5.5; x += 0.5) for (let z = -5.5; z <= 5.5; z += 0.5) for (let y = 0.25; y < 15; y += 0.5) { cnt++; if (coveredAt(hall.top(x, z), hall.bottom(x, z), y, 0)) agree++; }
      for (const s0 of [1.5, 1]) { let c = 0, n = 0; for (let y = 0.5 * s0; y < 14; y += s0) for (let x = -4.5 * s0; x < 4 * s0; x += s0) for (let z = -4.5 * s0; z < 4 * s0; z += s0) { if (Math.abs(x) > 5 || Math.abs(z) > 5) continue; n++; if (probeCover(hall, x, y, z, s0, s0) === COVER.covered) c++; } probesCovered.push(`${c}/${n}`); }
      check(`the 15 m hall: ${agree} of ${cnt} shading points covered, probes covered ${probesCovered.join(' and ')} (low and high tier: all)`, agree === cnt && probesCovered.every(v => v.split('/')[0] === v.split('/')[1]));
      // the w codec: one pair, three states, and the two reader forms agree
      check('encodeW / decodeW round trip: inactive wins over covered, covered, eave and lent eave (not covered), sky (not snapped), open', decodeW(encodeW({ inactive: true, covered: true })).inactive && decodeW(encodeW({ covered: true })).covered && !decodeW(encodeW({})).covered && !decodeW(encodeW({})).inactive
        && decodeW(encodeW({ eave: true })).eave && !decodeW(encodeW({ eave: true })).covered && !decodeW(encodeW({ covered: true })).eave && !decodeW(encodeW({})).eave
        && decodeW(encodeW({ eave: true, lent: true })).eave && decodeW(encodeW({ eave: true, lent: true })).lent && !decodeW(encodeW({ eave: true })).lent && !decodeW(encodeW({ eave: true, lent: true })).covered
        && decodeW(encodeW({ sky: true })).sky && !decodeW(encodeW({ sky: true })).snapped && !decodeW(encodeW({ sky: true })).inactive && !decodeW(encodeW({ snapped: true })).sky && !decodeW(encodeW({})).sky);
      // eaveOpen: a roof only over |x| < 4, free rays that all end in the open: no wall behind = a probe in a room that looks out through a big opening, stays covered;
      // the same with a wall 0.1 m behind the three outward directions (back rays 3, 4, 5) = a probe under the eave, open
      const md = 1000, open = new Float32Array(FREE_N).fill(md), wall = new Float32Array(FREE_N).fill(md), roof = { top: x => Math.abs(x) < 4 ? 3.2 : 0, bottom: () => 0 };
      wall[3] = wall[4] = wall[5] = 0.1;
      // a probe embedded in a thin floor slab whose end face lies on the edge of the roofed footprint: its rays hit the slab's own end, whose hit point sits on the footprint
      // border (read as outside). The end point is taken one texel before the hit, inside the footprint, so it stays covered (the 35 slab probes of the box room flipped before)
      const slab = new Float32Array(FREE_N).fill(1.04), edge = { top: x => Math.abs(x + 3.46) < 0.74 + 1e-6 || x > -3.46 ? 3.2 : NaN, bottom: x => Math.abs(x + 3.46) < 0.74 + 1e-6 || x > -3.46 ? -0.2 : NaN };
      slab[3] = slab[4] = slab[5] = 0.74;
      check('eaveOpen: a probe embedded in a thin slab, rays ending on the slab edge, stays covered', !eaveOpen(edge, slab, 2.6, 0.25, -3.46, -0.14, 0));
      check('eaveOpen: three open directions need the wall behind them', !eaveOpen(roof, open, md, 0.25, 0, 1, 0) && eaveOpen(roof, wall, md, 0.25, 0, 1, 0));
    },
  },
  {
    // render/giCover.js CoverRing (Node, a fake height field with readbacks resolved by hand, the real GIPool upload on a recording renderer): the cover map is a ring addressed
    // window-relative, so a cell crossing draws and reads only the strip that came in (16 x Sc texels), recomputes and re-uploads the sky share only out to SKY_REACH
    // around it (low tier 43 x 768 texels, about 0.5 MB), and re-layers only the resident bricks whose footprint touches that. Before the ring every crossing redrew Sc x Sc,
    // re-uploaded 9.4 MB and re-layered every brick. The walk has diagonal steps, ring seams, a jump over half the window, a step while the last strip is still reading
    // (the window must not advance past it, and the next strip waits: one in flight), a failed readback (redrawn in place) and the way back; at the end the ring equals a full draw there.
    name: 'gi cover ring: a cell crossing draws one strip, uploads the strip plus the sky reach, re-layers only touched bricks; the window advances only when its strips landed; equal to a full draw after a 20-step walk',
    notRealWebGPU: 'Node arithmetic on a synthetic height field',
    url: '/tests/threads/',
    async run({ check }) {
      const { CoverRing, brickTouches, TEXELS_PER_SPACING } = await import('../../render/giCover.js');
      const { GIPool } = await import('../../render/giPool.js');
      // a town of 6 m blocks: some are houses (roof slab 3.2, floor -0.2), the rest ground at 0
      const house = (x, z) => { const i = Math.floor(x / 6), j = Math.floor(z / 6); return ((i * 73856093) ^ (j * 19349663)) % 5 === 0 && ((x % 6) + 6) % 6 > 1 && ((z % 6) + 6) % 6 > 1; };
      // plus one house the test builds later (a geometry change, then invalidate(box))
      let built = null;
      const inBuilt = (x, z) => built && x > built.min.x && x < built.max.x && z > built.min.z && z < built.max.z;
      const world = { top: (x, z) => house(x, z) || inBuilt(x, z) ? 3.2 : 0, bottom: (x, z) => house(x, z) || inBuilt(x, z) ? -0.2 : 0 };
      const tick = () => new Promise(r => setTimeout(r, 0));
      const recorder = { backend: { isWebGPUBackend: true }, copyTextureToTexture() {} };
      for (const [tier, s0, cells, cap] of [['low', 1.5, 48, 256], ['high', 1, 64, 512]]) {
        const S = cells * 16, t = s0 / TEXELS_PER_SPACING, B = 4 * s0, pending = [];
        let fails = 0; built = null;
        // what io.draw hands back: rows aligned to the rectangle, the world's heights at the texel centres
        const lat0 = s0 / 2 - t / 2, grid = r => {
          const w = r.x1 - r.x0, h = r.z1 - r.z0, top = new Float32Array(w * h), bottom = new Float32Array(w * h);
          for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const x = lat0 + (r.x0 + i + 0.5) * t, z = lat0 + (r.z0 + j + 0.5) * t; top[j * w + i] = world.top(x, z); bottom[j * w + i] = world.bottom(x, z); }
          return { top, bottom };
        };
        const draw = function* (r) { return new Promise((res, rej) => pending.push({ res: () => res(grid(r)), rej, fail: fails > 0 && fails-- > 0 })); };
        const flush = (n = pending.length) => { for (const p of pending.splice(0, n)) p.fail ? p.rej(new Error('lost')) : p.res(); return new Promise(r => setTimeout(r, 0)); };
        /** bricks resident around the window's +x edge: a 6 x 6 set; the relayer counts the ones it touches */
        let touched = -1, bricks = [];
        const pool = new GIPool(recorder, { capacity: cap, spacing: s0, window: [cells, 12, cells], cover: { size: S, draw, relayer: rects => { touched = bricks.filter(o => brickTouches(o, s0, 5, rects)).length; } } });
        const ring = pool.cover, cell = c => c * 16;
        // frames until everything queued has landed: each draws the next rectangle (one in flight), its readback comes back, the next frame lands it
        const drain = async () => { for (let n = 0; n < 40 && ring.queue.length; n++) { ring.advance(); await flush(); } };
        let at = [0, 0];
        const step = async (dx, dz, { land = true } = {}) => {
          at = [at[0] + dx, at[1] + dz];
          // the set sits on the window's current +x edge, inside it
          const ex = ring.lat0 + cell(at[0] + cells) * t;
          bricks = []; for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) bricks.push([ex - (i + 1) * B, 0, ring.lat0 + cell(at[1] + cells / 2) * t + (j - 3) * B]);
          const d0 = ring.stats.drawn, u0 = ring.stats.uploaded; touched = -1;
          ring.moveTo(cell(at[0]), cell(at[1]));
          if (land) await drain();
          return { drawn: ring.stats.drawn - d0, uploaded: ring.stats.uploaded - u0, bytes: ring.stats.lastUpload, touched };
        };
        await step(0, 0);
        const fullMs = ring.stats.lastMs;   // the whole map landing at once: what every crossing cost before the ring
        const reach = Math.ceil(10 / t), straight = [], stageBytes = (16 + reach) * S * 16;
        // the ring against a fresh ring drawn whole at the ring's window: heights everywhere, the sky share inside the border band equal, in the band
        // ring <= whole (giCover.js CoverRing: true <= ring <= whole there, the side being left is not recomputed)
        const compare = async () => {
          const fresh = new CoverRing({ size: S, texel: t, lat0: ring.lat0 }, { draw: function* (r) { return Promise.resolve(grid(r)); } });
          fresh.moveTo(ring.at.x, ring.at.z); fresh.advance(); await tick(); fresh.advance();
          let diff = 0, skyDiff = 0, over = 0, band = 0, roofed = 0;
          const eq = (a, b) => (Number.isNaN(a) && Number.isNaN(b)) || a === b;
          for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
            const k = ring.index(ring.at.x + i, ring.at.z + j), border = Math.min(i, j, S - 1 - i, S - 1 - j) < reach;
            if (!eq(ring.top[k], fresh.top[k]) || !eq(ring.bottom[k], fresh.bottom[k])) diff++;
            if (!border && !eq(ring.sky[k], fresh.sky[k])) skyDiff++;
            if (border && ring.sky[k] > fresh.sky[k] + 1e-6) over++;
            if (border && ring.sky[k] < fresh.sky[k] - 1e-6) band++;
            if (ring.top[k] === Math.fround(3.2)) roofed++;
          }
          return { diff, skyDiff, over, band, roofed, ok: diff === 0 && skyDiff === 0 && over === 0 };
        };
        for (let k = 0; k < 3; k++) straight.push(await step(1, 0));
        // +x: the set's columns whose footprint (+ 1.5 s) reaches the strip's left edge less the sky reach
        const expectTouched = bricks.filter(o => o[0] + 4 * s0 + 1.5 * s0 > ring.lat0 + (cell(at[0] + cells) - reach - 16) * t).length;
        straight.push(await step(-1, 0), await step(0, 1), await step(0, -1));
        check(`${tier}: each straight crossing draws 16 x ${S} texels (before the ring ${S * S}): ${straight.map(r => r.drawn).join(' ')}`, straight.every(r => r.drawn === 16 * S));
        check(`${tier}: and re-uploads the strip plus ${reach} texels of sky reach (${16 + reach} x ${S} = ${(16 + reach) * S}): ${straight.map(r => r.uploaded).join(' ')}`, straight.every(r => r.uploaded === (16 + reach) * S));
        const kb = Math.max(...straight.map(r => r.bytes)) / 1024;
        check(`${tier}: upload per crossing ${kb.toFixed(0)} KB (target ${tier === 'low' ? '~512' : '<= 1024'} KB; the whole map was ${(S * S * 16 / 1024).toFixed(0)} KB)`, kb <= (tier === 'low' ? 520 : 1024));
        const st = straight.find(r => r.touched >= 0);
        check(`${tier}: a crossing re-layers only the bricks whose footprint touches the strip + reach (${straight.map(r => r.touched).join(' ')} of 36 by the +x edge; ${expectTouched} expected for +x)`,
          straight.every(r => r.touched >= 0 && r.touched < 36) && straight.slice(0, 3).every(r => r.touched === expectTouched) && expectTouched > 0 && !!st);
        const diag = await step(1, 1);
        check(`${tier}: a diagonal crossing draws the L of two strips (${diag.drawn} = ${16 * S + 16 * (S - 16)}) and reports both uploads (${diag.bytes} = 2 x ${stageBytes} bytes)`,
          diag.drawn === 16 * S + 16 * (S - 16) && diag.bytes === 2 * stageBytes);
        // a step while the strip is still reading: the window stays on the last landed one; the next strip is not drawn while one is in flight
        const before = ring.at;
        await step(1, 0, { land: false }); ring.advance();
        check(`${tier}: the window does not advance before its strip is read back`, ring.at === before);
        await step(1, 0, { land: false }); ring.advance();
        check(`${tier}: one strip in flight: the next is not drawn while the first reads back (${pending.length} readback)`, pending.length === 1 && ring.at === before);
        await drain();
        check(`${tier}: once both are back the window lands on the newest (${ring.at.x} = ${cell(at[0])})`, ring.at.x === cell(at[0]) && ring.at.z === cell(at[1]));
        // walking back while the strip is still reading: both strips land in order, the window ends where it started
        const back = ring.at.x;
        await step(1, 0, { land: false }); await step(-1, 0, { land: false }); await drain();
        const wb = await compare();
        check(`${tier}: a step out and back before the readback lands on the start (${ring.at.x} = ${back}) and equals a whole draw (${JSON.stringify(wb)})`, ring.at.x === back && wb.ok);
        // a failed readback is drawn again in place, not dropped
        fails = 1; await step(1, 0, { land: false }); ring.advance(); await flush(); ring.advance();
        const redrawn = pending.length === 1 && ring.at.x === cell(at[0] - 1);
        await drain();
        check(`${tier}: a failed readback is redrawn in place, the window waits for it`, redrawn && ring.at.x === cell(at[0]));
        // three failures in a row: the strip leaves the queue for the lost list (no "nothing here" hole landed), later windows go on, and the next landing
        // that succeeds queues it again, so the ring ends equal to a whole draw
        fails = 3; await step(1, 0, { land: false });
        for (let k = 0; k < 3; k++) { ring.advance(); await flush(); }
        const gaveUp = ring.lost.length === 1 && ring.queue.length === 0;
        await step(1, 0);
        const wl = await compare();
        check(`${tier}: three failed readbacks put the strip on the lost list (${gaveUp}), the next landing redraws it (lost ${ring.lost.length}) and the ring equals a whole draw (${JSON.stringify(wl)})`, gaveUp && ring.lost.length === 0 && wl.ok);
        // a geometry change: build a house inside the window, invalidate its box: only the box's texels are drawn, and the ring equals a whole draw again
        const cx = ring.lat0 + (ring.at.x + S / 2) * t, cz = ring.lat0 + (ring.at.z + S / 2) * t;
        built = { min: { x: cx, z: cz }, max: { x: cx + 7.3, z: cz + 5.1 } };
        const d0 = ring.stats.drawn, boxTexels = (ring.texelOf(built.max.x) + 1 - ring.texelOf(built.min.x)) * (ring.texelOf(built.max.z) + 1 - ring.texelOf(built.min.z));
        ring.invalidate(built); await drain();
        const wi = await compare();
        check(`${tier}: invalidate(box) after building a house draws only the box (${ring.stats.drawn - d0} = ${boxTexels} texels) and the ring equals a whole draw (${JSON.stringify(wi)})`,
          ring.stats.drawn - d0 === boxTexels && wi.ok && wi.roofed > 0);
        await step(cells - 2, 0);   // over half the window: one full draw
        await step(0, -3); await step(-2, 2); await step(-1, -1); await step(-1, 0); await step(0, 1); await step(-1, 0); await step(-1, -1);
        // the end: the walked ring against a whole draw at the same window
        const end = await compare();
        check(`${tier}: after the walk (${ring.stats.lands} landings, seams crossed: origin mod ${S} = ${ring.ox}, ${ring.oz}) heights ${end.diff} texels differ, sky share ${end.skyDiff} inside the border band; in the band ${end.over} brighter than a whole draw (${end.band} darker: they saw roofs the whole draw cannot); ${end.roofed} under roofs`,
          end.ok && end.roofed > 0);
        // the per-landing CPU cost at tier size (sky share for the covered texels of the strip + reach, the stage writes)
        const t0 = performance.now(); await step(1, 0); const ms = performance.now() - t0;
        console.log(`  ${tier}: one crossing lands in ${ring.stats.lastMs.toFixed(2)} ms (step ${ms.toFixed(2)} ms; the whole map ${fullMs.toFixed(1)} ms), upload ${(ring.stats.lastUpload / 1024).toFixed(0)} KB, sky share for ${ring.stats.skyTexels} texels so far, memory ${pool.memoryMB} MB GPU + ${pool.cpuMB} MB CPU`);
      }
    },
  },
  {
    // giCover.js CoverRing _open: the open-air openness the GI keeps of three's sky light where no probe sees an open point (the ground at a wall foot read the
    // whole sky). On a synthetic 64 m window, 0.25 m texels: (a) beside a flat-roofed house the wall foot keeps what its 8 horizons leave (the wall hides about 3 of 8
    // directions: 0.5..0.7), a vertical face there keeps all (giCoverRead.js: only an upward face takes the ground's openness), and ground with no step in reach is 1
    // without paying the taps; (b) on an even 20 degree slope with a thin wall across it, the texels the wall pulls into the taps' reach whose taps miss the wall read
    // 1 against their tangent plane, with their filter box (against the level they would read the slope as a horizon: cos² of 20 degrees uphill and of 14 across, 0.97 in all; below 0.98);
    // (c) flat ground with nothing on it pays no taps at all
    name: 'gi cover openness: the wall foot keeps its horizons, a vertical face keeps all, an even slope is open against its tangent plane, only texels in reach of a step pay the taps, the taps run on the frame budget after the landing',
    notRealWebGPU: 'Node arithmetic on a synthetic height field',
    url: '/tests/threads/',
    async run({ check }) {
      const { CoverRing } = await import('../../render/giCover.js');
      const { BLUR } = await import('../../render/giOpen.js');
      const { coverShareAt } = await import('../../render/giCoverRead.js');
      const { openShareOf, latticeTaps, SKY_TAPS } = await import('../../render/heightField.js');
      const S = 256, t = 0.25, lat0 = 0;
      const land = async (world, account) => {
        const grid = r => { const w = r.x1 - r.x0, h = r.z1 - r.z0, top = new Float32Array(w * h), bottom = new Float32Array(w * h);
          for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const x = lat0 + (r.x0 + i + 0.5) * t, z = lat0 + (r.z0 + j + 0.5) * t; top[j * w + i] = world.top(x, z); bottom[j * w + i] = world.bottom(x, z); }
          return { top, bottom }; };
        const ring = new CoverRing({ size: S, texel: t, lat0 }, { draw: function* (r) { return Promise.resolve(grid(r)); } });
        ring.moveTo(0, 0); ring.advance(account); await new Promise(r => setTimeout(r, 0)); ring.advance(account);
        return ring;
      };
      const share = (ring, p, N) => coverShareAt(ring.maps(), [p[0] + N[0] * t, p[1] + N[1] * t, p[2] + N[2] * t], N, t, [ring.x0, ring.z0]).open;
      // (a) a house x, z 10..18 (roof top 4, floor -0.2) on flat ground at 0
      const inHouse = (x, z) => x > 10 && x < 18 && z > 10 && z < 18;
      const a = await land({ top: (x, z) => inHouse(x, z) ? 4 : 0, bottom: (x, z) => inHouse(x, z) ? -0.2 : 0 });
      const foot = share(a, [18.1, 0, 14], [0, 1, 0]), face = share(a, [18.1, 1, 14], [1, 0, 0]), far = share(a, [45, 0, 45], [0, 1, 0]), paid = a.stats.openTexels;
      check(`wall foot 0.1 m from the house keeps ${foot.toFixed(3)} of the sky (0.5..0.7), the wall face there ${face}, ground 27 m away ${far}`, foot > 0.5 && foot < 0.7 && face === 1 && far === 1, JSON.stringify({ foot, face, far }));
      check(`only texels in reach of the house's steps pay the taps (${paid} of ${S * S}, at most the house grown by the reach: ${Math.round((8 + 20.5) ** 2 / t / t)})`, paid > 0 && paid <= (8 + 20.5) ** 2 / t / t, String(paid));
      // (b) an even 20 degree slope rising along x, a wall 3 m high and 0.25 m thick across it at x 30..30.25
      const g = Math.tan(20 * Math.PI / 180), wall = x => x > 30 && x < 30.25, ground = x => g * x;
      const b = await land({ top: x => ground(x) + (wall(x) ? 3 : 0), bottom: x => ground(x) });
      const tapX = (i, q) => i + Math.floor(0.5 + q.dx / t), hitsWall = i => SKY_TAPS.some(q => wall(lat0 + (tapX(i, q) + 0.5) * t));
      // a texel whose own taps miss the wall but whose filter box (giOpen.js BLUR) holds one that hits it takes part of that real horizon
      const nearHit = i => Array.from({ length: 2 * BLUR + 1 }, (_, o) => i + o - BLUR).some(hitsWall);
      // the same slope on a padded lattice, for openShareOf against the level (slope 0)
      const pad = 41, L = S + 2 * pad, lattice = new Float32Array(L * L), taps = latticeTaps(t, L);
      for (let j = 0; j < L; j++) for (let i = 0; i < L; i++) lattice[j * L + i] = ground(lat0 + (i - pad + 0.5) * t);
      let open = 0, worst = 1, level = 1;
      for (let i = 2; i < S - 2; i++) {
        const x = lat0 + (i + 0.5) * t;
        if (wall(x) || nearHit(i) || Math.abs(x - 30.125) > 10.5) continue;   // a tap on the wall is a real horizon; past the reach the texel pays no taps
        for (let j = 0; j < S; j++) { open++; worst = Math.min(worst, b.open[b.index(i, j)]); }
        level = Math.min(level, openShareOf(ground(x), 0, 0, lattice, pad * L + i + pad, taps));
      }
      check(`even slope: ${open} texels in the wall's reach whose taps miss it read ${worst.toFixed(4)} >= 0.999 against their tangent plane (against the level: ${level.toFixed(3)} < 0.98)`, open > 0 && worst >= 0.999 && level < 0.98, JSON.stringify({ open, worst, level }));
      // (c) nothing standing: no step anywhere, no taps
      const c = await land({ top: () => 0, bottom: () => 0 });
      check(`flat open ground pays no taps (${c.stats.openTexels}) and is open everywhere`, c.stats.openTexels === 0 && c.open.every(v => v === 1), String(c.stats.openTexels));
      // (d) the openness is budgeted work, never the landing's (giOpen.js; a town's whole window is a few hundred ms of taps): on an account of two steps a frame (each
      // step debited 1 whatever it took, so the count does not depend on the machine) the house of (a) lands its heights with the wall foot still open (1) and the loading
      // wait (pendingUpTo) holding, then reaches the value of the unlimited landing frames later
      const acct = { balance: 0, spend() { this.balance -= 1; } }, frame = ring => { acct.balance = Math.min(acct.balance + 2, 2); return ring.advance(acct); };
      const dRing = new CoverRing({ size: S, texel: t, lat0 }, { draw: function* (r) { const w = r.x1 - r.x0, h = r.z1 - r.z0, top = new Float32Array(w * h), bottom = new Float32Array(w * h);
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const x = lat0 + (r.x0 + i + 0.5) * t, z = lat0 + (r.z0 + j + 0.5) * t; top[j * w + i] = inHouse(x, z) ? 4 : 0; bottom[j * w + i] = inHouse(x, z) ? -0.2 : 0; }
        return Promise.resolve({ top, bottom }); } });
      dRing.moveTo(0, 0); frame(dRing); await new Promise(r => setTimeout(r, 0));
      let frames = 0;
      while (!frame(dRing) && frames < 10) frames++;
      const landedFoot = share(dRing, [18.1, 0, 14], [0, 1, 0]), held = dRing.pendingUpTo(dRing.seq), roofed = dRing.top[dRing.index(dRing.texelOf(14), dRing.texelOf(14))] === 4;
      for (frames = 0; dRing.pendingUpTo(dRing.seq) && frames < 5000; frames++) frame(dRing);
      const doneFoot = share(dRing, [18.1, 0, 14], [0, 1, 0]);
      check(`on two steps a frame the landing leaves the wall foot open (${landedFoot}, roof landed ${roofed}, wait held ${held}); ${frames} frames later it keeps ${doneFoot.toFixed(3)}, the unlimited landing's ${foot.toFixed(3)}`,
        landedFoot === 1 && roofed && held && frames > 1 && doneFoot === foot, JSON.stringify({ landedFoot, roofed, held, frames, doneFoot, foot }));
    },
  },
  {
    // render/heightField.js read(): the row stride of a readback is the backend's padding; a buffer whose length is no whole number of rows (a backend that stops padding the
    // last row) is refused with an error instead of reading every texel as undefined, i.e. as "nothing here" (open sky over the whole strip)
    name: 'height field readback: a buffer that is no whole number of rows is refused, a padded one reads',
    notRealWebGPU: 'Node, a fake renderer handing back buffers',
    url: '/tests/threads/',
    async run({ check }) {
      const { heightField } = await import('../../render/heightField.js');
      let len = 0;
      const r = { backend: { isWebGPUBackend: true }, readRenderTargetPixelsAsync: async () => new Float32Array(len) };
      const hf = heightField(r, { size: 16 });
      len = 64 * 16; const ok = await hf.read();   // rows padded to 256 bytes = 64 floats
      len = 64 * 15 + 16; let refused = '';
      try { await hf.read(); } catch (e) { refused = String(e.message); }
      check(`padded rows read (${ok.data.length} texels), a short last row is refused (${refused.slice(0, 60)})`, ok.data.length === 256 && /row stride/.test(refused));
    },
  },
  {
    // render/giPool.js poolLayout: every texture of both tiers fits the device's limits (WebGL2's minimum 2048 / 256, a usual WebGPU 8192 / 2048), the offset pool holds the slots
    // in its own columns plus the Sc x Sc cover block (low 768 x 813, high 1024 x 1089), and a device too small for the offset pool is refused (fits false, in limitedBy), not
    // shrunk. Before, the offset pool folded the cover map into the depth pool's columns: low 200 x 3110, over 2048.
    name: 'gi pool layout: both tiers fit WebGL2 and WebGPU limits, the offset pool has its own columns and the cover block, a too-small device is refused into limitedBy',
    notRealWebGPU: 'Node arithmetic',
    url: '/tests/threads/',
    async run({ check }) {
      const { poolLayout } = await import('../../render/giPool.js');
      const N = 5, tile = 16;
      for (const [max2D, max3D] of [[2048, 256], [8192, 2048], [1024, 256]]) for (const [tier, cap, S] of [['low', 256, 768], ['high', 512, 1024]]) {
        const L = poolLayout(cap, max2D, max3D, S), depth = [L.cols * N * N * tile, L.rows * N * tile], sh = [L.sx * N, L.sy * N, 7 * L.sz * N];
        const fitsAll = depth.every(v => v <= max2D) && sh.every(v => v <= max3D) && L.offset.w <= max2D && L.offset.h <= max2D;
        const slots = L.ocols * L.orows >= L.capacity && L.ocols * N * N <= L.offset.w && L.offset.h === L.orows * N + S;
        if (L.fits) check(`${tier} on ${max2D}/${max3D}: depth ${depth.join('x')}, SH ${sh.join('x')}, offsets ${L.offset.w}x${L.offset.h} all fit; ${L.capacity} slots (${L.limitedBy ?? 'not limited'})`, fitsAll && slots, JSON.stringify(L));
        else check(`${tier} on ${max2D}/${max3D}: the offset pool ${L.offset.w}x${L.offset.h} does not fit, refused into limitedBy (${L.limitedBy})`, /MAX_TEXTURE_SIZE/.test(L.limitedBy ?? ''), JSON.stringify(L));
      }
      const usual = [poolLayout(256, 8192, 2048, 768), poolLayout(512, 8192, 2048, 1024)];
      check(`a usual WebGPU device: low ${usual[0].offset.w}x${usual[0].offset.h}, high ${usual[1].offset.w}x${usual[1].offset.h}, full capacity, nothing limited`,
        usual[0].offset.h === 813 && usual[1].offset.h === 1089 && usual.every(L => L.fits && !L.limitedBy), JSON.stringify(usual));
      check('a 1024 device cannot hold the high tier offset pool: refused, not shrunk', !poolLayout(512, 1024, 256, 1024).fits);
    },
  },
  {
    // core/inspect/ceilingBlotch.js on synthetic ceilings (Node, no page): correct indirect light on a flat ceiling is smooth but curved (falls off away from the
    // window), and that curvature is not a blotch; the faults of a probe read are not smooth: a trilinear kink (probe light changing slope at a probe plane) and a
    // visibility step (a patch falling back to another light) must stay well above the 0.01 line inspect gi draws, a smooth falloff well below it.
    name: 'gi volume: ceiling blotch measure: a smooth falloff is no blotch, a kink and a step are',
    notRealWebGPU: 'Node arithmetic on synthetic frames',
    url: '/tests/threads/',
    async run({ check }) {
      const { ceilingBlotch } = await import('../../core/inspect/ceilingBlotch.js');
      const W = 96, H = 54, frame = f => { const img = new Float32Array(W * H * 4), N = new Float32Array(W * H * 4), P = new Float32Array(W * H * 4);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4, v = f(x * 0.1, y * 0.1); img.set([v, v, v, 1], i); N.set([0, -1, 0, 1], i); P.set([x * 0.1, 3, y * 0.1, 1], i); }
        return ceilingBlotch(img, N, P, W, H).value; };
      // a window 1 m outside the x = 0 edge: inverse-square falloff, 100 x brighter at the near edge than at the far one
      const smooth = frame(x => 1 / (x + 1) ** 2);
      // piecewise linear between 0.2 and 0.335, the slope flipping every 0.45 m (probe spacing 0.9 m): a visible banding. A kink a third this strong (0.2 to 0.245) measures 0.005,
      // under the line: the quadratic fit takes part of a gentle kink for curvature (the price of not flagging correct falloff; the old mean-deviation gave it 0.02, and 0.005 to
      // the smooth falloff, and 0.015 to the path-traced box room ceiling, over its own line)
      const kink = frame(x => 0.2 + 0.3 * Math.abs(((x % 0.9) + 0.9) % 0.9 - 0.45));
      const step = frame((x, z) => (Math.floor(x / 0.9) + Math.floor(z / 0.9)) % 2 ? 0.2 : 0.3);   // patches of another light on a 0.9 m grid
      check(`smooth inverse-square falloff: ${smooth.toFixed(4)} < 0.003`, smooth < 0.003);
      check(`trilinear kink: ${kink.toFixed(4)} > 0.01`, kink > 0.01);
      check(`visibility step: ${step.toFixed(4)} > 0.03`, step > 0.03);
    },
  },
  {
    // ceilingBlotch.js measures in world units: one world field projected through three views of the same ceiling (from below, oblique, grazing) must give the same answer.
    // The field is a smooth quadric (the light's own falloff, no blotch) with, where asked, a bright spot at a fixed world position. The old screen window read the same
    // ceiling 0.226 from the side and 0.026 from below (curvature of the falloff over a window metres wide). From below and obliquely every pixel resolves the fit radius;
    // at the grazing view the pixels of the far ceiling are too coarse and are rejected (counted), the ones near the spot (high in the frame) are measured.
    name: 'gi volume: ceiling blotch measure: the same world field reads alike from below, oblique and grazing; a fixed bright spot is found from each; coarse pixels are rejected',
    notRealWebGPU: 'Node arithmetic on synthetic frames',
    url: '/tests/threads/',
    async run({ check }) {
      const { ceilingBlotch } = await import('../../core/inspect/ceilingBlotch.js');
      const CEIL = 3, SPOT = [1.0, 1.0];
      const smooth = (x, z) => 0.5 + 0.05 * x - 0.03 * z + 0.02 * x * x + 0.01 * x * z + 0.015 * z * z;
      // the bright spot: a 0.4 m square patch of another light (a visibility step on one probe cell), 60% brighter, at the fixed world position SPOT
      const withSpot = (x, z) => smooth(x, z) + (Math.abs(x - SPOT[0]) < 0.2 && Math.abs(z - SPOT[1]) < 0.2 ? 0.3 : 0);
      // the ceiling y = CEIL drawn by a pinhole camera 1.5 m high at horizontal distance d from the spot (yaw: direction it looks along, pitch: up from the horizon), vertical fov 60
      const viewAt = (W, H, step) => (d, yaw, pitch, f) => {
        const img = new Float32Array(W * H * 4), N = new Float32Array(W * H * 4), P = new Float32Array(W * H * 4);
        const c = [SPOT[0] - d * Math.sin(yaw), 1.5, SPOT[1] + d * Math.cos(yaw)], fwd = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
        const right = [Math.cos(yaw), 0, Math.sin(yaw)], up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
        const tv = Math.tan(Math.PI / 6), th = tv * W / H;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const a = ((x + 0.5) / W * 2 - 1) * th, b = (1 - (y + 0.5) / H * 2) * tv, dir = [0, 1, 2].map(k => fwd[k] + a * right[k] + b * up[k]);
          if (dir[1] <= 1e-6) continue;
          const t = (CEIL - c[1]) / dir[1], wx = c[0] + t * dir[0], wz = c[2] + t * dir[2], i = (y * W + x) * 4, v = f(wx, wz);
          img.set([v, v, v, 1], i); N.set([0, -1, 0, 1], i); P.set([wx, CEIL, wz, 1], i);
        }
        return ceilingBlotch(img, N, P, W, H, step);
      };
      const view = viewAt(96, 54, 1);
      // the spot at the frame centre: from below (d 0.3, pitch 79 deg), oblique (d 1.5, 45 deg), grazing (the spot high in the frame: d 1.26 = 50 deg elevation, camera pitch 25 deg)
      const views = { below: [0.3, 0.4, Math.atan2(1.5, 0.3)], oblique: [1.5, 0.4, Math.atan2(1.5, 1.5)], grazing: [1.26, 0.4, 25 * Math.PI / 180] };
      const row = {};
      for (const [k, v] of Object.entries(views)) row[k] = { plain: view(...v, smooth), spot: view(...v, withSpot) };
      console.log('  ceiling blotch views:', JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, r]) => [k, { plain: [r.plain.value, r.plain.pixels, r.plain.rejected], spot: [r.spot.value, r.spot.pixels, r.spot.rejected] }]))));
      for (const [k, r] of Object.entries(row)) {
        check(`${k}: the smooth world quadric reads about 0 (${r.plain.value?.toFixed(5)} < 0.002 over ${r.plain.pixels} pixels)`, r.plain.pixels > 100 && r.plain.value < 0.002);
        // the number is the MEAN over the ceiling pixels in view, so a local fault is diluted by its share of the view (the patch is 0.16 m2 of 1.7-6 m2 here): the bar is
        // not the 0.01 line (that one is for faults spread over the ceiling) but 0.003, 100000x the plain field's reading, and the three views must agree within 3x
        check(`${k}: the bright patch at the fixed world position is found (${r.spot.value?.toFixed(4)} > 0.003 over ${r.spot.pixels} pixels)`, r.spot.value > 0.003);
      }
      const sv = Object.values(row).map(r => r.spot.value);
      check(`the three views read the patch alike (${sv.map(v => v.toFixed(4)).join(' / ')}: max < 3 x min)`, Math.max(...sv) < 3 * Math.min(...sv));
      check(`the grazing view rejects the coarse far ceiling and says so (rejected ${row.grazing.plain.rejected}, coverage ${row.grazing.plain.coverage.toFixed(2)}; from below ${row.below.plain.coverage.toFixed(2)})`,
        row.grazing.plain.rejected > 0 && row.grazing.plain.coverage < row.below.plain.coverage);
      // the ceiling only 0-5 deg above the horizon (camera pitched down 25 deg), pixels each metres wide: nothing is measured, nothing is called a blotch, even on a field that varies faster than a pixel
      const fine = view(6, 0.4, -25 * Math.PI / 180, (x, z) => 0.5 + 0.3 * Math.sin(x * 40) * Math.sin(z * 40));
      // inspect gi's own grid, 384 x 216 (step 2 as it calls): a ceiling 1-2 m away is about 1 cm per pixel, so the 0.3 m fit radius is 30+ pixels wide. The reach must not be
      // clipped to a few pixels, or the fit radius shrinks to a few cm there and the readings change with distance: plain stays about 0, the patch is found, and the three views agree.
      const fineView = viewAt(384, 216, 2), fineRow = {};
      for (const [k, v] of Object.entries(views)) fineRow[k] = { plain: fineView(...v, smooth), spot: fineView(...v, withSpot) };
      console.log('  ceiling blotch views at 384x216:', JSON.stringify(Object.fromEntries(Object.entries(fineRow).map(([k, r]) => [k, { plain: r.plain.value, spot: r.spot.value, cover: r.spot.coverage }]))));
      for (const [k, r] of Object.entries(fineRow)) {
        check(`384x216 ${k}: the smooth quadric reads about 0 (${r.plain.value?.toFixed(5)}) and the patch is found (${r.spot.value?.toFixed(4)} > 0.003)`, r.plain.pixels > 100 && r.plain.value < 0.002 && r.spot.value > 0.003);
      }
      const fv = Object.values(fineRow).map(r => r.spot.value);
      check(`384x216: the three views read the patch alike (${fv.map(v => v.toFixed(4)).join(' / ')}: max < 3 x min)`, Math.max(...fv) < 3 * Math.min(...fv));
      check(`all-coarse view: nothing measured (${fine.pixels} pixels, ${fine.rejected} rejected, value ${fine.value})`, fine.pixels === 0 && fine.rejected > 0 && !Number.isFinite(fine.value));
    },
  },
  {
    // core/inspect/wallFoot.js on synthetic frames drawn by a real camera (Node): a corner of two walls facing different ways, each lit evenly, the floor, and in one case a
    // panel standing in front of one wall's upper part. A foot is paired only with the same wall above it, so evenly lit walls read 1 whatever their facing or brightness, a
    // doubled foot reads 2, and a point behind the panel is no pair (the panel's own brightness must not get in).
    name: 'gi volume: wall foot measure: pairs the same wall only (two walls of different facing and light read 1, a doubled foot reads 2, an occluded high point is no pair)',
    notRealWebGPU: 'Node arithmetic on synthetic frames',
    url: '/tests/threads/',
    async run({ check }) {
      const THREE = await import('three');
      const { pixelProjector, wallFootPairs, wallFootRatio } = await import('../../core/inspect/wallFoot.js');
      const W = 192, H = 108, cam = new THREE.PerspectiveCamera(70, W / H, 0.1, 50);
      cam.position.set(0, 1.6, 0); cam.lookAt(4, 1.0, -4); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
      // planes: [point, normal, extent test, name]; the nearest hit in front of the camera wins
      const planes = [
        { n: [0, 1, 0], d: 0, id: 'floor' },
        { n: [0, 0, 1], d: -4, id: 'wallA' },                       // z = -4 facing +z
        { n: [-1, 0, 0], d: -4, id: 'wallB' },                      // x = 4 facing -x (n.x * x = d: -x = -4)
        { n: [0, 0, 1], d: -2.5, id: 'panel', ok: p => p[1] > 0.9 && p[1] < 2.2 && Math.abs(p[0] - 0.5) < 1.2 },   // in front of wall A, hides its upper part
      ];
      const draw = (light, panelOn) => {
        const N = new Float32Array(W * H * 4), P = new Float32Array(W * H * 4), img = new Float32Array(W * H * 4), o = cam.position, dir = new THREE.Vector3();
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          dir.set(((x + 0.5) / W) * 2 - 1, 1 - ((y + 0.5) / H) * 2, 0.5).unproject(cam).sub(o).normalize();
          let best = null;
          for (const pl of planes) {
            if (pl.id === 'panel' && !panelOn) continue;
            const dn = pl.n[0] * dir.x + pl.n[1] * dir.y + pl.n[2] * dir.z;
            if (Math.abs(dn) < 1e-9) continue;
            const t = (pl.d - (pl.n[0] * o.x + pl.n[1] * o.y + pl.n[2] * o.z)) / dn;
            if (t <= 0 || (best && t >= best.t)) continue;
            const p = [o.x + t * dir.x, o.y + t * dir.y, o.z + t * dir.z];
            if (pl.id !== 'floor' && (p[1] < 0 || p[1] > 3.2)) continue;
            if (pl.id === 'wallA' && p[0] > 4) continue;
            if (pl.id === 'wallB' && p[2] < -4) continue;
            if (pl.ok && !pl.ok(p)) continue;
            best = { t, p, pl };
          }
          if (!best) continue;
          const i = (y * W + x) * 4, v = light(best.pl.id, best.p);
          img.set([v, v, v, 1], i); N.set([...best.pl.n, 1], i); P.set([...best.p, 1], i);
        }
        return { N, P, img };
      };
      const feetOf = (N, P) => { const f = []; for (let i = 0; i < W * H * 4; i += 4) if (N[i + 3] > 0.5 && Math.abs(N[i + 1]) < 0.3 && P[i + 1] < 0.2 && P[i + 1] > 0.02) f.push(i); return f; };
      const run = (light, panelOn) => {
        const { N, P, img } = draw(light, panelOn), feet = feetOf(N, P), pairs = wallFootPairs(N, P, feet, pixelProjector(cam, W, H), W);
        return { feet: feet.length, pairs: pairs.length, stat: wallFootRatio(img, pairs), onA: pairs.filter(([i]) => N[i + 2] > 0.9).length, onB: pairs.filter(([i]) => N[i] < -0.9).length };
      };
      const even = run((id) => (id === 'wallA' ? 0.4 : id === 'wallB' ? 0.7 : id === 'panel' ? 9 : 0.5), false);
      check(`two walls of different facing and brightness, evenly lit: ratio 1 (median ${even.stat?.median}, p90 ${even.stat?.p90}, ${even.stat?.pairs} pairs; wall A feet ${even.onA}, wall B feet ${even.onB})`,
        even.stat && Math.abs(even.stat.median - 1) < 1e-6 && Math.abs(even.stat.p90 - 1) < 1e-6 && even.onA > 8 && even.onB > 8);
      const doubled = run((id, p) => (id === 'wallA' ? 0.4 : id === 'wallB' ? 0.7 : 0.5) * (id !== 'floor' && p[1] < 0.2 ? 2 : 1), false);
      check(`only the wall feet doubled: ratio 2 (median ${doubled.stat?.median}, p90 ${doubled.stat?.p90})`, doubled.stat && Math.abs(doubled.stat.median - 2) < 1e-6 && Math.abs(doubled.stat.p90 - 2) < 1e-6);
      // the panel (lit 9, far brighter than the wall) hides wall A above 0.9 m between x -0.7 and 1.7: those foot points have their 1.0 and 1.5 m partners voided; the 0.5 m ones (below the panel) stay
      const hidden = run((id) => (id === 'wallA' ? 0.4 : id === 'wallB' ? 0.7 : id === 'panel' ? 9 : 0.5), true);
      check(`a panel in front of wall A's upper part: fewer pairs (${hidden.pairs} < ${even.pairs}) and the panel's light does not get in (median ${hidden.stat?.median}, p90 ${hidden.stat?.p90})`,
        hidden.pairs < even.pairs && hidden.stat && Math.abs(hidden.stat.median - 1) < 1e-6 && Math.abs(hidden.stat.p90 - 1) < 1e-6);
      check('too few pairs: null, not a number from two samples', wallFootRatio(new Float32Array(32).fill(1), [[0, 4], [8, 12]]) === null);
    },
  },
];
