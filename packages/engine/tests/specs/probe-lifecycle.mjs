// Run real capture steps with deterministic readbacks. GPU rendering is covered in gi-volume and transition-probes.
import * as T from 'three/webgpu';
import { startBatch } from '../../render/giBake.js';
import { CoverRing } from '../../render/giCover.js';
import { coverHeights } from '../../render/giCoverDraw.js';
import { giFrameMethods } from '../../render/giFrame.js';
import { NP, SH, Volume } from '../../render/giBricks.js';
import { probeMethods } from '../../render/probes.js';

function fixture() {
  const controller = new AbortController();
  const renderer = {
    backend: { isWebGPUBackend: true }, shadowMap: {}, contextNode: { version: 0, value: {} }, draws: 0, reads: 0,
    render(o) { if (o.isScene) this.draws++; },
    async readRenderTargetPixelsAsync(rt, x, y, w, h) {
      this.reads++; this.onRead?.();
      return new Float32Array(w * h * 4).fill(0.25);
    },
  };
  for (const k of ['getRenderTarget', 'getActiveCubeFace', 'getActiveMipmapLevel', 'getViewport', 'getScissor', 'getScissorTest',
    'getClearColor', 'getClearAlpha', 'getMRT', 'getRenderObjectFunction', 'setMRT', 'setRenderObjectFunction', 'setClearColor',
    'setViewport', 'setScissor', 'setScissorTest', 'setRenderTarget', 'clear']) renderer[k] = () => null;
  const engine = { scene: new T.Scene(), gfx: {}, camera: new T.PerspectiveCamera(), signal: controller.signal, phase: 'running',
    ready: true, renderer, host: { reportSoft(err) { this.last = err; } }, _runtime: {}, _hookErrors: new Set(), events: { emit() {} }, time: { freeze() {} } };
  return { engine, renderer, controller };
}

export const specs = [{
  name: '[guard] GI cover lifecycle: failed first window, recovery, disabled GI, teardown and cross-frame reads',
  url: '/tests/threads/',
  notRealWebGPU: 'Injected readback failures and deterministic frame boundaries',
  async run({ check }) {
    const turn = () => new Promise(resolve => setImmediate(resolve));
    const size = 32, box = new T.Box3(new T.Vector3(), new T.Vector3(2, 2, 2));
    let attempts = 0, errors = 0, broken = true;
    const ring = new CoverRing({ size, texel: 0.25, lat0: 0 }, {
      *draw(r) {
        attempts++;
        if (broken) return Promise.reject(new Error('lost'));
        const n = (r.x1 - r.x0) * (r.z1 - r.z0);
        return Promise.resolve({ top: new Float32Array(n).fill(2), bottom: new Float32Array(n) });
      },
      error() { errors++; },
    });
    const g = { order: 0, pool: { cover: ring }, _seenTest: () => () => true, autoLive: true, e: { ready: true } };
    let auto = false, first = false;
    const volume = () => {
      const v = new Volume(g, { box });
      v.bricks.add({ slot: 0 }); g.list = [v]; g._autoReady = () => { auto = true; };
      return v;
    };
    const off = volume();
    giFrameMethods._resolveReady.call(g, g.pool, true);
    check('off releases loading without a landing', off.isReady && auto && !ring.at);
    auto = false;
    const v = volume();
    ring.whenReady.then(() => { first = true; });
    ring.moveTo(0, 0);
    for (let i = 0; i < 5; i++) { ring.advance(); await turn(); }
    giFrameMethods._resolveReady.call(g, g.pool);
    check('three failures stop the first window and release loading', first && errors === 1 && attempts === 3 && !ring.at && auto && v.isReady);
    broken = false; ring.invalidate(box);
    ring.advance(undefined, true); await turn(); ring.advance();
    check('even a small invalidation restores the entire first window', attempts === 4 && ring.at && ring.top.at(-1) === 2);
    ring.invalidate(box);
    let done = false;
    ring.settled(box).then(() => { done = true; });
    ring.dispose(); await turn();
    check('teardown releases the footprint wait', done && !ring.waiters.length);

    for (const rows of [0, 5, 17]) {
      const { renderer, engine } = fixture(), failure = new Error('early');
      const heights = coverHeights(renderer, size);
      renderer.onRead = () => { if (renderer.reads === 1) throw failure; };
      const steps = heights.draw(engine.scene, { x0: 0, z0: 0, x1: size, z1: size }, { lat0: 0, texel: 0.25, rows }, 0, undefined, { y: 0 });
      let step = steps.next();
      while (!step.done) { await turn(); step = steps.next(); }
      const error = await step.value.then(() => null, err => err);
      heights.dispose();
      check('a failed read reaches the batch once across frames, rows ' + rows, error === failure);
    }
  },
}, {
  name: '[guard] probe capture lifecycle: cancellation, shared materials, early read failure, stale job and failed upload',
  url: '/tests/threads/',
  notRealWebGPU: 'Injected renderer failures and CPU scene ownership',
  async run({ check }) {
    for (const mode of ['dispose', 'abort', 'replace', 'read']) {
      const { engine, renderer, controller } = fixture(), original = engine.scene;
      if (mode === 'read') renderer.onRead = () => { engine.scene = new T.Scene(); renderer.onRead = null; };
      const pending = probeMethods.bakeProbes.call(engine, { bounds: { min: [0, 0, 0], max: [2, 2, 2] }, spacing: 1, refine: 1 });
      if (mode === 'dispose') engine.phase = 'disposed';
      if (mode === 'abort') controller.abort();
      if (mode === 'replace') engine.scene = new T.Scene();
      const result = await pending.then(() => 'attached', err => err.name);
      check(`probe bake stops on ${mode}`, result === 'AbortError' && !original.children.length && !engine.scene.children.length
        && (mode === 'read' ? renderer.reads > 0 : renderer.draws === 1 && renderer.reads === 0), result);
    }

    for (const mode of ['normal', 'early', 'stale', 'upload']) {
      const { engine: e, renderer } = fixture(), early = mode === 'early', refine = mode === 'upload';
      const bricks = Array.from({ length: early ? 2 : 1 }, (_, i) => ({
        slot: i, lvl: 0, s: 1, origin: [i * 20, 0, 0], coord: [i * 5, 0, 0], gen: 1, used: Uint8Array.of(1),
        offsets: new Float32Array(NP * 4), pending: 1, bakes: 0, sigPasses: 0,
        ...refine && { refine: 1, ref0: new Float32Array(SH * NP), acc: new Float32Array(SH * NP) },
      }));
      let released = 0, inspections = 0;
      const failure = new Error(mode);
      const g = { e, pool: { copyBake() {}, writeOffsets() {}, upload() { throw failure; } },
        bricks: new Map(bricks.map(b => [b.slot, b])), _vis: bricks.map(() => ({})), _targets: [], cells: [], list: [],
        light: { useBake() {} }, _writeIndex() {}, _poolOffsets() {}, shFace: 64, tierInfo: { refine: refine ? 2 : 1 },
        _pace: { release() { released++; } } };
      if (early || mode === 'stale') renderer.onRead = () => { throw failure; };
      const mat = new T.MeshBasicMaterial(), geo = new T.BoxGeometry();
      for (let i = 0; i < 32; i++) e.scene.add(new T.Mesh(geo, mat));
      Object.defineProperty(mat, 'transparent', { get() { inspections++; return false; } });
      const next = {};
      try {
        startBatch(g, bricks, 'test', refine, { balance: early ? 2 : Infinity, spend() { this.balance--; } });
        if (mode === 'stale') g.job = next;
        await new Promise(resolve => setImmediate(resolve));
        if (mode === 'normal') check('shared material checked once per capture', inspections === 1 && bricks[0].bakes === 1 && !g.job, String(inspections));
        else if (mode === 'stale') check('late error leaves the next job and its bricks alone', g.job === next && !bricks[0].failed && !released);
        else check(`${mode} error releases the active batch and credit once`, !g.job && bricks[0].failed === failure && released === 1 && e.host.last === failure && !e._runtime.error);
      } finally {
        for (const target of g._targets) target.dispose();
        geo.dispose(); mat.dispose();
      }
    }
  },
}];
