// One weakly held native scene per (renderer, Scene). The native vectors
// contain values and slot numbers only. They have no JS or GPU references.
import { native } from '../addon.js';
import { objectExample } from './optimizationReport.js';

function counts() {
  return { registrations: 0, roles: 0, reusedWalks: 0, nodes: 0, transforms: 0, computed: 0,
    items: 0, drawables: 0, linked: 0, groups: 0, bounds: 0, culls: 0, custom: 0,
    jsWorldApplies: 0, jsRasterNodes: 0, spatialCells: 0, spatialRejected: 0, spatialBuilds: 0, spatialRefits: 0,
    coveragePasses: 0, coverageSources: 0, coverageTests: 0, occluded: 0, queryHidden: 0, fallback: 0 };
}

export class ResidentScenes {
  constructor() {
    this.cache = new WeakMap();
    const refs = this.refs = new Set();
    this.finalize = new FinalizationRegistry(ref => refs.delete(ref));
    this.stats = counts();
    this.keys = Object.keys(this.stats);
    this.reasons = new Map();
    this.examples = new Map();
  }

  beginFrame() {
    for (const key of this.keys) this.stats[key] = 0;
    this.reasons.clear();
    this.examples.clear();
  }

  skip(reason, object) {
    this.stats.fallback++;
    this.reasons.set(reason, (this.reasons.get(reason) ?? 0) + 1);
    if (object && !this.examples.has(reason)) {
      const example = objectExample(object);
      if (example) this.examples.set(reason, example);
    }
  }

  describe() {
    return { ...this.stats, reasons: Object.fromEntries(this.reasons), examples: Object.fromEntries(this.examples) };
  }

  get(scene) {
    let db = this.cache.get(scene);
    if (db) return db;
    const handle = native.sceneCreate();
    const ref = new WeakRef(handle);
    this.refs.add(ref);
    this.finalize.register(handle, ref, ref);
    db = { handle, pool: this, stats: this.stats, revision: 0, world: null };
    this.cache.set(scene, db);
    return db;
  }

  dispose() {
    for (const ref of this.refs) {
      this.finalize.unregister(ref);
      const handle = ref.deref();
      if (handle) native.sceneRelease(handle);
    }
    this.refs.clear();
    this.cache = new WeakMap();
  }
}

// Writable Three matrices can be edited directly, including between two
// passes and by tooling. Object.is also distinguishes the sign of zero.
export function matchesMatrix(a, b, offset) {
  for (let j = 0; j < 16; ++j) if (!Object.is(a[j], b[offset+j])) return false;
  return true;
}
