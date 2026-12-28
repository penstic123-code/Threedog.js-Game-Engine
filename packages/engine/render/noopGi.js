// Lightweight zero-dependency Gi facade used when legacy raster brick GI is retired on Native default path.
// Keeps read-only/lifecycle queries safe with zero brick GI module imports; optionally upgrades in unpacked dev.
import { codedError } from '../core/base/errorHints.js';

const NO_POOL_WHY = 'retired on Native default path (use DDGI or pass brickGi: true)';
const READY = Promise.resolve();
const INACTIVE_WINDOW = Object.freeze({ applies: false, synced: true,
  unavailable: 'Legacy brick GI is inactive. This measurement does not cover DDGI or per-pixel GI. Check engine.quality.describe().giState for the active path.' });

export function createNoopGi(engine, upgrade = null) {
  let real = null;
  let upgrading = false;
  const list = [];
  const bricks = new Map();
  const cells = [];

  const resolveReal = () => {
    if (real) return real;
    if (typeof upgrade !== 'function') {
      throw codedError(
        'native-brick-gi-retired',
        'Legacy raster brick GI volumes (engine.gfx.gi) are retired on Native default path; use DDGI probes or opt in with createEngine({ brickGi: true }).',
      );
    }
    if (upgrading) throw codedError('native-brick-gi-retired', 'Legacy raster brick GI upgrade already in progress.');
    upgrading = true;
    try {
      const next = upgrade();
      if (typeof next?.add !== 'function' || typeof next?.set !== 'function') {
        throw codedError('native-brick-gi-retired', 'Legacy raster brick GI upgrade did not return a GI instance.', TypeError);
      }
      engine.gfx.gi = next;
      real = next;
      return real;
    } finally {
      upgrading = false;
    }
  };

  return {
    e: engine,
    get list() { return real ? real.list : list; },
    get bricks() { return real ? real.bricks : bricks; },
    get cells() { return real ? real.cells : cells; },
    get pool() { return real ? real.pool : null; },
    get light() { return real ? real.light : null; },
    get autoOn() { return real ? real.autoOn : false; },
    get off() { return real ? real.off : 'retired-on-native-default'; },
    get autoReady() { return real ? real.autoReady : READY; },
    set(patch) {
      if (real) return real.set(patch);
      if (patch?.auto === false || patch?.auto === undefined) return;
      return resolveReal().set(patch);
    },
    add(spec) {
      return resolveReal().add(spec);
    },
    dispose() { return real?.dispose(); },
    _beforeCompile() { return real?._beforeCompile(); },
    _compileCapture() { return real ? real._compileCapture() : READY; },
    _frame() { return real?._frame(); },
    windowSync() { return real ? real.windowSync() : INACTIVE_WINDOW; },
    info() { return real ? real.info() : []; },
    poolInfo() { return real ? real.poolInfo() : null; },
    noPoolWhy() { return real ? real.noPoolWhy() : NO_POOL_WHY; },
    lights() { return real ? real.lights() : []; },
    covers() { return real ? real.covers() : []; },
  };
}
