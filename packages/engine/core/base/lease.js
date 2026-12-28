import { codedError } from './errorHints.js';

// Token-based idempotent lease registry for asset-owned GPU/CPU resources (M2 Step 7 / Task 3).
// Only explicitly retained resources are reference-counted and disposed when their last owner releases;
// borrowed project materials/textures are never adopted or freed here.

/**
 * Create a token-keyed idempotent resource lease registry.
 * @param {{ onRetain?: (resource: any) => void, onRelease?: (resource: any) => void }} [hooks]
 */
export function createLeaseRegistry({ onRetain = null, onRelease = null } = {}) {
  /** @type {Map<object, { label: string, resources: Set<any>, released: boolean }>} */
  const owners = new Map();
  /** @type {Map<any, number>} */
  const counts = new Map();
  let nextId = 1;

  /** Acquire a fresh owner token. */
  function acquireOwner(label = 'owner') {
    const token = Object.freeze({ id: nextId++, label: String(label) });
    owners.set(token, { label: token.label, resources: new Set(), released: false });
    return token;
  }

  /** Idempotently retain `resource` under `token`. Returns true if newly retained for this token. */
  function retain(token, resource) {
    if (!resource) return false;
    const rec = owners.get(token);
    if (!rec || rec.released) {
      throw codedError('asset-misuse', `Cannot retain a resource on an inactive lease owner (${token?.label ?? 'unknown'}). Acquire a live owner before retaining resources.`);
    }
    if (rec.resources.has(resource)) return false;
    rec.resources.add(resource);
    const next = (counts.get(resource) ?? 0) + 1;
    counts.set(resource, next);
    if (next === 1) onRetain?.(resource);
    return true;
  }

  /** Idempotently release `token`. Finalize the last references together or via the per-resource hook. */
  function releaseOwner(token, finalize = null) {
    const rec = owners.get(token);
    if (!rec || rec.released) return [];
    rec.released = true;
    owners.delete(token);
    const freed = [];
    for (const resource of rec.resources) {
      const prev = counts.get(resource) ?? 0;
      if (prev > 1) {
        counts.set(resource, prev - 1);
      } else {
        counts.delete(resource);
        freed.push(resource);
      }
    }
    rec.resources.clear();
    if (finalize) finalize(freed);
    else {
      const errors = [];
      for (const resource of freed) {
        try {
          if (onRelease) onRelease(resource);
          else resource.dispose?.();
        } catch (err) { errors.push(err); }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Resource release failed');
    }
    return freed;
  }

  /** Check whether `token` is still live. */
  function isActive(token) {
    const rec = owners.get(token);
    return !!rec && !rec.released;
  }

  /** Return all resources currently retained by `token` (read-only snapshot Set). */
  function resourcesOf(token) {
    const rec = owners.get(token);
    return rec ? new Set(rec.resources) : new Set();
  }

  /** Current reference count for `resource` (0 if not held). */
  function refCount(resource) {
    return counts.get(resource) ?? 0;
  }

  /** Number of currently active owner tokens. */
  function activeOwnerCount() {
    return owners.size;
  }

  return { acquireOwner, retain, releaseOwner, isActive, resourcesOf, refCount, activeOwnerCount };
}
