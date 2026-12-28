// Zero-dependency TypedArray 3D Wave Function Collapse (WFC) solver and Three.js scene builder.
// Supports Y-axis rotation symmetry expansion, symmetric and asymmetric (_f) sockets,
// multi-word Uint32Array bitsets (up to 256 states), deterministic Shannon entropy collapse,
// bounded snapshot backtracking, boundary/pin constraints, and grounded scene instantiation.
import * as THREE from 'three/webgpu';
import { archSeed, boundInt, createArchRng, groundGroupAtY } from './common.js';

// Direction ordering: 0:+X (px), 1:-X (nx), 2:+Y (py), 3:-Y (ny), 4:+Z (pz), 5:-Z (nz).
const DIR_NAMES = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];
const OPP_DIR = new Int32Array([1, 0, 3, 2, 5, 4]);
const DX = new Int32Array([1, -1, 0, 0, 0, 0]);
const DY = new Int32Array([0, 0, 1, -1, 0, 0]);
const DZ = new Int32Array([0, 0, 0, 0, 1, -1]);

const MAX_STATES = 256;
const MAX_AXIS = 128;
const MAX_CELLS = 32768;
const MAX_STACK_BYTES = 8 * 1024 * 1024;

/** Rotate a vertical directional socket ending with `_r0`..`_r3` by `steps` quarter-turns. */
function rotateVerticalSocket(socket, steps) {
  const m = /^(.*)_r([0-3])$/.exec(socket);
  if (!m) return socket;
  return `${m[1]}_r${(Number(m[2]) + steps) & 3}`;
}

/**
 * Rotate [px, nx, py, ny, pz, nz] by `rot` quarter-turns (+90 deg * rot around +Y,
 * matching Three.js `object.rotation.y = rot * Math.PI / 2`).
 */
function rotateSocketsY(sockets, rot) {
  let [px, nx, py, ny, pz, nz] = sockets;
  const r = ((rot % 4) + 4) % 4;
  for (let i = 0; i < r; i++) {
    // Rotating +90 deg around +Y maps local +X -> -Z, -Z -> -X, -X -> +Z, +Z -> +X.
    // Therefore world faces receive: px <- pz, nz <- px, nx <- nz, pz <- nx.
    const nextPx = pz;
    const nextNz = px;
    const nextNx = nz;
    const nextPz = nx;
    px = nextPx;
    nx = nextNx;
    pz = nextPz;
    nz = nextNz;
  }
  return [px, nx, rotateVerticalSocket(py, r), rotateVerticalSocket(ny, r), pz, nz];
}

function normalizeSockets(raw, tileId) {
  let arr;
  if (Array.isArray(raw)) {
    if (raw.length !== 6) {
      throw new RangeError(`createWfcTileset: tile "${tileId}" sockets array must have 6 entries [px, nx, py, ny, pz, nz]`);
    }
    arr = raw.map(s => String(s));
  } else if (raw && typeof raw === 'object') {
    arr = DIR_NAMES.map(k => {
      if (raw[k] === undefined || raw[k] === null) {
        throw new RangeError(`createWfcTileset: tile "${tileId}" is missing socket "${k}"`);
      }
      return String(raw[k]);
    });
  } else {
    throw new TypeError(`createWfcTileset: tile "${tileId}" must define sockets as a 6-element array or { px, nx, py, ny, pz, nz }`);
  }
  return arr;
}

function normalizeRotations(rotSpec) {
  if (rotSpec === false || rotSpec === 'none') return [0];
  if (rotSpec === undefined || rotSpec === null || rotSpec === true || rotSpec === 'auto') {
    return [0, 1, 2, 3];
  }
  if (Array.isArray(rotSpec)) {
    const out = [];
    for (const r of rotSpec) {
      const ri = Math.trunc(Number(r));
      if (!Number.isFinite(ri)) continue;
      const mod = ((ri % 4) + 4) % 4;
      if (!out.includes(mod)) out.push(mod);
    }
    return out.length > 0 ? out : [0];
  }
  return [0, 1, 2, 3];
}

/** Count set bits in a 32-bit unsigned integer (SWAR popcount). */
function popcnt32(v) {
  let x = v >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

/** Index of lowest set bit in a non-zero 32-bit unsigned integer. */
function ctz32(v) {
  return 31 - Math.clz32((v & -v) >>> 0);
}

/**
 * Build a compact 3D WFC tileset with automatic Y-axis rotation expansion, deduplication,
 * and precomputed multi-word Uint32Array adjacency bitmasks (supports up to 256 states).
 *
 * @param {Array<{ id: string, sockets: string[] | Record<string, string>, weight?: number, rotations?: boolean | 'auto' | 'none' | number[], meta?: any }>} tileDefs
 * @param {{ compatible?: Array<[string, string]> | ((a: string, b: string, dir: number) => boolean) }} [opts]
 */
export function createWfcTileset(tileDefs, opts = {}) {
  if (!Array.isArray(tileDefs) || tileDefs.length === 0) {
    throw new TypeError('createWfcTileset: tileDefs must be a non-empty array');
  }
  const cfg = opts && typeof opts === 'object' ? opts : {};

  // Build explicit compatibility lookup if provided.
  const explicitPairs = new Set();
  const customPred = typeof cfg.compatible === 'function' ? cfg.compatible : null;
  if (Array.isArray(cfg.compatible)) {
    for (const pair of cfg.compatible) {
      if (Array.isArray(pair) && pair.length >= 2) {
        const a = String(pair[0]);
        const b = String(pair[1]);
        explicitPairs.add(`${a}\u0000${b}`);
        explicitPairs.add(`${b}\u0000${a}`);
      }
    }
  }

  // Expand Y-axis rotations and deduplicate identical socket signatures per tile id.
  const states = [];
  const asymmetricBases = new Set();

  for (let i = 0; i < tileDefs.length; i++) {
    const def = tileDefs[i];
    if (!def || typeof def !== 'object' || typeof def.id !== 'string' || def.id.length === 0) {
      throw new TypeError(`createWfcTileset: tile definition at index ${i} must have a non-empty string id`);
    }
    const baseSockets = normalizeSockets(def.sockets, def.id);
    const rawWeight = def.weight === undefined ? 1 : Number(def.weight);
    const baseWeight = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 1;
    const rots = normalizeRotations(def.rotations);

    const seenSig = new Set();
    const variants = [];
    for (const rot of rots) {
      const rotated = rotateSocketsY(baseSockets, rot);
      const sig = rotated.join('\u0001');
      if (seenSig.has(sig)) continue;
      seenSig.add(sig);
      variants.push({ rot, sockets: rotated });
    }

    const perWeight = baseWeight / variants.length;
    for (const v of variants) {
      if (states.length >= MAX_STATES) {
        throw new RangeError(`createWfcTileset: expanded state count exceeds limit of ${MAX_STATES}`);
      }
      for (const s of v.sockets) {
        if (s.endsWith('_f')) asymmetricBases.add(s.slice(0, -2));
      }
      states.push({
        index: states.length,
        id: def.id,
        rotation: v.rot,
        weight: perWeight,
        sockets: v.sockets,
        meta: def.meta ?? null,
      });
    }
  }

  const stateCount = states.length;
  const words = Math.ceil(stateCount / 32);

  function socketsMatch(a, b, dir) {
    if (customPred && customPred(a, b, dir)) return true;
    if (explicitPairs.has(`${a}\u0000${b}`)) return true;
    const aFlipped = a.endsWith('_f');
    const bFlipped = b.endsWith('_f');
    if (aFlipped && !bFlipped) return a.slice(0, -2) === b;
    if (bFlipped && !aFlipped) return b.slice(0, -2) === a;
    if (aFlipped && bFlipped) return false;
    if (asymmetricBases.has(a)) return false;
    return a === b;
  }

  // compat[(d * stateCount + s) * words + w] holds bitmask of states valid at neighbor in direction d.
  const compat = new Uint32Array(6 * stateCount * words);
  const weights = new Float64Array(stateCount);
  const weightLogWeights = new Float64Array(stateCount);

  for (let s = 0; s < stateCount; s++) {
    const w = states[s].weight;
    weights[s] = w;
    weightLogWeights[s] = w * Math.log(w);
    for (let d = 0; d < 6; d++) {
      const opp = OPP_DIR[d];
      const sockA = states[s].sockets[d];
      const baseOff = (d * stateCount + s) * words;
      for (let t = 0; t < stateCount; t++) {
        if (socketsMatch(sockA, states[t].sockets[opp], d)) {
          compat[baseOff + (t >>> 5)] |= (1 << (t & 31)) >>> 0;
        }
      }
    }
  }

  return Object.freeze({
    states,
    stateCount,
    words,
    compat,
    weights,
    weightLogWeights,
    socketsMatch,
  });
}

function validateDimension(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`solveWfc3D: ${name} must be a positive integer (got ${value})`);
  }
  if (value > MAX_AXIS) {
    throw new RangeError(`solveWfc3D: ${name} (${value}) exceeds maximum axis limit (${MAX_AXIS})`);
  }
  return value;
}

/**
 * Solve a 3D WFC grid using preallocated TypedArrays, deterministic Shannon entropy,
 * AC-3 bitset propagation, and bounded snapshot backtracking.
 *
 * @param {ReturnType<typeof createWfcTileset>} tileset
 * @param {{ nx: number, ny: number, nz: number, seed?: number | string, maxBacktracks?: number, maxRetries?: number, boundary?: Record<string, string | string[]>, pin?: Array<{ x: number, y: number, z: number, id?: string, state?: number, rotation?: number }> }} opts
 */
export function solveWfc3D(tileset, opts) {
  if (!tileset || !(tileset.compat instanceof Uint32Array) || !Array.isArray(tileset.states) || tileset.stateCount <= 0) {
    throw new TypeError('solveWfc3D: first argument must be a tileset created by createWfcTileset()');
  }
  if (!opts || typeof opts !== 'object') {
    throw new TypeError('solveWfc3D: options object with { nx, ny, nz } is required');
  }

  const nx = validateDimension('nx', opts.nx);
  const ny = validateDimension('ny', opts.ny);
  const nz = validateDimension('nz', opts.nz);
  const totalCells = nx * ny * nz;
  if (totalCells > MAX_CELLS) {
    throw new RangeError(`solveWfc3D: grid size ${nx}x${ny}x${nz} (${totalCells} cells) exceeds safety limit (${MAX_CELLS})`);
  }

  const baseSeed = archSeed(opts.seed, 1);
  const maxBacktracks = boundInt(opts.maxBacktracks, 128, 0, 4096);
  const maxRetries = boundInt(opts.maxRetries, 8, 0, 64);

  const { stateCount, words, compat, weights, weightLogWeights, states, socketsMatch } = tileset;
  const fullLastMask = stateCount % 32 === 0 ? 0xffffffff : ((1 << (stateCount % 32)) - 1) >>> 0;

  // Preallocate solver buffers once across all retries (zero per-step GC).
  const wave = new Uint32Array(totalCells * words);
  const counts = new Int32Array(totalCells);
  const queue = new Int32Array(totalCells);
  const inQueue = new Uint8Array(totalCells);
  const unionMask = new Uint32Array(words);

  const bytesPerSnapshot = totalCells * (words + 1) * 4;
  const maxStackDepth = maxBacktracks > 0
    ? Math.max(1, Math.min(totalCells, maxBacktracks + 1, Math.floor(MAX_STACK_BYTES / Math.max(1, bytesPerSnapshot))))
    : 0;
  const stackWave = maxStackDepth > 0 ? new Uint32Array(maxStackDepth * totalCells * words) : null;
  const stackCounts = maxStackDepth > 0 ? new Int32Array(maxStackDepth * totalCells) : null;
  const stackCell = maxStackDepth > 0 ? new Int32Array(maxStackDepth) : null;
  const stackState = maxStackDepth > 0 ? new Int32Array(maxStackDepth) : null;

  const strideY = nx * nz;
  const cellIndex = (x, y, z) => y * strideY + z * nx + x;

  let qHead = 0;
  let qTail = 0;
  let qLen = 0;

  function enqueue(idx) {
    if (inQueue[idx]) return;
    inQueue[idx] = 1;
    queue[qTail] = idx;
    qTail++;
    if (qTail === totalCells) qTail = 0;
    qLen++;
  }

  function clearQueue() {
    qHead = 0;
    qTail = 0;
    qLen = 0;
    inQueue.fill(0);
  }

  function resetWave() {
    clearQueue();
    for (let c = 0; c < totalCells; c++) {
      const base = c * words;
      for (let w = 0; w < words - 1; w++) wave[base + w] = 0xffffffff;
      wave[base + words - 1] = fullLastMask;
      counts[c] = stateCount;
    }
  }

  function restrictCell(idx, allowMask) {
    const base = idx * words;
    let changed = false;
    let cnt = 0;
    for (let w = 0; w < words; w++) {
      const prev = wave[base + w];
      const next = (prev & allowMask[w]) >>> 0;
      if (next !== prev) {
        wave[base + w] = next;
        changed = true;
      }
      cnt += popcnt32(next);
    }
    counts[idx] = cnt;
    if (cnt === 0) return -1;
    if (changed) enqueue(idx);
    return changed ? 1 : 0;
  }

  function banState(idx, s) {
    const base = idx * words;
    const w = s >>> 5;
    const bit = (1 << (s & 31)) >>> 0;
    if ((wave[base + w] & bit) === 0) return counts[idx] > 0;
    wave[base + w] = (wave[base + w] & ~bit) >>> 0;
    counts[idx] -= 1;
    if (counts[idx] <= 0) return false;
    enqueue(idx);
    return true;
  }

  function collapseCell(idx, s) {
    const base = idx * words;
    const targetWord = s >>> 5;
    const bit = (1 << (s & 31)) >>> 0;
    if ((wave[base + targetWord] & bit) === 0) return false;
    for (let w = 0; w < words; w++) {
      wave[base + w] = w === targetWord ? bit : 0;
    }
    counts[idx] = 1;
    enqueue(idx);
    return true;
  }

  function propagate() {
    while (qLen > 0) {
      const idx = queue[qHead];
      qHead++;
      if (qHead === totalCells) qHead = 0;
      qLen--;
      inQueue[idx] = 0;

      if (counts[idx] === 0) return false;

      const y = (idx / strideY) | 0;
      const rem = idx - y * strideY;
      const z = (rem / nx) | 0;
      const x = rem - z * nx;
      const srcBase = idx * words;

      for (let d = 0; d < 6; d++) {
        const nx2 = x + DX[d];
        const ny2 = y + DY[d];
        const nz2 = z + DZ[d];
        if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny || nz2 < 0 || nz2 >= nz) continue;

        unionMask.fill(0);
        const dirOff = d * stateCount * words;
        for (let w = 0; w < words; w++) {
          let bits = wave[srcBase + w];
          while (bits !== 0) {
            const b = ctz32(bits);
            const s = (w << 5) + b;
            const cOff = dirOff + s * words;
            for (let k = 0; k < words; k++) {
              unionMask[k] = (unionMask[k] | compat[cOff + k]) >>> 0;
            }
            bits = (bits & (bits - 1)) >>> 0;
          }
        }

        const nIdx = cellIndex(nx2, ny2, nz2);
        const nBase = nIdx * words;
        let changed = false;
        let nCount = 0;
        for (let w = 0; w < words; w++) {
          const prev = wave[nBase + w];
          const next = (prev & unionMask[w]) >>> 0;
          if (next !== prev) {
            wave[nBase + w] = next;
            changed = true;
          }
          nCount += popcnt32(next);
        }
        counts[nIdx] = nCount;
        if (nCount === 0) return false;
        if (changed) enqueue(nIdx);
      }
    }
    return true;
  }

  // Precompute optional boundary masks and pin masks once.
  const boundaryMasks = new Array(6).fill(null);
  if (opts.boundary && typeof opts.boundary === 'object') {
    for (let d = 0; d < 6; d++) {
      const spec = opts.boundary[DIR_NAMES[d]];
      if (spec === undefined || spec === null) continue;
      const allowedSocks = Array.isArray(spec) ? spec.map(String) : [String(spec)];
      const mask = new Uint32Array(words);
      for (let s = 0; s < stateCount; s++) {
        const sock = states[s].sockets[d];
        if (allowedSocks.some(target => socketsMatch(sock, target, d))) {
          mask[s >>> 5] |= (1 << (s & 31)) >>> 0;
        }
      }
      boundaryMasks[d] = mask;
    }
  }

  const parsedPins = [];
  if (Array.isArray(opts.pin)) {
    for (const p of opts.pin) {
      if (!p || typeof p !== 'object') continue;
      const px = Number(p.x);
      const py = Number(p.y);
      const pz = Number(p.z);
      if (
        !Number.isInteger(px) || !Number.isInteger(py) || !Number.isInteger(pz)
        || px < 0 || px >= nx || py < 0 || py >= ny || pz < 0 || pz >= nz
      ) {
        throw new RangeError(`solveWfc3D: pin coordinate (${p.x}, ${p.y}, ${p.z}) must be in-bounds integers`);
      }
      const mask = new Uint32Array(words);
      if (typeof p.state === 'number' && Number.isInteger(p.state) && p.state >= 0 && p.state < stateCount) {
        mask[p.state >>> 5] |= (1 << (p.state & 31)) >>> 0;
      } else if (typeof p.id === 'string') {
        const wantRot = p.rotation !== undefined && p.rotation !== null ? ((Math.trunc(Number(p.rotation)) % 4) + 4) % 4 : -1;
        for (let s = 0; s < stateCount; s++) {
          if (states[s].id === p.id && (wantRot < 0 || states[s].rotation === wantRot)) {
            mask[s >>> 5] |= (1 << (s & 31)) >>> 0;
          }
        }
      }
      parsedPins.push({ idx: cellIndex(px, py, pz), mask });
    }
  }

  function applyInitialConstraints() {
    for (let d = 0; d < 6; d++) {
      const mask = boundaryMasks[d];
      if (!mask) continue;
      for (let y = 0; y < ny; y++) {
        if (d === 2 && y !== ny - 1) continue;
        if (d === 3 && y !== 0) continue;
        for (let z = 0; z < nz; z++) {
          if (d === 4 && z !== nz - 1) continue;
          if (d === 5 && z !== 0) continue;
          for (let x = 0; x < nx; x++) {
            if (d === 0 && x !== nx - 1) continue;
            if (d === 1 && x !== 0) continue;
            if (restrictCell(cellIndex(x, y, z), mask) < 0) return false;
          }
        }
      }
    }
    for (const pin of parsedPins) {
      if (restrictCell(pin.idx, pin.mask) < 0) return false;
    }
    // Enqueue every cell once so global AC-3 prunes any impossible state (including 1-state unsatisfiable tilesets).
    for (let c = 0; c < totalCells; c++) enqueue(c);
    return propagate();
  }

  let totalBacktracks = 0;
  let retriesUsed = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    retriesUsed = attempt;
    const rng = createArchRng((baseSeed + Math.imul(attempt, 0x9e3779b1)) >>> 0);
    resetWave();

    if (!applyInitialConstraints()) {
      return {
        ok: false,
        nx,
        ny,
        nz,
        cells: new Int32Array(totalCells).fill(-1),
        states,
        backtracks: totalBacktracks,
        retries: retriesUsed,
        reason: 'contradiction',
      };
    }

    let stackTop = 0;
    let attemptBacktracks = 0;
    let solved = false;

    while (true) {
      // Find uncollapsed cell with minimum Shannon entropy + deterministic tie-breaking.
      let bestCell = -1;
      let bestEntropy = Infinity;

      for (let c = 0; c < totalCells; c++) {
        const cnt = counts[c];
        if (cnt <= 1) continue;
        const base = c * words;
        let sumW = 0;
        let sumWLogW = 0;
        for (let w = 0; w < words; w++) {
          let bits = wave[base + w];
          while (bits !== 0) {
            const b = ctz32(bits);
            const s = (w << 5) + b;
            sumW += weights[s];
            sumWLogW += weightLogWeights[s];
            bits = (bits & (bits - 1)) >>> 0;
          }
        }
        const entropy = (sumW > 0 ? Math.log(sumW) - sumWLogW / sumW : 0) + rng() * 1e-6;
        if (entropy < bestEntropy) {
          bestEntropy = entropy;
          bestCell = c;
        }
      }

      if (bestCell === -1) {
        solved = true;
        break;
      }

      // Weighted deterministic selection among remaining candidate states.
      const base = bestCell * words;
      let totalW = 0;
      for (let w = 0; w < words; w++) {
        let bits = wave[base + w];
        while (bits !== 0) {
          const s = (w << 5) + ctz32(bits);
          totalW += weights[s];
          bits = (bits & (bits - 1)) >>> 0;
        }
      }
      let pick = rng() * totalW;
      let chosen = -1;
      pickWord: for (let w = 0; w < words; w++) {
        let bits = wave[base + w];
        while (bits !== 0) {
          const s = (w << 5) + ctz32(bits);
          pick -= weights[s];
          chosen = s;
          if (pick <= 0) break pickWord;
          bits = (bits & (bits - 1)) >>> 0;
        }
      }

      // Save backtracking snapshot if budget and stack allow.
      if (maxStackDepth > 0 && counts[bestCell] > 1 && stackTop < maxStackDepth && attemptBacktracks < maxBacktracks) {
        stackWave.set(wave, stackTop * totalCells * words);
        stackCounts.set(counts, stackTop * totalCells);
        stackCell[stackTop] = bestCell;
        stackState[stackTop] = chosen;
        stackTop++;
      }

      let ok = collapseCell(bestCell, chosen) && propagate();

      // Bounded backtracking loop on contradiction.
      while (!ok) {
        if (stackTop === 0 || attemptBacktracks >= maxBacktracks) break;
        stackTop--;
        attemptBacktracks++;
        totalBacktracks++;
        clearQueue();
        const wOff = stackTop * totalCells * words;
        const cOff = stackTop * totalCells;
        wave.set(stackWave.subarray(wOff, wOff + totalCells * words));
        counts.set(stackCounts.subarray(cOff, cOff + totalCells));
        ok = banState(stackCell[stackTop], stackState[stackTop]) && propagate();
      }

      if (!ok) break;
    }

    if (solved) {
      const cells = new Int32Array(totalCells);
      for (let c = 0; c < totalCells; c++) {
        const base = c * words;
        let idx = -1;
        for (let w = 0; w < words; w++) {
          const bits = wave[base + w];
          if (bits !== 0) {
            idx = (w << 5) + ctz32(bits);
            break;
          }
        }
        cells[c] = idx;
      }
      return {
        ok: true,
        nx,
        ny,
        nz,
        cells,
        states,
        backtracks: totalBacktracks,
        retries: retriesUsed,
      };
    }
  }

  return {
    ok: false,
    nx,
    ny,
    nz,
    cells: new Int32Array(totalCells).fill(-1),
    states,
    backtracks: totalBacktracks,
    retries: retriesUsed,
    reason: 'contradiction',
  };
}

/**
 * Instantiate meshes/groups for a solved 3D WFC grid with proper Y-axis rotation and grounding.
 *
 * @param {ReturnType<typeof solveWfc3D>} result
 * @param {((state: any, cell: { x: number, y: number, z: number, index: number, cellSize: number, cellHeight: number }) => THREE.Object3D | null | undefined) | Record<string, (state: any, cell: any) => THREE.Object3D | null | undefined>} meshFactory
 * @param {{ cellSize?: number, cellHeight?: number, origin?: [number, number, number], center?: boolean, ground?: boolean }} [opts]
 * @returns {THREE.Group}
 */
export function buildWfcScene(result, meshFactory, opts = {}) {
  if (!result || !(result.cells instanceof Int32Array) || !Array.isArray(result.states)) {
    throw new TypeError('buildWfcScene: first argument must be a solveWfc3D() result');
  }
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const cellSize = Number.isFinite(Number(cfg.cellSize)) && Number(cfg.cellSize) > 0 ? Number(cfg.cellSize) : 1;
  const cellHeight = Number.isFinite(Number(cfg.cellHeight)) && Number(cfg.cellHeight) > 0 ? Number(cfg.cellHeight) : cellSize;
  const origin = Array.isArray(cfg.origin) && cfg.origin.length >= 3 ? cfg.origin : [0, 0, 0];
  const ox = (Number(origin[0]) || 0) - (cfg.center ? (result.nx * cellSize) * 0.5 : 0);
  const oy = Number(origin[1]) || 0;
  const oz = (Number(origin[2]) || 0) - (cfg.center ? (result.nz * cellSize) * 0.5 : 0);

  const root = new THREE.Group();
  root.name = 'wfc-scene';
  root.userData.archKind = 'wfc';
  root.userData.wfcGrid = { nx: result.nx, ny: result.ny, nz: result.nz, cellSize, cellHeight };

  const resolveFactory = typeof meshFactory === 'function'
    ? meshFactory
    : (meshFactory && typeof meshFactory === 'object')
      ? (state, cell) => {
        const fn = meshFactory[state.id];
        return typeof fn === 'function' ? fn(state, cell) : null;
      }
      : null;

  if (!resolveFactory) {
    throw new TypeError('buildWfcScene: meshFactory must be a function or a map of tileId -> factory function');
  }

  const strideY = result.nx * result.nz;
  for (let y = 0; y < result.ny; y++) {
    for (let z = 0; z < result.nz; z++) {
      for (let x = 0; x < result.nx; x++) {
        const index = y * strideY + z * result.nx + x;
        const stateIdx = result.cells[index];
        if (stateIdx < 0 || stateIdx >= result.states.length) continue;
        const state = result.states[stateIdx];
        const obj = resolveFactory(state, { x, y, z, index, cellSize, cellHeight });
        if (!obj) continue;
        obj.position.set(
          ox + (x + 0.5) * cellSize,
          oy + y * cellHeight,
          oz + (z + 0.5) * cellSize,
        );
        obj.rotation.y += state.rotation * (Math.PI * 0.5);
        obj.userData.wfcCell = { x, y, z, id: state.id, rotation: state.rotation };
        root.add(obj);
      }
    }
  }

  if (cfg.ground !== false && root.children.length > 0) {
    groundGroupAtY(root, oy);
  }
  return root;
}
