// Layer 3 (gi-passes): dependency-free pluggable GI pass registry.
// Stores pass factories in a prototype-safe Map so GI passes can be registered, replaced,
// queried, instantiated, and unregistered without modifying native-host, native-backend, or quality.js.

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/** @type {Map<string, Readonly<{ id: string, stage: string, experimental: boolean, requiresRayHardware: boolean, description: string, create: (opts?: any) => any }>>} */
const passes = new Map();

/** @type {Map<string, any>} */
const rtFeatures = new Map();

/** Register an optional RT feature helper (e.g. 'regir', 'rrGuides') without static core imports. */
export function registerRtFeature(name, value, { replace = false } = {}) {
  assertValidId(name, 'registerRtFeature');
  if (rtFeatures.has(name) && !replace) return rtFeatures.get(name);
  rtFeatures.set(name, value);
  return value;
}

export function unregisterRtFeature(name) {
  return typeof name === 'string' ? rtFeatures.delete(name) : false;
}

export function getRtFeature(name) {
  return typeof name === 'string' ? (rtFeatures.get(name) ?? null) : null;
}

export function hasRtFeature(name) {
  return typeof name === 'string' && rtFeatures.has(name);
}

function assertValidId(id, action) {
  if (typeof id !== 'string' || id.length === 0 || id !== id.trim() || !ID_PATTERN.test(id) || FORBIDDEN_IDS.has(id)) {
    throw new TypeError(`gi-passes (${action}): invalid pass id ${JSON.stringify(id)}`);
  }
}

/**
 * Register a pluggable GI pass descriptor by id.
 * Throws if the id is invalid, reserved, already registered (unless `{ replace: true }`), or `spec.create` is not a function.
 * @param {string} id
 * @param {{ create: (opts?: any) => any, stage?: string, experimental?: boolean, requiresRayHardware?: boolean, description?: string }} spec
 * @param {{ replace?: boolean }} [opts]
 */
export function registerGiPass(id, spec, { replace = false } = {}) {
  assertValidId(id, 'registerGiPass');
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`gi-passes (registerGiPass): spec for '${id}' must be an object`);
  }
  if (typeof spec.create !== 'function') {
    throw new TypeError(`gi-passes (registerGiPass): spec.create for '${id}' must be a function`);
  }
  if (passes.has(id) && !replace) {
    throw new Error(`gi-passes (registerGiPass): pass '${id}' is already registered; pass { replace: true } to overwrite`);
  }
  const entry = Object.freeze({
    id,
    stage: typeof spec.stage === 'string' && spec.stage.trim() ? spec.stage.trim() : 'custom',
    experimental: Boolean(spec.experimental),
    requiresRayHardware: spec.requiresRayHardware !== undefined ? Boolean(spec.requiresRayHardware) : true,
    description: typeof spec.description === 'string' ? spec.description : '',
    create: spec.create,
  });
  passes.set(id, entry);
  return entry;
}

/**
 * Remove a registered GI pass by id.
 * @param {string} id
 * @returns {boolean} true if a pass was removed
 */
export function unregisterGiPass(id) {
  if (typeof id !== 'string') return false;
  return passes.delete(id);
}

/**
 * Look up a registered GI pass descriptor by id, or null if absent.
 * @param {string} id
 */
export function getGiPass(id) {
  if (typeof id !== 'string') return null;
  return passes.get(id) ?? null;
}

/**
 * Return whether a GI pass id is currently registered.
 * @param {string} id
 */
export function hasGiPass(id) {
  return typeof id === 'string' && passes.has(id);
}

/**
 * List registered GI pass descriptors, optionally filtered by predicate or attribute object.
 * @param {((entry: any) => boolean) | { stage?: string, experimental?: boolean, requiresRayHardware?: boolean } | null} [filter]
 */
export function listGiPasses(filter = null) {
  const all = [...passes.values()];
  if (filter == null) return all;
  if (typeof filter === 'function') return all.filter(filter);
  if (typeof filter !== 'object' || Array.isArray(filter)) {
    throw new TypeError('gi-passes (listGiPasses): filter must be a predicate function or plain filter object');
  }
  return all.filter(entry => {
    if (filter.stage !== undefined && entry.stage !== filter.stage) return false;
    if (filter.experimental !== undefined && entry.experimental !== Boolean(filter.experimental)) return false;
    if (filter.requiresRayHardware !== undefined && entry.requiresRayHardware !== Boolean(filter.requiresRayHardware)) return false;
    return true;
  });
}

/**
 * Instantiate a registered GI pass by id.
 * @param {string} id
 * @param {any} [opts]
 */
export function createGiPass(id, opts) {
  assertValidId(id, 'createGiPass');
  const entry = passes.get(id);
  if (!entry) {
    throw new Error(`gi-passes (createGiPass): pass '${id}' is not registered`);
  }
  return entry.create(opts);
}

/** Remove all registered GI passes and RT feature helpers from the registry. */
export function resetGiRegistry() {
  passes.clear();
  rtFeatures.clear();
}

export function registerSpecs(specs, { replace = false } = {}) {
  const registered = [];
  for (const [id, spec] of specs) {
    if (!replace && hasGiPass(id)) {
      registered.push(getGiPass(id));
      continue;
    }
    registered.push(registerGiPass(id, spec, { replace }));
  }
  return registered;
}
