import { AttributeType } from 'three/src/renderers/common/Constants.js';
import { DRAW_FIRST_INSTANCE } from '../CommandStream.js';
import { runMemberEligible, writeRunMatrix } from './meshRuns.js';
import { releaseRun } from './viewChanges.js';

// A retained run owns its proxy until release. The matrix must be a real
// vertex stream of this packet, not a uniform or a shared allocation.
function writable(r, view, head, run) {
  const bindings = view.bindings, entry = bindings.entries.get(head);
  if (!run || !entry?.merged || entry.pending || !r._meshRuns.retained.has(run.release)) return false;
  const { rec } = entry, { mesh, sources } = run, a = mesh.instanceMatrix;
  if (rec.dead || rec.ro.object !== mesh || rec.cls.velocity || rec.state !== entry.state ||
      mesh.count !== sources.length || rec.instanceCount !== mesh.count ||
      rec.draw[4] !== mesh.count || rec.draw[6] || (rec.draw[1] & DRAW_FIRST_INSTANCE) ||
      a.itemSize !== 16 || a.count < mesh.count || a.updateRanges.length ||
      !(a.array instanceof Float32Array) || a.array.length < mesh.count * 16) return false;
  for (let i = 0; i < rec.draw[9]; ++i) {
    if (rec.attrs[3 * i] !== a) continue;
    const buffer = entry.buffers[i + 1], data = r._attributes.has(a) && r._attributes.get(a);
    return data && data.version === a.version && data.generation === rec.attrs[3 * i + 2] &&
      buffer === r.backend.get(a) && buffer.id === rec.draw[11 + i] &&
      bindings.exclusiveBuffer(buffer) && buffer.viewReaders?.size === 1 && buffer.viewReaders.has(bindings);
  }
  return false;
}

// Native selection already matched every source in exact draw order.
// Validate every changed group before mutating even the first proxy.
export function updateRuns(r, view, pairs) {
  if (!pairs.length) return;
  if (!view.bindings?.valid || r.getMRT()?.outputNodes?.velocity) return pairs[0];
  for (let i = 0; i < pairs.length;) {
    const head = pairs[i], run = view.runs?.get(head);
    if (!writable(r, view, head, run)) return head;
    let previous = -1;
    do {
      const index = pairs[i + 1], source = run.sources[index];
      if (!source || index <= previous || source.geometry !== run.mesh.geometry ||
          !runMemberEligible(source)) return head;
      const e = source.matrixWorld.elements;
      for (let j = 0; j < 16; ++j) if (!Number.isFinite(Math.fround(e[j]))) return head;
      previous = index;
      i += 2;
    } while (pairs[i] === head);
  }
  try {
    for (let i = 0; i < pairs.length;) {
      const head = pairs[i], { mesh, sources } = view.runs.get(head), a = mesh.instanceMatrix;
      let range;
      do {
        const index = pairs[i + 1], offset = index * 16;
        if (writeRunMatrix(mesh, index, sources[index])) {
          if (range && range.start + range.count === offset) range.count += 16;
          else {
            a.addUpdateRange(offset, 16);
            range = a.updateRanges.at(-1);
          }
        }
        i += 2;
      } while (pairs[i] === head);
      if (range) {
        a.needsUpdate = true;
        r._attributes.update(a, AttributeType.VERTEX);
      }
    }
  } catch (error) {
    // An upload exception may have recorded a partial write. Never replay
    // this view again, even if the caller recovers from the frame error.
    view.bindings.invalidateResource();
    throw error;
  }
}

// Cold path only. MeshRuns has already decided which sources can be
// grouped in this exact projection. Keep unaffected packets and retire
// only a replaced proxy or individual draws absorbed by a new run.
function sameProxy(old, mesh, list, first) {
  if (!old || old.sources.length !== mesh.count) return false;
  const a = old.mesh.instanceMatrix.array, b = mesh.instanceMatrix.array;
  for (let i = 0; i < mesh.count; ++i) {
    if (old.sources[i] !== list[first + i].object) return false;
    const end = (i + 1) * 16;
    for (let j = end - 16; j < end; ++j)
      if (!Object.is(a[j], b[j])) return false;
  }
  return true;
}

export function reconcileRuns(view, plan, slotOf) {
  const removed = plan.retire ?? new Set();
  if (view.rejectedSlot !== undefined) removed.add(view.rejectedSlot);
  if (!plan.partial && view.runs) for (const head of view.runs.keys()) removed.add(head);
  if (plan.runs) for (const [first, mesh] of plan.runs) {
    const head = slotOf(plan.visible[first].object);
    // A native membership rejection can also mean a changed source
    // matrix rounded back to the same float32 value. Refresh its version.
    if (view.rejectedSlot !== head && sameProxy(view.runs?.get(head), mesh, plan.visible, first)) {
      removed.delete(head);
      continue;
    }
    for (let i = first; i < first + mesh.count; ++i) {
      const slot = slotOf(plan.visible[i].object);
      if (view.bindings.entries.has(slot)) removed.add(slot);
    }
  }
  for (const slot of removed) {
    if (!view.bindings.remove(slot)) return null;
    releaseRun(view, slot);
  }
  return Uint32Array.from(removed);
}
