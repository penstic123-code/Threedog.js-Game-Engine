// Shared scene-attachment and `_things` identity ownership primitive for distance loaders
// (`Stream` and `World.Views`). Preserves each caller's distinct dispose signature and error
// policy while guaranteeing zero zombie scene attachments, zero leaked `_things` registrations
// when a custom disposer throws or uses `removeFromParent()`, and zero double-release of
// borrowed or handed-over objects.
import { thawContent } from '../../render/staticGeometry.js';

/**
 * Temporarily attach a caller's unparented model while a component initializes.
 * On success the model stays independently of the component. On failure undo
 * only our own registration, leaving the caller's resources and children intact.
 * @internal
 */
export function attachBorrowed(engine, obj, owner) {
  const things = engine._things, prior = things?.byObj.get(obj);
  const undo = () => {
    const current = things?.byObj.get(obj);
    if (current && current !== prior && current.owner !== owner) return;
    if (!prior && current) things.forget(obj);
    if (obj.parent === engine.scene) obj.removeFromParent();
  };
  try { engine.add(obj, { owner }); }
  catch (err) { undo(); throw err; }
  return undo;
}

// One attachment per engine/object, with an independently removable claim per loader.
const claims = new WeakMap();

/**
 * Attach `obj` to `engine.scene` (unless already parented) and capture an ownership token
 * recording whether this build generation owns the scene attachment and `_things` entry.
 * @param {any} engine
 * @param {any} obj
 * @param {{ owner: string, id?: string, onAttachError?: (token: any, err: any) => void }} opts
 */
export function claimSceneTree(engine, obj, { owner, id, onAttachError = null } = {}) {
  if (!obj?.isObject3D) return null;
  const things = engine._things;
  const borrowedParent = !!obj.parent;
  const hadEntry = things?.byObj.get(obj) ?? null;
  let owned = claims.get(engine);
  if (!owned) claims.set(engine, owned = new WeakMap());
  let attachment = owned.get(obj);
  if (attachment) {
    attachment.count++;
    return { attachment, active: true };
  }
  attachment = { owner, borrowedParent, hadEntry, entry: null, count: 1 };
  owned.set(obj, attachment);   // added listeners may claim the same object synchronously
  const token = { attachment, active: true };
  if (!borrowedParent) {
    try {
      engine.add(obj, id !== undefined ? { owner, id } : { owner });
      if (!hadEntry) attachment.entry = things?.byObj.get(obj) ?? null;
    } catch (err) {
      if (!hadEntry) attachment.entry = things?.byObj.get(obj) ?? null;
      if (onAttachError) onAttachError(token, err);
      throw err;
    }
  }
  return token;
}

/**
 * Release a claimed scene tree (or an unattached late async build result when `token === null`).
 * - Idempotent per token (`token.active`): repeated unload/remove calls run custom dispose at most once.
 * - Handover-safe: never detaches or disposes an object already adopted by another live generation or borrowed from game code.
 * - Exception-safe: `finally` detaches any orphaned scene root and forgets the owned `_things` registration even if `runDispose` threw before or after unbinding.
 * @param {any} engine
 * @param {any} obj
 * @param {{
 *   token?: any,
 *   late?: boolean,
 *   isHandedOver?: ((obj: any) => boolean) | null,
 *   runDispose?: (() => void) | null,
 *   onError?: ((err: any) => void) | null,
 * }} [opts]
 */
export function releaseSceneTree(engine, obj, {
  token = null,
  late = false,
  removeWhenLate = false,
  isHandedOver = null,
  runDispose = null,
  onError = null,
} = {}) {
  if (!obj?.isObject3D) return;
  if (token) {
    if (!token.active) return;
    token.active = false;
    token = token.attachment;
    if (--token.count) return;
    claims.get(engine).delete(obj);
  }
  const things = engine._things;
  const currentEntry = things?.byObj.get(obj) ?? null;

  // Handover / borrow guards before running any teardown:
  if (isHandedOver?.(obj)) return;
  if (token) {
    if (token.entry && currentEntry && currentEntry !== token.entry) return;
  } else {
    // Late async build cancelled before claimSceneTree ran: if already parented or registered elsewhere, it is borrowed / adopted.
    if (obj.parent || currentEntry || claims.get(engine)?.has(obj)) return;
  }

  const ownsAttachment = token ? !token.borrowedParent : true;
  const ownsEntry = !!(token?.entry && currentEntry === token.entry && token.entry.owner === token.owner);

  if (!runDispose) {
    if ((!late || removeWhenLate) && ownsAttachment && (!token || !token.hadEntry)) {
      engine.remove(obj);
    }
    return;
  }

  try {
    runDispose();
  } catch (err) {
    if (onError) onError(err);
    else throw err;
  } finally {
    const afterEntry = things?.byObj.get(obj) ?? null;
    const reclaimedByCallback = !!(afterEntry && afterEntry !== token?.entry && afterEntry !== token?.hadEntry);
    const handedOver = claims.get(engine)?.has(obj) || !!isHandedOver?.(obj) || reclaimedByCallback;
    if (!handedOver && ownsAttachment) {
      if (obj.parent === engine.scene) {
        obj.removeFromParent();
        thawContent(obj);
      }
      if (!late && engine.phase !== 'disposed') {
        engine.rays?.forget(obj);
        engine._poses?.forget(obj);
        engine.audio?.forget(obj);
      }
    }
    if (!handedOver && ownsEntry && things?.byObj.get(obj) === token.entry) {
      things.forget(obj);
    }
  }
}
