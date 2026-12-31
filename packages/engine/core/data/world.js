// Data world (L2): component columns (SharedArrayBuffer when the host can share memory), dependency-scheduled systems, tick-boundary commits.
// Reuses Commits directly (no DOM or engine dependencies: its error hooks default to plain exceptions).
// Execution targets are injected, so this file imports no acorn and no Node module (a browser game that only uses `rows` systems carries neither):
//   createWorld({ compile })  core/data/compile.js compileSystem: needed for restricted-subset systems (js / native / gpu), not for `rows: true` ones
//   createWorld({ native })   a native target object or a function loading it (packages/native): print / compileAsync / compileSync / load / exec / unload / isCollecting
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

/** @internal Only the host's state replacement turn may edit live component definitions. */
export const EDIT_SYSTEMS = Symbol('edit data systems');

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

export function createWorld({ capacity = 1024, tickRate = 30, target = 'auto', seed = 0, compile = null, native = null, time = null,
  autoGpu = true, dataWorkerLimit = null, submitGpu = (renderer, nodes) => renderer.compute(nodes) } = {}) {
  const worldTarget = target;
  const worldSeed = seed >>> 0; // rand(k) input; fixed per world so every target draws the same numbers
  const components = new Map();
  const columns = Object.create(null);
  const Mem = sharedMemory() ? SharedArrayBuffer : ArrayBuffer; // an ordinary page (not cross-origin isolated) has no SharedArrayBuffer to share
  // No column storage in a game using only plain JS. A published mask never changes identity.
  const maskWords = [];
  const ensureWord = k => maskWords[k] ??= new Int32Array(new Mem(capacity * 4));
  const bornThisTick = []; // ids spawned since the last step started: their NEW bit is cleared when the next step starts
  let free;
  let freeN = 0;
  let highWater = 0;
  let entityCount = 0;
  // Slot identity, reuse order and snapshot highWater stay stable. Execution only needs the occupied prefix.
  // In a very sparse JS world, share one ascending index across all systems. No index for ordinary dense worlds.
  let scanEnd = 0, occupied = null, liveIds = null, liveDirty = false;

  function liveSlots(mask) {
    if (scanEnd < AUTO_SMALL || entityCount * 6 >= scanEnd) return null;
    if (!occupied) {
      occupied = new Uint32Array(Math.ceil(capacity / 32));
      for (let id = 0; id < scanEnd; id++) if (mask[id] & ALIVE) occupied[id >>> 5] |= 1 << (id & 31);
      liveDirty = true;
    }
    if (!liveDirty) return liveIds;
    if (!liveIds || liveIds.length < entityCount) liveIds = new Uint32Array(Math.max(32, entityCount * 2));
    let n = 0;
    for (let j = 0; j * 32 < scanEnd; j++) {
      let bits = occupied[j];
      while (bits) {
        liveIds[n++] = j * 32 + 31 - Math.clz32(bits & -bits);
        bits &= bits - 1;
      }
    }
    liveDirty = false;
    return liveIds;
  }

  const host = { time: { tick: 0 }, _hookErrors: new Set(), events: { emit() {} } };
  const readTick = () => (time ? time.tick : host.time.tick);
  const commits = new Commits(host);

  let systems = [];
  let ordered = [];
  let nextReg = 0;
  let edit = null;
  let gpu = null;
  const maskGpuNodes = [];   // [k] = GPU copy of mask word k, made when a GPU system first reads that word
  let maskDirty = false;
  let dispatchId = 0, pendingDispatch = null;
  let readbackCount = 0;
  let dataEpoch = 0;
  let disposed = false;

  // Resource failures must not stop other releases or interrupt restoration of data and handles.
  function releaseResource(release) {
    try { release(); } catch (error) { warnOnce(coded('data-world', `Data system resource release failed: ${error?.message ?? error}. Check the compiler and device cleanup callbacks.`)); }
  }

  function freeSystem(s) {
    s.removed = true;
    if (s.compileJob) releaseResource(() => s.compileJob.cancel());
    s.compileJob = null;
    if (s.nativeHandle !== null) {
      releaseResource(() => native.unload(s.nativeHandle));
      s.nativeHandle = null;
    }
    if (s.gpuState) {
      releaseResource(() => s.gpuState.computeNode.dispose());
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
    const { used, written } = s.access;
    checkComputeStorage(s.name, { columns: used.size, maskWords: 1 + s.high.length }, gpu.renderer);
    const bound = s.colSpecs.filter(c => used.has(c.varName));
    const state = buildTslCompute(s.name, s.ir, bound, getMaskGpuNode(), gpuColumn, gpu.tsl, s.paramNames, s.high.map(h => ({ node: getMaskGpuNode(h.word), req: h.req })));
    state.outputs = bound.filter(c => written.has(c.varName));
    state.inputs = [...new Set([...s.reads, ...s.stores])].map(name => components.get(name));
    state.stores = [...s.stores].map(name => components.get(name));
    return state;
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

  // Share the physical copies only while they refer to the same GPU writes.
  // A renderer that may fill the destination later must not hold a live
  // column across a restore, another dispatch, or the end of this world.
  function readColumns(comp) {
    const { renderer, readbackWritesNow } = gpu;
    const staged = [], reads = [];
    for (const field of comp.gpuWrites) {
      const arr = comp.columns[field], bytes = highWater * arr.BYTES_PER_ELEMENT;
      const dest = readbackWritesNow?.(renderer) ? arr.buffer : new ArrayBuffer(bytes);
      if (dest !== arr.buffer) staged.push([arr, dest]);
      readbackCount++;
      try { reads.push(renderer.getArrayBufferAsync(comp.gpuNodes[field].value, dest, 0, bytes)); }
      catch (error) { reads.push(Promise.reject(error)); break; }
    }
    const pending = Promise.all(reads).then(() => {
      if (comp.readback !== pending) return;
      comp.readback = null;
      for (const [arr, data] of staged) new Uint8Array(arr.buffer, 0, data.byteLength).set(new Uint8Array(data));
      comp.where = 'cpu';
    }, error => {
      if (comp.readback === pending) comp.readback = null;
      throw error;
    });
    return comp.readback = pending;
  }

  // Block access to queued outputs until their dispatch is accepted.
  function gpuOwned(comp) {
    return comp.where === 'gpu' || pendingDispatch?.writes.has(comp);
  }

  async function sync(...compNames) {
    const targets = compNames.length > 0 ? new Set(compNames) : null;
    if (targets) for (const name of targets) {
      if (!components.has(name)) throw codedError('data-world', `world.sync: unknown component '${name}'`);
    }
    if (pendingDispatch && (!targets || compNames.some(name => pendingDispatch.writes.has(components.get(name))))) {
      const epoch = dataEpoch;
      await pendingDispatch.accepted;
      if (epoch !== dataEpoch) return;
    }
    const promises = [];
    for (const name of targets ?? components.keys()) {
      const comp = components.get(name);
      if (comp.where !== 'gpu') continue;
      requireGpu('world.sync');
      if (highWater && comp.gpuWrites.size) promises.push(comp.readback ?? readColumns(comp));
      else comp.where = 'cpu';
    }
    if (promises.length > 0) await Promise.all(promises);
  }

  // Installers can write through existing typed array references before defining a component.
  // Copy the used prefix once at entry, preserving slot order, birth flags and array identity.
  function checkpointData() {
    const end = highWater, count = entityCount, scan = scanEnd, tick = readTick();
    const slots = freeN ? free.slice(0, freeN) : null;
    const masks = maskWords.map(w => w.slice(0, end)), values = new Map();
    for (const comp of components.values()) {
      if (gpuOwned(comp)) throw codedError('data-world-gpu', 'Sync data before editing systems');
      for (const arr of Object.values(comp.columns)) values.set(arr, arr.slice(0, end));
    }
    return () => {
      for (const [arr, data] of values) arr.set(data);
      for (let i = 0; i < maskWords.length; i++) {
        const word = maskWords[i];
        word.fill(0, 0, Math.max(end, highWater));
        if (masks[i]) word.set(masks[i]);
      }
      for (const comp of components.values()) comp.where = 'cpu';
      highWater = end; scanEnd = scan; entityCount = count;
      occupied = liveIds = null;
      freeN = slots?.length ?? 0;
      if (slots) free.set(slots);
      bornThisTick.length = 0;
      // NEW already records the live births. Rebuild this index only on abort.
      for (let id = 0; id < end; id++) if (masks[0][id] & NEW) bornThisTick.push(id);
      if (!time) host.time.tick = tick;
      maskDirty = true;
    };
  }

  function editSystems(install) {
    if (disposed || edit) throw codedError('data-world', 'Cannot edit a closed or already changing data world');
    const previous = systems, order = ordered;
    const tx = { original: new Map(), retired: new Map(), firstReg: nextReg, restore: checkpointData() };
    edit = tx;
    systems = previous.slice();
    try {
      install(tx.retired);
    } catch (err) {
      for (const s of systems) if (s.reg >= tx.firstReg) freeSystem(s);
      systems = previous;
      ordered = order;
      for (const [name, old] of tx.original) {
        const comp = components.get(name);
        for (const [key, node] of Object.entries(comp.gpuNodes)) {
          if (node !== old?.nodes[key]) releaseResource(() => node.value.dispose());
        }
        if (old) {
          comp.schema = old.schema;
          comp.columns = old.cols;
          comp.gpuNodes = old.nodes;
          Object.defineProperty(columns, name, old.descriptor);
        } else {
          components.delete(name);
          delete columns[name];
        }
      }
      tx.restore();
      throw err;
    } finally { edit = null; }
    for (const s of tx.retired.values()) freeSystem(s);
    return tx.original.size > 0;
  }

  const define = {
    component(name, schema) {
      const existing = components.get(name);
      if (existing) {
        const prevKeys = Object.keys(existing.schema);
        const nextKeys = Object.keys(schema);
        if (prevKeys.length === nextKeys.length && prevKeys.every(k => existing.schema[k] === schema[k])) return;
        if (!edit) throw codedError('schema-changed', `component '${name}' schema changed`);
        for (const field of prevKeys) {
          if (Object.hasOwn(schema, field) && schema[field] === existing.schema[field]) continue;
          // Undo a newly added empty column. A live value, retained reader or
          // different storage type needs an explicit migration in project code.
          const used = systems.some(s => s.readSet.has(name) || s.writeSet.has(name));
          if (Object.hasOwn(schema, field) || used || existing.gpuNodes[field] ||
              existing.columns[field].subarray(0, highWater).some((v, i) => v !== 0 && (maskWords[existing.word][i] & existing.bit))) {
            throw codedError('schema-changed', `Cannot replace live column '${name}.${field}'. Keep its type and values or migrate explicitly before restarting.`);
          }
        }
      }
      const { word, bit } = existing ?? maskPlace(components.size);
      ensureWord(word);
      const cols = Object.create(null);
      for (const [field, type] of Object.entries(schema)) {
        if (!Object.hasOwn(TYPES, type)) throw codedError('data-world', `component '${name}.${field}': unknown column type '${type}'`);
        const Ctor = TYPES[type];
        cols[field] = existing?.columns[field] ?? new Ctor(new Mem(capacity * Ctor.BYTES_PER_ELEMENT));
      }
      if (edit) {
        if (edit.original.has(name)) throw codedError('schema-changed', `Inconsistent definitions of '${name}' in one edit`);
        edit.original.set(name, existing && { schema: existing.schema, cols: existing.columns,
          nodes: { ...existing.gpuNodes }, descriptor: Object.getOwnPropertyDescriptor(columns, name) });
      }
      const comp = existing ?? { name, word, bit, gpuNodes: Object.create(null), gpuWrites: new Set(), where: 'cpu' };
      comp.schema = { ...schema };
      comp.columns = cols;
      components.set(name, comp);
      const pubCols = Object.create(null);
      for (const field of Object.keys(schema)) {
        Object.defineProperty(pubCols, field, {
          enumerable: true,
          get() {
            if (gpuOwned(comp)) {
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
          if (gpuOwned(comp)) {
            throw codedError('data-world-gpu', `world.columns.${name}: data is latest on GPU; call await world.sync('${name}') first`);
          }
          comp.where = 'cpu';
          return pubCols;
        },
      });
    },
  };

  function spawn(init = {}) {
    const entries = Object.entries(init);
    for (const [compName, values] of entries) {
      const comp = components.get(compName);
      if (!comp) throw codedError('data-world', `world.spawn: unknown component '${compName}'`);
      if (!values || typeof values !== 'object') throw codedError('data-world', `world.spawn: '${compName}' needs a field object`);
      if (gpuOwned(comp)) {
        throw codedError('data-world-gpu', `world.spawn: component '${compName}' is latest on GPU; call await world.sync('${compName}') first`);
      }
    }
    if (freeN === 0 && highWater >= capacity) {
      throw codedError('world-full', `world.spawn: the world is full (capacity ${capacity}); create it with a larger createWorld({ capacity }), or despawn first`);
    }
    const mask = ensureWord(0);
    // Finish all fallible field conversions before publishing or consuming the slot.
    const id = freeN > 0 ? free[freeN - 1] : highWater;
    for (const [compName, values] of entries) {
      const comp = components.get(compName);
      for (const [field, arr] of Object.entries(comp.columns)) {
        arr[id] = values[field] ?? 0;
      }
      comp.where = 'cpu';
    }
    for (const [name] of entries) {
      const comp = components.get(name);
      maskWords[comp.word][id] |= comp.bit;
    }
    mask[id] |= ALIVE | NEW;
    if (freeN) freeN--; else highWater++;
    if (id >= scanEnd) scanEnd = id + 1;
    if (occupied) { occupied[id >>> 5] |= 1 << (id & 31); liveDirty = true; }
    bornThisTick.push(id);
    maskDirty = true;
    entityCount++;
    return id;
  }

  function despawn(id) {
    if (!(maskWords[0]?.[id] & ALIVE)) return;
    for (const w of maskWords) w[id] = 0;
    maskDirty = true;
    (free ??= new Int32Array(capacity))[freeN++] = id;
    entityCount--;
    if (occupied) { occupied[id >>> 5] &= ~(1 << (id & 31)); liveDirty = true; }
  }

  function loadNativeInto(entry, dllPath) {
    entry.nativeHandle = native.load(dllPath);
    entry.nativeReason = null;
  }

  function system(name, { reads = [], writes = [], target: requested, params: paramDefaults = {}, helpers = {}, rows = false, skip = null }, fn) {
    let sysTarget = requested === undefined ? worldTarget : requested;
    const cpuOnly = !autoGpu && requested === undefined && sysTarget === 'auto';
    if (!['js', 'auto', 'native', 'gpu'].includes(sysTarget)) throw codedError('data-world', `system '${name}': unknown target '${sysTarget}'`);
    const writeSet = new Set(writes);
    const readSet = new Set(reads);
    const compNames = [...writes, ...reads.filter(r => !writeSet.has(r))];
    let reqMask = ALIVE;
    ensureWord(0);
    const highReq = new Map();   // mask word (1+) -> the bits this system needs in it
    for (const c of compNames) {
      const comp = components.get(c);
      if (!comp) throw codedError('data-world', `system '${name}': unknown component '${c}'`);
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
      const runSparse = (m, req, n, dt, _p, _seed, _tick, ids) => {
        const need = req | NEW;
        for (let k = 0; k < n; k++) {
          const i = ids[k];
          if ((m[i] & need) === req && (!high.length || high.every(h => (h.arr[i] & h.req) === h.req))) call(i, dt);
        }
      };
      compiled = { runJs: runRows, runSparse, colArrays: [], colSpecs: [], ir: null, nativeReason: 'a rows system runs on js only' };
    } else {
      if (!compile) {
        throw codedError('compile-missing', `system '${name}': this world has no compiler. Pass createWorld({ compile }) with compileSystem from core/data/compile.js, or register the system with rows: true`);
      }
      compiled = compile(fn, compNames, components, { paramNames, helpers, high });
      // the native source is printed from the same IR the js loop came from; no native target = no candidate
      if (compiled.ir && native && (sysTarget === 'native' || sysTarget === 'auto') && !(cpuOnly && capacity < AUTO_SMALL)) {
        try {
          if (typeof native === 'function') native = native();
          if (cpuOnly && !native.preservesJs?.(compiled.ir, compiled.colSpecs)) {
            compiled.nativeReason = 'default CPU selection requires JS precision';
          } else compiled.cpp = native.print(compiled.ir, compiled.colSpecs, paramNames, high.length);
        } catch (err) {
          if (sysTarget !== 'auto') throw err;
          compiled.nativeReason = err.message;
        }
      }
      if (!native && !compiled.nativeReason) compiled.nativeReason = 'no native target (createWorld({ native }) was not given)';
    }
    const access = compiled.ir ? usedColumns(compiled.ir) : null;
    // Keep declared scheduling order, but both backends must publish actual
    // IR stores even when a system declared that component in reads only.
    const stores = new Set(writes);
    if (access) for (const col of compiled.colSpecs) {
      if (access.written.has(col.varName)) stores.add(col.compName);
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
      runSparse: compiled.runSparse,
      trialJs: compiled.trialJs,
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
      access,
      stores,
      cpuOnly,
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
    if (sysTarget === 'auto' && compiled.cpp && native.isCollecting()) {
      try { native.compileSync(compiled.cpp); }
      catch (error) {
        if (!cpuOnly) throw error;
        entry.cpp = null;
        entry.nativeReason = error.message;
      }
    }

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
    } else if (sysTarget === 'js' && !rows) {
      entry.nativeReason = null;
    }

    const next = [...systems, entry];
    try { ordered = scheduleSystems(next, name); }
    catch (err) { freeSystem(entry); throw err; }
    systems = next;

    // Runtime-changeable params: writing one only changes the Float64Array every target reads each tick (no recompile).
    const params = {};
    paramNames.forEach((n, i) => {
      Object.defineProperty(params, n, { enumerable: true, get: () => paramValues[i], set: v => { paramValues[i] = v; } });
    });
    Object.preventExtensions(params);

    const handle = {
      name,
      ready,
      params,
      remove() {
        const idx = systems.indexOf(entry);
        if (idx === -1) return;
        if (edit && entry.reg < edit.firstReg) edit.retired.set(handle, entry);
        else freeSystem(entry);
        systems.splice(idx, 1);
        ordered = scheduleSystems(systems, name);
      },
    };
    return handle;
  }

  function prepareGpuSystem(s, dt) {
    const gs = s.gpuState;
    for (const comp of gs.inputs) {
      if (comp.where === 'cpu' && comp.uploadId !== dispatchId) {
        for (const node of Object.values(comp.gpuNodes)) node.value.needsUpdate = true;
        comp.uploadId = dispatchId;
      }
    }
    gs.uReq.value = s.reqMask;
    gs.uDt.value = dt;
    gs.uSeed.value = worldSeed;
    gs.uTick.value = readTick();
    s.paramValues.forEach((v, i) => { if (gs.uParams[i]) gs.uParams[i].value = v; });
    gs.computeNode.count = scanEnd;
  }

  // Recording can fail before any of this batch's writes reach the renderer.
  // Only accepted work can supersede a CPU restore or an outstanding readback.
  function publishGpuBatch(states) {
    for (const gs of states) {
      for (const comp of gs.inputs) if (comp.where === 'cpu') comp.where = 'both';
      for (const comp of gs.stores) {
        if (comp.where !== 'gpu') comp.gpuWrites.clear();
        comp.readback = null;
        comp.where = 'gpu';
      }
      for (const c of gs.outputs) components.get(c.compName).gpuWrites.add(c.field);
    }
  }

  // Three can defer compute until renderer initialization. Only that path
  // needs an in-flight record. sync waits for acceptance, a queued step also
  // waits for the consumers that follow this batch in the current tick.
  function awaitGpuBatch(result, states, epoch, resume) {
    const writes = new Set();
    for (const gs of states) for (const comp of gs.stores) writes.add(comp);
    const pending = pendingDispatch = { writes, accepted: null, done: null };
    pending.accepted = Promise.resolve(result).then(() => {
      if (epoch !== dataEpoch) return;
      pendingDispatch = null;
      publishGpuBatch(states);
    }, error => {
      if (epoch === dataEpoch) { pendingDispatch = null; maskDirty = true; }
      throw error;
    });
    pending.done = pending.accepted.then(() => epoch === dataEpoch ? resume() : undefined);
    return pending.done;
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
    const n = entityCount;
    a.started = true; a.pinned = false; a.n = n; a.evals++;
    a.hold = s.target; a.cur = null; a.results = {}; a.excluded = {}; a.queue = [];
    if (n < AUTO_SMALL) return pin(s, 'js', `${n} entities < ${AUTO_SMALL}: native/GPU dispatch overhead exceeds the work, not measured`);
    // js is timed last: it is the likeliest to be far slower on big worlds, and a trial that is clearly worse is cut short (see recordSample)
    if (!s.cpp) a.excluded.native = s.nativeReason || 'not compilable';
    else { ensureNativeCompile(s); a.queue.push('native'); }
    if (s.cpuOnly) a.excluded.gpu = 'default CPU selection keeps columns synchronously readable';
    else if (!gpu) a.excluded.gpu = 'no GPU context';
    else if (!s.ir) a.excluded.gpu = s.nativeReason || 'not compilable';
    else a.queue.push('gpu');
    if (s.cpuOnly && !a.queue.length) return pin(s, 'js', a.excluded.native);
    // With many rows, establish a fast baseline before risking a full CPU trial.
    if (n >= 65536 && a.queue.includes('gpu')) a.queue.reverse();
    a.queue.push('js');
  }

  function pin(s, target, reason) {
    const a = s.auto;
    s.target = target; a.pinned = true; a.cur = null; a.reason = reason;
  }

  const score = (r, c) => r.msPerTick + (c === 'gpu' ? r.compileMs / AUTO_AMORT_TICKS : 0);

  // Compare only pure numeric kernels, never callbacks. Screen obvious CPU losses on private copies.
  // The selected target still advances every live slot exactly once on this tick.
  function screenCpu(s, dt, runNative) {
    const a = s.auto;
    const candidate = a.cur;
    const best = a.results[a.hold];
    if (!best || !s.trialJs || entityCount < 65536 || scanEnd > entityCount * 2) return false;
    const n = candidate === 'js' ? AUTO_SMALL : 8 * AUTO_SMALL;
    const src = candidate === 'js' ? s.colArrays : s.nativeCols;
    const cols = src.map(arr => arr.slice(0, n));
    const run = candidate === 'js' ? s.trialJs : () => runNative(s, cols, n);
    let fastest = Infinity;
    for (let pass = 0; pass < 3; pass++) {
      if (pass) for (let j = 0; j < src.length; j++) cols[j].set(src[j].subarray(0, n));
      const t = performance.now(); // measure
      run(cols, maskWords[0], s.reqMask, n, dt, s.paramValues, worldSeed, readTick());
      fastest = Math.min(fastest, performance.now() - t); // measure
      if (fastest * entityCount / n < Math.max(2 * AUTO_CUT_MS, 5 * score(best, a.hold))) return false;
      if (fastest > AUTO_CUT_MS) break;
    }
    a.excluded[candidate] = `screened on ${n} scratch slots (${fastest.toFixed(3)}ms), full trial skipped`;
    a.cur = a.t0 = null;
    s.target = a.hold;
    return true;
  }

  function finalizeEval(s) {
    const a = s.auto;
    // Native compiles on a background thread and never delays a frame, so only its run time scores; a GPU pipeline is built on the frame thread, so its compile time is amortized.
    const js = a.results.js ? score(a.results.js, 'js') : Infinity;
    let best = 'js', bestScore = js;
    for (const [c, r] of Object.entries(a.results)) {
      if (c !== 'js' && score(r, c) < js * AUTO_MIN_GAIN && score(r, c) < bestScore) { best = c; bestScore = score(r, c); }
    }
    const fmt = Object.entries(a.results).map(([c, r]) => `${c} ${r.msPerTick.toFixed(3)}ms/tick (+${r.compileMs.toFixed(0)}ms compile)`).join(', ');
    pin(s, best, `${a.n} entities, median of up to ${AUTO_TRIAL_TICKS - 1} ticks: ${fmt}`);
  }

  // Called at the top of each step: decides which target this system runs on this tick (a candidate being timed, else the pin).
  function autoPick(s) {
    const a = s.auto;
    const small = entityCount < AUTO_SMALL;
    if (a.pinned && (small && a.n < AUTO_SMALL || !small && a.n >= AUTO_SMALL &&
        entityCount <= a.n * AUTO_REEVAL && entityCount * AUTO_REEVAL >= a.n)) return s.target;
    if (a.pinned || !a.started || small) startEval(s);
    while (!a.pinned && a.cur === null) {
      if (a.queue.length === 0) { finalizeEval(s); break; }
      const c = a.queue[0];
      if (c === 'native' && s.nativeHandle === null) {
        if (s.pendingDllPath) {
          const p = s.pendingDllPath;
          s.pendingDllPath = null;
          try { loadNativeInto(s, p); }
          catch (err) { a.nativeFailed = s.nativeReason = err.message; continue; }
        }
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
    // Exclude warm-up. A single unusually fast or stalled tick should not select the backend.
    const trials = (a.samples.length > 1 ? a.samples.slice(1) : a.samples).sort((l, r) => l - r);
    const median = trials[Math.floor(trials.length / 2)];
    let compileMs = 0;
    if (a.cur === 'native') compileMs = a.nativeMs;
    else if (a.cur === 'gpu') compileMs = Math.max(0, a.samples[0] - median);
    a.results[a.cur] = { msPerTick: median, compileMs };
    if (!a.results[a.hold] || score(a.results[a.cur], a.cur) < score(a.results[a.hold], a.hold)) a.hold = a.cur;
    a.cur = null;
  }

  // A CPU writer takes ownership of the entire component. Only pure IR
  // readers can prove that no live GPU output is consumed. Row callbacks
  // and unrestricted JS may inspect any declared field.
  function needsReadback(s, name) {
    const c = components.get(name);
    if (c.where !== 'gpu') return false;
    if (s.stores.has(name) || !s.access) return true;
    return s.colSpecs.some(col => col.compName === name && s.access.used.has(col.varName) && c.gpuWrites.has(col.field));
  }

  // A required readback also fences the timed dispatch. Avoid a separate
  // mask read and leave unrelated results available for later GPU consumers.
  async function finishGpuTrial(s, t0, epoch) {
    const required = [...s.stores].filter(c => ordered.some(t => t !== s && t.target !== 'gpu' &&
      (t.readSet.has(c) || t.writeSet.has(c)) && needsReadback(t, c)));
    if (required.some(c => components.get(c).gpuWrites.size)) await sync(...required);
    else {
      readbackCount++;
      await gpu.renderer.getArrayBufferAsync(getMaskGpuNode().value, new ArrayBuffer(4), 0, 4);
    }
    if (disposed || s.removed || epoch !== dataEpoch) return;
    recordSample(s, performance.now() - t0); // measure
  }

  function step(dt = 1 / tickRate) {
    if (disposed || (time && !ordered.length && !bornThisTick.length)) return undefined;
    if (pendingDispatch) {
      const generation = dataEpoch;
      return pendingDispatch.done.then(() => generation === dataEpoch ? step(dt) : undefined);
    }
    // Registration replaces the schedule and removal marks its old entries.
    // An async readback must resume this tick, even if reset installed a new scene.
    const scheduled = ordered, epoch = dataEpoch;
    const mask = maskWords[0];
    // Entities born since the last step become runnable now; the ones this step spawns stay NEW until the next step starts.
    if (bornThisTick.length > 0) {
      for (const id of bornThisTick) mask[id] &= ~NEW;
      bornThisTick.length = 0;
      maskDirty = true;
    }
    if (!entityCount) scanEnd = 0;
    while (scanEnd && !(mask[scanEnd - 1] & ALIVE)) scanEnd--;
    const count = entityCount;
    const ids = scheduled.some(s => s.runSparse && (s.target === 'js' || s.auto)) ? liveSlots(mask) : null;
    // Route system execution through Commits so results land at the tick boundary.
    let stepPromise;
    for (const s of scheduled) if (s.auto) s.target = autoPick(s);
    // Resolve at most once per synchronous portion of a step. Explicit
    // targets, small calls and ordinary worlds keep the nine-argument ABI.
    let limit;
    function runNative(s, cols, n) {
      if (s.cpuOnly && n >= 4096 && dataWorkerLimit) {
        if (limit === undefined) limit = dataWorkerLimit() ?? null;
        if (limit !== null) return native.exec(s.nativeHandle, cols, mask, s.reqMask, n, dt, s.paramValues, worldSeed, readTick(), 0, limit);
      }
      return native.exec(s.nativeHandle, cols, mask, s.reqMask, n, dt, s.paramValues, worldSeed, readTick());
    }
    function runFrom(startIdx) {
      // A restore keeps the same system objects but replaces their data.
      if (disposed || epoch !== dataEpoch) return undefined;
      limit = undefined;
      let i = startIdx;
      while (i < scheduled.length) {
        const s = scheduled[i];
        if (s.removed) { i++; continue; }
        if (s.target === 'gpu') {
          const batch = [], states = [];
          dispatchId++;
          let trial = null;
          const t0 = performance.now(); // measure
          while (i < scheduled.length && scheduled[i].target === 'gpu') {
            const g = scheduled[i];
            if (g.removed) { i++; continue; }
            if (g.auto?.cur && batch.length > 0) break; // a system being timed runs alone so its cost is its own
            if (scanEnd > 0) {
              prepareGpuSystem(g, dt);
              batch.push(g.gpuState.computeNode);
              states.push(g.gpuState);
            }
            i++;
            if (g.auto?.cur) { trial = g; break; }
          }
          if (batch.length > 0) {
            if (maskDirty) {
              for (const node of maskGpuNodes) if (node) node.value.needsUpdate = true;
              maskDirty = false;
            }
            let result;
            try { result = submitGpu(gpu.renderer, batch.length === 1 ? batch[0] : batch); }
            catch (error) { maskDirty = true; throw error; }
            if (epoch !== dataEpoch) return undefined;
            if (result && typeof result.then === 'function') {
              return awaitGpuBatch(result, states, epoch, () =>
                trial ? finishGpuTrial(trial, t0, epoch).then(() => runFrom(i)) : runFrom(i));
            }
            publishGpuBatch(states);
            if (trial) return finishGpuTrial(trial, t0, epoch).then(() => runFrom(i));
          }
          continue;
        }
        if (s.auto?.cur && s.auto.t0 === null) s.auto.t0 = performance.now(); // measure: includes any GPU->CPU sync this candidate causes
        const needSync = [];
        for (const c of s.reads) if (needsReadback(s, c)) needSync.push(c);
        for (const c of s.writes) if (!s.readSet.has(c) && needsReadback(s, c)) needSync.push(c);
        if (needSync.length > 0) {
          return sync(...needSync).then(() => runFrom(i));
        }
        if (s.auto?.cur && !s.auto.samples.length && screenCpu(s, dt, runNative)) continue;
        if (s.target === 'native') {
          runNative(s, s.nativeCols, scanEnd);
        } else if (ids && s.runSparse) {
          s.runSparse(mask, s.reqMask, count, dt, s.paramValues, worldSeed, readTick(), ids);
        } else {
          s.runJs(mask, s.reqMask, scanEnd, dt, s.paramValues, worldSeed, readTick());
        }
        for (const c of s.stores) components.get(c).where = 'cpu';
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
    dataEpoch++;
    pendingDispatch = null;
    disposed = true;
    for (const s of systems) freeSystem(s);
    for (const node of maskGpuNodes) if (node) releaseResource(() => node.value.dispose());
    maskGpuNodes.length = 0;
    for (const comp of components.values()) {
      for (const node of Object.values(comp.gpuNodes)) releaseResource(() => node.value.dispose());
      comp.gpuNodes = Object.create(null);
      comp.readback = null;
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
    if (pendingDispatch?.writes.size) return true;
    for (const c of components.values()) if (c.where === 'gpu') return true;
    return false;
  }

  function snapshot() {
    for (const [name, comp] of components) {
      if (gpuOwned(comp)) throw codedError('data-world-gpu', `world.snapshot() while ${name} is newest on the GPU; await world.sync('${name}') first`);
    }
    const entities = [];
    for (let id = 0; id < highWater; id++) {
      const m = maskWords[0][id];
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
    dataEpoch++;
    pendingDispatch = null;
    for (const s of ordered) if (s.auto) s.auto.t0 = null;
    if (!time && Number.isInteger(snap.tick)) host.time.tick = snap.tick;
    for (const w of maskWords) w.fill(0);
    bornThisTick.length = 0;
    freeN = 0;
    scanEnd = highWater = snap.highWater || 0;
    occupied = liveIds = null;
    entityCount = 0;
    const mask = highWater || snap.entities?.length ? ensureWord(0) : null;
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
    scanEnd = highWater;
    for (let id = 0; id < highWater; id++) {
      if (!aliveIds.has(id)) (free ??= new Int32Array(capacity))[freeN++] = id;
    }
    for (const comp of components.values()) {
      comp.readback = null;
      comp.where = 'cpu'; // CPU now newest: re-upload before next GPU system
    }
    maskDirty = true;
  }

  function reset() {
    if (edit) throw codedError('data-world', 'Cannot reset the world from a system replacement');
    dispose();
    disposed = false;   // reset keeps the world reusable for a new scene
    systems = [];
    ordered = [];
    components.clear();
    for (const k of Object.keys(columns)) delete columns[k];
    for (const w of maskWords) w.fill(0);
    bornThisTick.length = 0;
    freeN = 0;
    scanEnd = highWater = 0;
    occupied = liveIds = null;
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

  const world = { define, spawn, despawn, system, step, skip, sync, hasGpuColumns, gpuColumn, dispose, describe, setGpu, get evaluating() { return evaluating(); }, columns, commits, snapshot, restore, reset, get mask() { return ensureWord(0); }, get capacity() { return capacity; }, get highWater() { return highWater; }, get count() { return entityCount; } };
  // The host hook is private. Keep it out of object spreads and inferred
  // declarations of public consumers such as Swarm.
  Object.defineProperty(world, EDIT_SYSTEMS, { value: editSystems });
  return world;
}
