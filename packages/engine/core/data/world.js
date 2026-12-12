// Data world (L2): component columns (SharedArrayBuffer when the host can share memory), dependency-scheduled systems, tick-boundary commits.
// Reuses Commits directly (no DOM or engine dependencies: its error hooks default to plain exceptions).
// Execution targets are injected, so this file imports no acorn and no Node module (a browser game that only uses `rows` systems carries neither):
//   createWorld({ compile })  core/data/compile.js compileSystem: needed for restricted-subset systems (js / native / gpu), not for `rows: true` ones
//   createWorld({ native })   a native target object (packages/native): print / compileAsync / compileSync / load / exec / unload / isCollecting
//   world.setGpu({ renderer, tsl })
// Entity rule: an entity born during a tick (by spawn, also from inside a system) is first run by the next tick, on every target.
// Mask words: word 0 (world.mask) holds ALIVE, NEW and the first 30 components; each later word is its own Int32Array column of 32 components, made when the
// first component that needs it is defined. A system checks word 0 as always and only the higher words its own components sit in, so a system that uses
// only the first 30 components runs exactly the code it ran before higher words existed.

import { Commits } from '../threads/Commits.js';
import { coded, codedError } from '../base/errorHints.js';
import { warnOnce } from '../base/validate.js';
import { refuseSave } from '../base/saveValues.js';
import { sharedMemory } from '../threads/Threads.js';
import { buildTslCompute, usedColumns, TSL_COL_TYPES } from './tslCompiler.js';
import { scheduleSystems } from './schedule.js';
import { ALIVE, NEW } from './mask.js';
import { checkComputeStorage } from '../../render/bindingLimits.js';

const TYPES = {
  f32: Float32Array,
  f64: Float64Array,
  i32: Int32Array,
  u32: Uint32Array,
  u8: Uint8Array,
};

const WORD0_COMPONENTS = 30; // bits 2..31 of word 0; bit 0 is ALIVE, bit 1 is NEW, and 1 << 32 would wrap onto bit 0

/** Where the component defined at position idx lives: word 0 bits 2..31 for the first 30, then 32 per higher word. */
function maskPlace(idx) {
  if (idx < WORD0_COMPONENTS) return { word: 0, bit: 1 << (idx + 2) };
  const k = idx - WORD0_COMPONENTS;
  return { word: 1 + (k >> 5), bit: 1 << (k & 31) };   // bit 31 is negative as an int32: every target compares int32 to int32
}

// target 'auto': a system is measured on every usable target for a few real ticks, then pinned to the cheapest.
// Below AUTO_SMALL entities the dispatch/thread-pool/upload overhead of native and GPU always loses to a plain JS loop, so JS is pinned without trials.
const AUTO_SMALL = 2048;
const AUTO_TRIAL_TICKS = 6;      // first tick of a candidate is warm-up (JIT / pipeline creation) and only feeds compileMs
const AUTO_AMORT_TICKS = 300;    // GPU pipeline-build cost is spread over this many ticks (10 s at 30 Hz) when scoring
const AUTO_CUT_MS = 20;          // a trial tick slower than this and 10x the best so far ends that candidate's trial
const AUTO_REEVAL = 4;           // re-measure when the entity count grows or shrinks by this factor since the pin
const AUTO_MIN_GAIN = 0.9;       // a non-JS target must beat JS by 10%: JS is the reference and floats differ across targets by 1e-4

export function createWorld({ capacity = 1024, tickRate = 30, target = 'auto', seed = 0, compile = null, native = null, time = null } = {}) {
  const worldTarget = target;
  const worldSeed = seed >>> 0; // rand(k) input; fixed per world so every target draws the same numbers
  const components = new Map();
  const columns = Object.create(null);
  const Mem = sharedMemory() ? SharedArrayBuffer : ArrayBuffer; // an ordinary page (not cross-origin isolated) has no SharedArrayBuffer to share
  const mask = new Int32Array(new Mem(capacity * 4));
  const maskWords = [mask];   // [k] = mask word k; higher words are added by define.component and kept until dispose (their arrays are captured by compiled systems)
  const bornThisTick = []; // ids spawned since the last step started: their NEW bit is cleared when the next step starts
  const free = new Int32Array(capacity);
  let freeN = 0;
  let highWater = 0;
  let entityCount = 0;

  const host = { time: { tick: 0 }, _hookErrors: new Set(), events: { emit() {} } };
  const readTick = () => (time ? time.tick : host.time.tick);
  const commits = new Commits(host);

  let systems = [];
  let ordered = [];
  let nextReg = 0;
  let gpu = null;
  const maskGpuNodes = [];   // [k] = GPU copy of mask word k, made when a GPU system first reads that word
  let maskDirty = false;
  let readbackCount = 0;
  let disposed = false;

  function freeSystem(s) {
    s.removed = true;
    s.compileJob?.cancel();
    s.compileJob = null;
    if (s.nativeHandle !== null) {
      native.unload(s.nativeHandle);
      s.nativeHandle = null;
    }
    if (s.gpuState) {
      s.gpuState.computeNode.dispose();
      s.gpuState = null;
    }
  }

  function setGpu(ctx) {
    if (!ctx || !ctx.renderer || !ctx.tsl) {
      throw codedError('data-world-gpu', 'world.setGpu: expected { renderer, tsl }');
    }
    gpu = ctx;
  }

  function requireGpu(caller) {
    if (!gpu) throw codedError('data-world-gpu', `${caller}: no GPU context (call world.setGpu({ renderer, tsl }))`);
  }

  function getMaskGpuNode(word = 0) {
    requireGpu('gpu');
    if (!maskGpuNodes[word]) maskGpuNodes[word] = gpu.tsl.instancedArray(maskWords[word], 'int');   // a new node uploads its array on first use
    return maskGpuNodes[word];
  }

  // Over the device's storage-buffer limit three only says the pipeline layout is invalid: count first and name the system.
  function buildGpu(s) {
    checkComputeStorage(s.name, { columns: usedColumns(s.ir), maskWords: 1 + s.high.length }, gpu.renderer);
    return buildTslCompute(s.name, s.ir, s.colSpecs, getMaskGpuNode(), gpuColumn, gpu.tsl, s.paramNames, s.high.map(h => ({ node: getMaskGpuNode(h.word), req: h.req })));
  }

  function gpuColumn(compName, field) {
    requireGpu('world.gpuColumn');
    const comp = components.get(compName);
    if (!comp) throw codedError('data-world', `world.gpuColumn: unknown component '${compName}'`);
    const arr = comp.columns[field];
    if (!arr) throw codedError('data-world', `world.gpuColumn: unknown field '${compName}.${field}'`);
    let node = comp.gpuNodes[field];
    if (!node) {
      const t = TSL_COL_TYPES[comp.schema[field]];
      if (!t) throw codedError('data-world-gpu', `world.gpuColumn: unsupported column type '${comp.schema[field]}' on ${compName}.${field}`);
      node = gpu.tsl.instancedArray(arr, t);
      comp.gpuNodes[field] = node;
    }
    return node;
  }

  async function sync(...compNames) {
    const targets = compNames.length > 0 ? compNames : [...components.keys()];
    const promises = [];
    const synced = [];
    for (const name of targets) {
      const comp = components.get(name);
      if (!comp) throw codedError('data-world', `world.sync: unknown component '${name}'`);
      if (comp.where !== 'gpu') continue;
      requireGpu('world.sync');
      if (highWater > 0) {
        for (const [field, arr] of Object.entries(comp.columns)) {
          const node = comp.gpuNodes[field];
          if (node) {
            readbackCount++;
            promises.push(gpu.renderer.getArrayBufferAsync(node.value, arr.buffer, 0, highWater * arr.BYTES_PER_ELEMENT));
          }
        }
      }
      synced.push(comp);
    }
    if (promises.length > 0) await Promise.all(promises);
    for (const comp of synced) comp.where = 'cpu';
  }

  const define = {
    component(name, schema) {
      const existing = components.get(name);
      if (existing) {
        const prevKeys = Object.keys(existing.schema);
        const nextKeys = Object.keys(schema);
        if (prevKeys.length === nextKeys.length && prevKeys.every(k => existing.schema[k] === schema[k])) return;
        throw codedError('schema-changed', `component '${name}' schema changed`);
      }
      const { word, bit } = maskPlace(components.size);
      while (maskWords.length <= word) maskWords.push(new Int32Array(new Mem(capacity * 4)));
      const cols = Object.create(null);
      for (const [field, type] of Object.entries(schema)) {
        const Ctor = TYPES[type];
        cols[field] = new Ctor(new Mem(capacity * Ctor.BYTES_PER_ELEMENT));
      }
      const comp = {
        name,
        schema: { ...schema },
        word,
        bit,
        columns: cols,
        gpuNodes: Object.create(null),
        where: 'cpu',
      };
      components.set(name, comp);
      const pubCols = Object.create(null);
      for (const field of Object.keys(schema)) {
        Object.defineProperty(pubCols, field, {
          enumerable: true,
          get() {
            if (comp.where === 'gpu') {
              throw codedError('data-world-gpu', `world.columns.${name}.${field}: data is latest on GPU; call await world.sync('${name}') first`);
            }
            comp.where = 'cpu';
            return cols[field];
          },
        });
      }
      Object.defineProperty(columns, name, {
        enumerable: true,
        configurable: true, // reset() / schema hot-swap redefine it
        get() {
          if (comp.where === 'gpu') {
            throw codedError('data-world-gpu', `world.columns.${name}: data is latest on GPU; call await world.sync('${name}') first`);
          }
          comp.where = 'cpu';
          return pubCols;
        },
      });
    },
  };

  function spawn(init = {}) {
    for (const compName of Object.keys(init)) {
      const comp = components.get(compName);
      if (comp.where === 'gpu') {
        throw codedError('data-world-gpu', `world.spawn: component '${compName}' is latest on GPU; call await world.sync('${compName}') first`);
      }
    }
    if (freeN === 0 && highWater >= capacity) {
      throw codedError('world-full', `world.spawn: the world is full (capacity ${capacity}); create it with a larger createWorld({ capacity }), or despawn first`);
    }
    const id = freeN > 0 ? free[--freeN] : highWater++;
    let m = ALIVE | NEW;
    for (const [compName, values] of Object.entries(init)) {
      const comp = components.get(compName);
      if (comp.word === 0) m |= comp.bit;
      else maskWords[comp.word][id] |= comp.bit;   // a free slot's higher words were cleared by despawn
      for (const [field, arr] of Object.entries(comp.columns)) {
        arr[id] = values[field] ?? 0;
      }
      comp.where = 'cpu';
    }
    mask[id] = m;
    bornThisTick.push(id);
    maskDirty = true;
    entityCount++;
    return id;
  }

  function despawn(id) {
    if (!(mask[id] & ALIVE)) return;
    for (const w of maskWords) w[id] = 0;
    maskDirty = true;
    free[freeN++] = id;
    entityCount--;
  }

  function loadNativeInto(entry, dllPath) {
    entry.nativeHandle = native.load(dllPath);
    entry.nativeReason = null;
  }

  function system(name, { reads = [], writes = [], target: sysTarget = worldTarget, params: paramDefaults = {}, helpers = {}, rows = false, skip = null }, fn) {
    const writeSet = new Set(writes);
    const readSet = new Set(reads);
    const compNames = [...writes, ...reads.filter(r => !writeSet.has(r))];
    let reqMask = ALIVE;
    const highReq = new Map();   // mask word (1+) -> the bits this system needs in it
    for (const c of compNames) {
      const comp = components.get(c);
      if (comp.word === 0) reqMask |= comp.bit;
      else highReq.set(comp.word, (highReq.get(comp.word) ?? 0) | comp.bit);
    }
    // Only the higher words this system needs, in word order; each target tests (word[i] & req) === req for every one of them.
    const high = [...highReq].sort((a, b) => a[0] - b[0]).map(([word, req]) => ({ word, req, arr: maskWords[word] }));

    const paramNames = Object.keys(paramDefaults);
    // The native kernel takes the higher words' required bits after the params (its ABI has one req argument); js and gpu read high[] directly.
    const paramValues = new Float64Array(Math.max(1, paramNames.length + high.length));
    paramNames.forEach((n, i) => { paramValues[i] = paramDefaults[n]; });
    high.forEach((h, k) => { paramValues[paramNames.length + k] = h.req; });
    let compiled;
    if (rows) {
      // Row system: fn(colsA, colsB, ..., i, dt) is called as written, so closures and engine calls work. It is never compiled and only runs on js.
      if (sysTarget !== 'js' && sysTarget !== worldTarget) throw codedError('data-world', `system '${name}': a rows system only runs on js (got target '${sysTarget}')`);
      sysTarget = 'js';
      const cols = compNames.map(c => components.get(c).columns);
      // one and two components are called without spreading: a spread call per row costs several times the row's own work on a 50,000-entity world
      const [c0, c1] = cols;
      const call = cols.length === 1 ? (i, dt) => fn(c0, i, dt) : cols.length === 2 ? (i, dt) => fn(c0, c1, i, dt) : (i, dt) => fn(...cols, i, dt);
      const runRows = high.length === 0
        ? (m, req, n, dt) => {
          const need = req | NEW;
          for (let i = 0; i < n; i++) if ((m[i] & need) === req) call(i, dt);
        }
        : (m, req, n, dt) => {
          const need = req | NEW;
          for (let i = 0; i < n; i++) if ((m[i] & need) === req && high.every(h => (h.arr[i] & h.req) === h.req)) call(i, dt);
        };
      compiled = { runJs: runRows, colArrays: [], colSpecs: [], ir: null, nativeReason: 'a rows system runs on js only' };
    } else {
      if (!compile) {
        throw codedError('compile-missing', `system '${name}': this world has no compiler. Pass createWorld({ compile }) with compileSystem from core/data/compile.js, or register the system with rows: true`);
      }
      compiled = compile(fn, compNames, components, { paramNames, helpers, high });
      // the native source is printed from the same IR the js loop came from; no native target = no candidate
      compiled.cpp = compiled.ir && native ? native.print(compiled.ir, compiled.colSpecs, paramNames, high.length) : null;
      if (!native && !compiled.nativeReason) compiled.nativeReason = 'no native target (createWorld({ native }) was not given)';
    }
    const entry = {
      name,
      reads: [...reads],
      writes: [...writes],
      readSet,
      writeSet,
      reqMask,
      reg: nextReg++,
      runJs: compiled.runJs,
      paramValues,
      colArrays: compiled.colArrays,
      // native reads the higher mask words as extra read-only columns after the component columns
      nativeCols: high.length === 0 ? compiled.colArrays : [...compiled.colArrays, ...high.map(h => h.arr)],
      colSpecs: compiled.colSpecs,
      high,
      target: 'js',
      paramNames,
      cpp: compiled.cpp,
      ir: compiled.ir,
      auto: null,
      nativeReason: compiled.nativeReason,
      nativeHandle: null,
      gpuState: null,
      pendingDllPath: null,
      compileJob: null,
      removed: false,
      skip,
    };

    let ready = Promise.resolve();

    // pack prewarm: an 'auto' system's native build normally compiles only once it is evaluated; while prewarming it compiles now, so the pack collects all of them
    if (native?.isCollecting() && compiled.cpp && (sysTarget === 'native' || sysTarget === 'auto')) native.compileSync(compiled.cpp);

    if (sysTarget === 'gpu') {
      if (!gpu) {
        throw codedError('data-world-gpu', `system '${name}' requested target 'gpu' but no GPU context was injected (call world.setGpu({ renderer, tsl }))`);
      }
      if (!compiled.ir) {
        throw codedError('data-world-gpu', `system '${name}' cannot compile to gpu: ${compiled.nativeReason}`);
      }
      entry.gpuState = buildGpu(entry);
      entry.target = 'gpu';
      entry.nativeReason = null;
    } else if (sysTarget === 'native') {
      if (!compiled.cpp) {
        throw codedError('data-world', `system '${name}' cannot compile to native: ${compiled.nativeReason}`);
      }
      const dllPath = native.compileSync(compiled.cpp);
      loadNativeInto(entry, dllPath);
      entry.target = 'native';
    } else if (sysTarget === 'auto') {
      entry.auto = { started: false, pinned: false, n: 0, queue: [], cur: null, samples: [], t0: null, results: {}, excluded: {}, reason: 'not evaluated yet', hold: 'js', evals: 0, nativeMs: 0, nativeFailed: null };
    } else if (sysTarget === 'js') {
      entry.nativeReason = null;
    }

    const next = [...systems, entry];
    ordered = scheduleSystems(next, name);
    systems = next;

    // Runtime-changeable params: writing one only changes the Float64Array every target reads each tick (no recompile).
    const params = {};
    paramNames.forEach((n, i) => {
      Object.defineProperty(params, n, { enumerable: true, get: () => paramValues[i], set: v => { paramValues[i] = v; } });
    });
    Object.preventExtensions(params);

    return {
      name,
      ready,
      params,
      remove() {
        freeSystem(entry);
        const idx = systems.indexOf(entry);
        if (idx === -1) return;
        systems.splice(idx, 1);
        ordered = scheduleSystems(systems, name);
      },
    };
  }

  function prepareGpuSystem(s, dt) {
    for (const compName of s.reads) {
      const comp = components.get(compName);
      if (comp.where === 'cpu') {
        for (const node of Object.values(comp.gpuNodes)) node.value.needsUpdate = true;
        comp.where = 'both';
      }
    }
    for (const compName of s.writes) {
      const comp = components.get(compName);
      if (comp.where === 'cpu') {
        for (const node of Object.values(comp.gpuNodes)) node.value.needsUpdate = true;
      }
      comp.where = 'gpu';
    }
    const gs = s.gpuState;
    gs.uReq.value = s.reqMask;
    gs.uDt.value = dt;
    gs.uSeed.value = worldSeed;
    gs.uTick.value = readTick();
    s.paramValues.forEach((v, i) => { if (gs.uParams[i]) gs.uParams[i].value = v; });
    gs.computeNode.count = highWater;
  }

  // ---- target 'auto' -------------------------------------------------------------------------------------------
  function ensureNativeCompile(s) {
    const a = s.auto;
    if (s.nativeHandle !== null || s.compileJob || a.nativeFailed) return;
    const t0 = performance.now(); // measure
    try {
      s.compileJob = native.compileAsync(s.cpp, (err, dllPath) => {
        if (s.removed) return;
        a.nativeMs = performance.now() - t0; // measure
        if (err) { a.nativeFailed = err.message; s.nativeReason = err.message; } // target 'auto' falls back; describe() shows why
        else if (dllPath) s.pendingDllPath = dllPath;
      });
    } catch (e) {
      a.nativeFailed = e.message; // no toolchain / addon: native is simply not a candidate
      s.nativeReason = e.message;
    }
  }

  function startEval(s) {
    const a = s.auto;
    const n = highWater;
    a.started = true; a.pinned = false; a.n = n; a.evals++;
    a.hold = s.target; a.cur = null; a.results = {}; a.excluded = {}; a.queue = [];
    if (n < AUTO_SMALL) return pin(s, 'js', `${n} entities < ${AUTO_SMALL}: native/GPU dispatch overhead exceeds the work, not measured`);
    // js is timed last: it is the likeliest to be far slower on big worlds, and a trial that is clearly worse is cut short (see recordSample)
    if (!s.cpp) a.excluded.native = s.nativeReason || 'not compilable';
    else { ensureNativeCompile(s); a.queue.push('native'); }
    if (!gpu) a.excluded.gpu = 'no GPU context';
    else if (!s.ir) a.excluded.gpu = s.nativeReason || 'not compilable';
    else a.queue.push('gpu');
    a.queue.push('js');
  }

  function pin(s, target, reason) {
    const a = s.auto;
    s.target = target; a.pinned = true; a.cur = null; a.reason = reason;
  }

  function finalizeEval(s) {
    const a = s.auto;
    // Native compiles on a background thread and never delays a frame, so only its run time scores; a GPU pipeline is built on the frame thread, so its compile time is amortized.
    const score = (r, c) => r.msPerTick + (c === 'gpu' ? r.compileMs / AUTO_AMORT_TICKS : 0);
    const js = score(a.results.js, 'js');
    let best = 'js', bestScore = js;
    for (const [c, r] of Object.entries(a.results)) {
      if (c !== 'js' && score(r, c) < js * AUTO_MIN_GAIN && score(r, c) < bestScore) { best = c; bestScore = score(r, c); }
    }
    const fmt = Object.entries(a.results).map(([c, r]) => `${c} ${r.msPerTick.toFixed(3)}ms/tick (+${r.compileMs.toFixed(0)}ms compile)`).join(', ');
    pin(s, best, `${a.n} entities, best of ${AUTO_TRIAL_TICKS - 1} ticks: ${fmt}`);
  }

  // Called at the top of each step: decides which target this system runs on this tick (a candidate being timed, else the pin).
  function autoPick(s) {
    const a = s.auto;
    if (a.pinned && highWater <= a.n * AUTO_REEVAL && highWater * AUTO_REEVAL >= a.n) return s.target;
    if (a.pinned || !a.started) startEval(s);
    while (!a.pinned && a.cur === null) {
      if (a.queue.length === 0) { finalizeEval(s); break; }
      const c = a.queue[0];
      if (c === 'native' && s.nativeHandle === null) {
        if (s.pendingDllPath) { const p = s.pendingDllPath; s.pendingDllPath = null; loadNativeInto(s, p); }
        else if (a.nativeFailed) { a.excluded.native = a.nativeFailed; a.queue.shift(); continue; }
        else if (a.queue.length === 1) return a.hold; // still compiling: keep running the old target, never block the tick
        else { a.queue.push(a.queue.shift()); continue; }
      }
      if (c === 'gpu' && !s.gpuState) {
        try {
          s.gpuState = buildGpu(s);
        } catch (e) { a.excluded.gpu = e.message; a.queue.shift(); continue; }
      }
      a.queue.shift(); a.cur = c; a.samples = []; a.t0 = null;
    }
    return a.pinned ? s.target : a.cur;
  }

  function recordSample(s, ms) {
    const a = s.auto;
    a.samples.push(ms);
    a.t0 = null;
    // Cut a hopeless candidate short so measuring never stalls frames for seconds. A GPU's first tick holds pipeline creation, so it is exempt.
    const bestSoFar = Math.min(Infinity, ...Object.values(a.results).map(r => r.msPerTick));
    const hopeless = (a.cur !== 'gpu' || a.samples.length > 1) && ms > Math.max(AUTO_CUT_MS, 10 * bestSoFar);
    if (a.samples.length < AUTO_TRIAL_TICKS && !hopeless) return;
    // min, not mean: timing noise (GC, scheduling, readback latency spikes) only ever adds time
    const mean = Math.min(...(a.samples.length > 1 ? a.samples.slice(1) : a.samples));
    let compileMs = 0;
    if (a.cur === 'native') compileMs = a.nativeMs;
    else if (a.cur === 'gpu') compileMs = Math.max(0, a.samples[0] - mean);
    a.results[a.cur] = { msPerTick: mean, compileMs };
    a.cur = null;
  }

  // A GPU tick is only finished once the result is readable. That wait includes the readback latency (a pinned GPU
  // system is never waited on), so the GPU is slightly under-rated; syncing the written columns to the CPU is added
  // when another system that is not on the GPU touches them.
  async function finishGpuTrial(s, t0) {
    const node = s.writes.length > 0 ? gpuColumn(s.writes[0], Object.keys(components.get(s.writes[0]).columns)[0]) : getMaskGpuNode();
    const probe = () => gpu.renderer.getArrayBufferAsync(node.value, new ArrayBuffer(4), 0, 4);
    await probe();
    if (disposed || s.removed) return;
    let ms = performance.now() - t0; // measure
    if (ordered.some(t => t !== s && t.target !== 'gpu' && (t.reads.some(c => s.writeSet.has(c)) || t.writes.some(c => s.writeSet.has(c))))) {
      const t2 = performance.now(); // measure
      await sync(...s.writes);
      if (disposed || s.removed) return;
      ms += performance.now() - t2; // measure
    }
    recordSample(s, ms);
  }

  function step(dt = 1 / tickRate) {
    if (disposed) return undefined;
    // Entities born since the last step become runnable now; the ones this step spawns stay NEW until the next step starts.
    if (bornThisTick.length > 0) {
      for (const id of bornThisTick) mask[id] &= ~NEW;
      bornThisTick.length = 0;
      maskDirty = true;
    }
    // Route system execution through Commits so results land at the tick boundary.
    let stepPromise;
    for (const s of ordered) if (s.auto) s.target = autoPick(s);
    function runFrom(startIdx) {
      // Stop async sync/trial continuations if the world was disposed mid-step.
      if (disposed) return undefined;
      let i = startIdx;
      while (i < ordered.length) {
        const s = ordered[i];
        if (s.removed) { i++; continue; }
        if (s.target === 'gpu') {
          const batch = [];
          let trial = null;
          const t0 = performance.now(); // measure
          while (i < ordered.length && ordered[i].target === 'gpu') {
            const g = ordered[i];
            if (g.removed) { i++; continue; }
            if (g.auto?.cur && batch.length > 0) break; // a system being timed runs alone so its cost is its own
            if (highWater > 0) {
              prepareGpuSystem(g, dt);
              batch.push(g.gpuState.computeNode);
            }
            i++;
            if (g.auto?.cur) { trial = g; break; }
          }
          if (batch.length > 0) {
            if (maskDirty) {
              for (const node of maskGpuNodes) if (node) node.value.needsUpdate = true;
              maskDirty = false;
            }
            gpu.renderer.compute(batch.length === 1 ? batch[0] : batch);
            if (trial) return finishGpuTrial(trial, t0).then(() => runFrom(i));
          }
          continue;
        }
        if (s.auto?.cur && s.auto.t0 === null) s.auto.t0 = performance.now(); // measure: includes any GPU->CPU sync this candidate causes
        const needSync = [];
        for (const c of s.reads) if (components.get(c).where === 'gpu') needSync.push(c);
        for (const c of s.writes) if (components.get(c).where === 'gpu' && !s.readSet.has(c)) needSync.push(c);
        if (needSync.length > 0) {
          return sync(...needSync).then(() => runFrom(i));
        }
        if (s.target === 'native') {
          native.exec(s.nativeHandle, s.nativeCols, mask, s.reqMask, highWater, dt, s.paramValues, worldSeed, readTick());
        } else {
          s.runJs(mask, s.reqMask, highWater, dt, s.paramValues, worldSeed, readTick());
        }
        for (const c of s.writes) components.get(c).where = 'cpu';
        if (s.auto?.cur) recordSample(s, performance.now() - s.auto.t0); // measure
        i++;
      }
      return undefined;
    }

    // Engine's fixed step owns time.tick and engine._commits when bound to 3.x Time.
    if (time) return runFrom(0);

    const t = commits.request({
      lag: 1,
      apply() {
        stepPromise = runFrom(0);
      },
      fallback() {},
    });
    t.resolve(null);
    host.time.tick++;
    commits.tick(host.time.tick);
    return stepPromise;
  }

  function dispose() {
    disposed = true;
    for (const s of systems) freeSystem(s);
    for (const node of maskGpuNodes) node?.value.dispose();
    maskGpuNodes.length = 0;
    for (const comp of components.values()) {
      for (const node of Object.values(comp.gpuNodes)) node.value.dispose();
      comp.gpuNodes = Object.create(null);
      comp.where = 'cpu';
    }
  }

  function describe() {
    const comps = {};
    for (const [name, c] of components) comps[name] = { ...c.schema };
    return {
      components: comps,
      systems: ordered.map((s, order) => {
        const info = {
          name: s.name,
          reads: [...s.reads],
          writes: [...s.writes],
          order,
          target: s.target,
        };
        if (s.skip) info.skip = true;
        if (s.nativeReason) info.nativeReason = s.nativeReason;
        if (s.auto) {
          const a = s.auto;
          const candidates = {};
          for (const [c, r] of Object.entries(a.results)) candidates[c] = { msPerTick: +r.msPerTick.toFixed(4), compileMs: +r.compileMs.toFixed(1) };
          info.auto = { state: a.pinned ? 'pinned' : 'evaluating', entities: a.n, why: a.reason, candidates, excluded: { ...a.excluded }, evaluations: a.evals };
        }
        return info;
      }),
      entities: entityCount,
      readbacks: readbackCount,
    };
  }

  function hasGpuColumns() {
    for (const c of components.values()) if (c.where === 'gpu') return true;
    return false;
  }

  function snapshot() {
    for (const [name, comp] of components) {
      if (comp.where === 'gpu') throw codedError('data-world-gpu', `world.snapshot() while ${name} is newest on the GPU; await world.sync('${name}') first`);
    }
    const entities = [];
    for (let id = 0; id < highWater; id++) {
      const m = mask[id];
      if (!(m & ALIVE)) continue;
      const comps = {};
      for (const [name, comp] of components) {
        if (!((comp.word === 0 ? m : maskWords[comp.word][id]) & comp.bit)) continue;
        const vals = {};
        for (const [field, arr] of Object.entries(comp.columns)) vals[field] = arr[id];
        comps[name] = vals;
      }
      entities.push({ id, components: comps });
    }
    return { highWater, tick: readTick(), entities };   // tick keeps rand(k) on the same sequence after restore
  }

  function checkSnapshot(snap) {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
      refuseSave('data', 'root', 'must be an object', snap);
    }
    if (snap.highWater !== undefined && (!Number.isInteger(snap.highWater) || snap.highWater < 0 || snap.highWater > capacity)) {
      refuseSave('data', 'highWater', `must be an integer in 0..${capacity}`, snap.highWater);
    }
    if (snap.entities !== undefined && !Array.isArray(snap.entities)) {
      refuseSave('data', 'entities', 'must be an array', snap.entities);
    }
    const list = snap.entities || [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const ent = list[i];
      if (!ent || typeof ent !== 'object' || Array.isArray(ent)) {
        refuseSave('data', `entities[${i}]`, 'must be an object', ent);
      }
      if (!Number.isInteger(ent.id) || ent.id < 0 || ent.id >= capacity) {
        refuseSave('data', `entities[${i}].id`, `must be an integer in 0..${capacity - 1}`, ent.id);
      }
      if (seen.has(ent.id)) {
        refuseSave('data', `entities[${i}].id`, 'must not repeat an entity id', ent.id);
      }
      seen.add(ent.id);
      if (ent.components !== undefined && (!ent.components || typeof ent.components !== 'object' || Array.isArray(ent.components))) {
        refuseSave('data', `entities[${i}].components`, 'must be an object', ent.components);
      }
      for (const [compName, vals] of Object.entries(ent.components || {})) {
        const comp = components.get(compName);
        if (!comp) {
          warnOnce(coded('save-value', `[saves] save part 'data': unknown component '${compName}' was dropped`), `data-save-comp:${compName}`);
          continue;
        }
        if (!vals || typeof vals !== 'object' || Array.isArray(vals)) {
          refuseSave('data', `entities[${i}].components.${compName}`, 'must be an object', vals);
        }
        for (const [field, v] of Object.entries(vals)) {
          if (!(field in comp.schema)) {
            warnOnce(coded('save-value', `[saves] save part 'data': unknown field '${compName}.${field}' was dropped`), `data-save-field:${compName}.${field}`);
            continue;
          }
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            refuseSave('data', `entities[${i}].components.${compName}.${field}`, 'must be a finite number', v);
          }
        }
      }
    }
  }

  function restore(snap, { strict = false } = {}) {
    if (strict) checkSnapshot(snap);
    if (!time && Number.isInteger(snap.tick)) host.time.tick = snap.tick;
    for (const w of maskWords) w.fill(0);
    bornThisTick.length = 0;
    freeN = 0;
    highWater = snap.highWater || 0;
    entityCount = 0;
    const aliveIds = new Set();
    for (const ent of snap.entities || []) {
      const id = ent.id;
      if (id >= highWater) highWater = id + 1;
      let m = ALIVE;
      for (const [compName, vals] of Object.entries(ent.components || {})) {
        const comp = components.get(compName);
        if (!comp) continue;
        if (comp.word === 0) m |= comp.bit;
        else maskWords[comp.word][id] |= comp.bit;
        for (const [field, arr] of Object.entries(comp.columns)) {
          arr[id] = Object.hasOwn(vals, field) ? vals[field] : 0;
        }
      }
      mask[id] = m;
      aliveIds.add(id);
      entityCount++;
    }
    for (let id = 0; id < highWater; id++) {
      if (!aliveIds.has(id)) free[freeN++] = id;
    }
    for (const comp of components.values()) comp.where = 'cpu'; // CPU now newest: re-upload before next GPU system
    maskDirty = true;
  }

  function reset() {
    dispose();
    disposed = false;   // reset keeps the world reusable for a new scene
    systems = [];
    ordered = [];
    components.clear();
    for (const k of Object.keys(columns)) delete columns[k];
    for (const w of maskWords) w.fill(0);
    bornThisTick.length = 0;
    freeN = 0;
    highWater = 0;
    entityCount = 0;
  }

  // true while any 'auto' system is still being measured: frame times in that window are the trial's, not the game's load (the quality manager skips them)
  const evaluating = () => ordered.some(s => s.auto && !s.auto.pinned);
  // highWater / count / mask: slot-level view for a host that keeps its own per-slot data beside the columns (swarm's handles, grid and matrices)
  /**
   * engine.time.skip: the engine jumped time forward by dt fixed seconds (a segment of the skip; done is true on the last one). Each system that has a skip hook
   * catches its columns up from dt, in dependency order; the others are left behind (time.skip says so once). Nothing is stepped: a step of hours of dt would compute wrong.
   */
  function skip(dt, done) { for (const s of ordered) s.skip?.(dt, done); }

  return { define, spawn, despawn, system, step, skip, sync, hasGpuColumns, gpuColumn, dispose, describe, setGpu, get evaluating() { return evaluating(); }, columns, commits, snapshot, restore, reset, mask, get capacity() { return capacity; }, get highWater() { return highWater; }, get count() { return entityCount; } };
}
