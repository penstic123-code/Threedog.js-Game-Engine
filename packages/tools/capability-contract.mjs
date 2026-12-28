// Pure-data capability contract normalization and validation over generated metadata and capability cards.
// Reads existing metadata/cards only; never imports how-answer, target games, or native binaries.
import { isDeepStrictEqual } from 'node:util';
import { classifyEngineSymbol } from './lib/engine-symbols.mjs';

/**
 * Resolve the canonical package import target for a module metadata entry (matches installOf package mapping).
 * @param {{ call: string }} m
 * @returns {{ from: string, name: string }}
 */
export function factoryTargetOf(m) {
  const target = classifyEngineSymbol(m.call);
  const from = target === 'threedog/core' ? 'threedog' : target;
  return { from, name: m.call };
}

/**
 * Format an OptionGuard into a concise human-readable constraint line.
 * @param {{ whenMounted: string, reject: '*' | string[], redirect?: Record<string, { module: string, key: string }>, code: string }} guard
 * @param {string} callName
 * @param {Record<string, any>} [modules]
 */
export function formatGuard(guard, callName, modules = null) {
  const ownerCall = modules?.[guard.whenMounted]?.call ?? guard.whenMounted;
  const rejected = guard.reject === '*' ? 'no options allowed' : `options [${guard.reject.join(', ')}] rejected`;
  const redirs = Object.entries(guard.redirect ?? {}).map(([k, target]) => {
    const tCall = modules?.[target.module]?.call ?? target.module;
    return `${k} -> ${tCall}({ ${target.key} })`;
  });
  return `when ${ownerCall}() is mounted: ${callName}() ${rejected} (${guard.code})${redirs.length ? `; use ${redirs.join(', ')}` : ''}`;
}

const emptyEntry = (id, kind, mount, sourceRef) => ({
  id, kind, factory: null, mount, needs: [], requires: [], provides: [], optionKeys: [], guards: [], sourceRef,
});

/**
 * Normalize a module, group, or recipe capability card into the serializable 5.0 Entry shape.
 * @param {Record<string, any>} card
 * @param {Record<string, any>} meta
 */
export function normalizeEntry(card, meta) {
  if (card.kind === 'module') {
    const m = meta?.modules?.[card.id];
    if (!m) return emptyEntry(card.id, 'module', null, '');
    return {
      id: card.id,
      kind: 'module',
      factory: factoryTargetOf(m),
      mount: m.mount ?? card.id,
      needs: [...(m.needs ?? [])],
      requires: [...(m.requires ?? [])],
      provides: [...(m.provides ?? [])],
      optionKeys: Object.keys(m.params ?? {}),
      guards: Array.isArray(m.guards)
        ? m.guards.map(g => ({
            whenMounted: g.whenMounted,
            reject: Array.isArray(g.reject) ? [...g.reject] : g.reject,
            redirect: Object.fromEntries(Object.entries(g.redirect ?? {}).map(([k, v]) => [k, { module: v.module, key: v.key }])),
            code: g.code,
          }))
        : [],
      sourceRef: m.file ?? '',
    };
  }
  return emptyEntry(card.id, card.kind === 'group' ? 'group' : 'recipe', card.kind === 'group' ? card.id : null, card.read ?? '');
}

/**
 * Validate option guards declared across modules: rejects nonexistent owners, unknown keys,
 * unknown redirect target modules/keys, duplicate guards for the same (module, whenMounted),
 * and redirect cycles across modules/keys.
 * @param {Record<string, any>} modules
 * @returns {string[]} list of validation error messages
 */
export function validateOptionGuards(modules) {
  const errors = [];
  const edges = new Map(); // "mod.key" -> Set<"targetMod.targetKey">
  const callCounts = new Map();
  for (const m of Object.values(modules ?? {})) {
    if (m?.call) callCounts.set(m.call, (callCounts.get(m.call) ?? 0) + 1);
  }
  const seenWhenByFactory = new Map(); // factory call -> Map<whenMounted, ownerModuleId>

  for (const [id, m] of Object.entries(modules ?? {})) {
    const guards = m?.guards;
    if (!guards) continue;
    if (!Array.isArray(guards)) {
      errors.push(`module ${id}: guards must be an array`);
      continue;
    }
    const isMultiFactory = !!(m.call && (callCounts.get(m.call) ?? 0) > 1);
    if (isMultiFactory && m.type === 'picture' && guards.length > 0) {
      errors.push(`module ${id}: companion draw module of multi-module factory '${m.call}' must not duplicate option guards`);
    }
    const ownKeys = new Set(Object.keys(m.params ?? {}));
    const seenWhen = new Set();
    let factoryWhen = null;
    if (m.call) {
      factoryWhen = seenWhenByFactory.get(m.call);
      if (!factoryWhen) { factoryWhen = new Map(); seenWhenByFactory.set(m.call, factoryWhen); }
    }
    for (let i = 0; i < guards.length; i++) {
      const g = guards[i];
      const tag = `module ${id} guard[${i}]`;
      if (!g || typeof g !== 'object') {
        errors.push(`${tag}: guard must be an object`);
        continue;
      }
      if (!g.whenMounted || !modules[g.whenMounted]) {
        errors.push(`${tag}: whenMounted owner '${g.whenMounted}' does not exist`);
      } else if (seenWhen.has(g.whenMounted)) {
        errors.push(`${tag}: duplicate guard for whenMounted '${g.whenMounted}'`);
      } else {
        seenWhen.add(g.whenMounted);
        if (factoryWhen) {
          const prevOwner = factoryWhen.get(g.whenMounted);
          if (prevOwner && prevOwner !== id) {
            errors.push(`${tag}: duplicate factory guard for '${m.call}' whenMounted '${g.whenMounted}' (already declared on '${prevOwner}')`);
          } else {
            factoryWhen.set(g.whenMounted, id);
          }
        }
      }
      if (typeof g.code !== 'string' || !g.code) {
        errors.push(`${tag}: missing error code`);
      }
      let rejectSet = null;
      if (g.reject !== '*') {
        if (!Array.isArray(g.reject) || !g.reject.length) {
          errors.push(`${tag}: reject must be '*' or a non-empty array of option keys`);
        } else {
          rejectSet = new Set();
          for (const k of g.reject) {
            if (!ownKeys.has(k)) errors.push(`${tag}: reject key '${k}' does not exist in ${id}.params`);
            if (rejectSet.has(k)) errors.push(`${tag}: duplicate reject key '${k}'`);
            rejectSet.add(k);
          }
        }
      }
      if (g.redirect !== undefined) {
        if (!g.redirect || typeof g.redirect !== 'object' || Array.isArray(g.redirect)) {
          errors.push(`${tag}: redirect must be a plain object`);
        } else {
          for (const [srcKey, target] of Object.entries(g.redirect)) {
            if (!ownKeys.has(srcKey)) {
              errors.push(`${tag}: redirect source key '${srcKey}' does not exist in ${id}.params`);
            }
            if (rejectSet && !rejectSet.has(srcKey)) {
              errors.push(`${tag}: redirect source key '${srcKey}' must also be listed in reject`);
            }
            if (!target || typeof target !== 'object' || !target.module || !target.key) {
              errors.push(`${tag}: redirect for '${srcKey}' must specify { module, key }`);
              continue;
            }
            const targetMod = modules[target.module];
            if (!targetMod) {
              errors.push(`${tag}: redirect target module '${target.module}' for '${srcKey}' does not exist`);
              continue;
            }
            const targetKeys = new Set(Object.keys(targetMod.params ?? {}));
            if (!targetKeys.has(target.key)) {
              errors.push(`${tag}: redirect target key '${target.module}.${target.key}' for '${srcKey}' does not exist`);
              continue;
            }
            const fromNode = `${id}.${srcKey}`;
            const toNode = `${target.module}.${target.key}`;
            if (!edges.has(fromNode)) edges.set(fromNode, new Set());
            edges.get(fromNode).add(toNode);
          }
        }
      }
    }
  }

  // Detect redirect cycles via 3-color DFS.
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const dfs = (node, trail) => {
    color.set(node, 1);
    for (const next of edges.get(node) ?? []) {
      const st = color.get(next) ?? 0;
      if (st === 1) {
        const start = trail.indexOf(next);
        const cycle = [...trail.slice(start >= 0 ? start : 0), next].join(' -> ');
        errors.push(`option guard redirect cycle detected: ${cycle}`);
      } else if (st === 0) {
        dfs(next, [...trail, next]);
      }
    }
    color.set(node, 2);
  };
  for (const node of edges.keys()) {
    if ((color.get(node) ?? 0) === 0) dfs(node, [node]);
  }
  return errors;
}

/**
 * Validate a complete normalized Entry list against engine metadata.
 * Checks unique IDs, module factory/optionKey parity, non-factory groups/recipes,
 * merged multi-module factories (distinct mounts, no duplicate conflicting guards), and guard integrity.
 * @param {Array<Record<string, any>>} entries
 * @param {Record<string, any>} meta
 * @returns {{ ok: boolean, errors: string[], factories: Map<string, { from: string, name: string, modules: string[], mounts: string[], provides: string[] }> }}
 */
export function validateEntries(entries, meta) {
  const errors = [];
  const seenIds = new Set();
  const factories = new Map();
  const syntheticModules = { ...(meta?.modules ?? {}) };

  for (const e of entries ?? []) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id) {
      errors.push('entry is missing a non-empty string id');
      continue;
    }
    if (seenIds.has(e.id)) {
      errors.push(`duplicate entry id '${e.id}'`);
      continue;
    }
    seenIds.add(e.id);

    if (e.kind === 'module') {
      const m = meta?.modules?.[e.id];
      if (!m) {
        errors.push(`module entry '${e.id}' does not exist in metadata.modules`);
        continue;
      }
      const expected = normalizeEntry(e, meta);
      for (const field of ['factory', 'mount', 'guards']) {
        if (!isDeepStrictEqual(e[field], expected[field])) {
          errors.push(`module entry '${e.id}' ${field} does not match metadata`);
        }
      }
      if (!e.factory || typeof e.factory.from !== 'string' || !e.factory.from || typeof e.factory.name !== 'string' || !e.factory.name) {
        errors.push(`module entry '${e.id}' must declare factory { from, name }`);
      } else {
        if (e.factory.from.includes('metadata')) {
          errors.push(`module entry '${e.id}' leaks internal metadata path in factory.from: '${e.factory.from}'`);
        }
        const fKey = `${e.factory.from}#${e.factory.name}`;
        let group = factories.get(fKey);
        if (!group) {
          group = { from: e.factory.from, name: e.factory.name, modules: [], mounts: [], provides: [], guards: [] };
          factories.set(fKey, group);
        }
        if (group.mounts.includes(e.mount)) {
          errors.push(`factory ${fKey} registers duplicate mount '${e.mount}' for module '${e.id}'`);
        }
        group.modules.push(e.id);
        group.mounts.push(e.mount);
        for (const p of e.provides ?? []) {
          if (!group.provides.includes(p)) group.provides.push(p);
        }
        for (const g of e.guards ?? []) {
          group.guards.push({ owner: e.id, ...g });
        }
      }
      const metaKeys = expected.optionKeys;
      const entryKeys = Array.isArray(e.optionKeys) ? e.optionKeys : [];
      if (metaKeys.length !== entryKeys.length || metaKeys.some((k, i) => entryKeys[i] !== k)) {
        errors.push(`module entry '${e.id}' optionKeys [${entryKeys.join(', ')}] do not match metadata.params [${metaKeys.join(', ')}]`);
      }
      // Mirror entry guards onto syntheticModules so validateOptionGuards catches synthetic test mutations too.
      syntheticModules[e.id] = { ...m, guards: e.guards?.length ? e.guards : undefined };
    } else if (e.kind === 'group' || e.kind === 'recipe') {
      if (e.factory !== null) {
        errors.push(`${e.kind} entry '${e.id}' must have factory: null (cannot be coerced into a factory)`);
      }
      if (e.requires?.length) {
        errors.push(`${e.kind} entry '${e.id}' must not declare bogus module requires`);
      }
      if (e.guards?.length) {
        errors.push(`${e.kind} entry '${e.id}' must not declare option guards`);
      }
    } else {
      errors.push(`entry '${e.id}' has unknown kind '${e.kind}'`);
    }
  }

  errors.push(...validateOptionGuards(syntheticModules));
  return { ok: errors.length === 0, errors, factories };
}
