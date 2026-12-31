// r188 keeps per-camera object history in VelocityNode's module. Use the
// same history with scratch uniforms. Never touch the current draw's
// previousModelWorldMatrix or retain a reference to a retired camera.
import { output, velocity } from 'three/tsl';
import VelocityNode from 'three/src/nodes/accessors/VelocityNode.js';
import { NodeUpdateType } from 'three/src/nodes/core/constants.js';

// NodeFrame calls updateReference even for OBJECT updates. A proxy or
// recorded draw must never stand in for its original callback targets.
// Capture the methods once. A patched prototype is shared by the public
// node and the scratch node, so comparing two live lookups is insufficient.
const { update, updateReference, getUpdateType, updateBefore, getUpdateBeforeType, updateAfter, getUpdateAfterType } = VelocityNode.prototype;
export function isStockVelocity(node) {
  return node === velocity && node.updateType === NodeUpdateType.OBJECT &&
    node.updateBeforeType === NodeUpdateType.NONE && node.updateAfterType === NodeUpdateType.NONE &&
    node.update === update && VelocityNode.prototype.update === update &&
    node.updateReference === updateReference && node.getUpdateType === getUpdateType &&
    node.updateBefore === updateBefore && node.getUpdateBeforeType === getUpdateBeforeType &&
    node.updateAfter === updateAfter && node.getUpdateAfterType === getUpdateAfterType;
}

// Only color and unmodified, unpacked motion are understood here. A
// shader writing additional guides or packing channels owns those writes.
export function ordinaryOutputs(r, outputs) {
  if (outputs?.output !== output) return false;
  const keys = Object.keys(outputs);
  if (keys.length === 1) return keys[0] === 'output' && outputs.velocity === undefined;
  return keys.length === 2 && Object.hasOwn(outputs, 'output') && Object.hasOwn(outputs, 'velocity') &&
    !r._precompilationState && !r.backend._compileScope && isStockVelocity(outputs.velocity);
}

const scratch = new WeakMap();

export function advanceVelocity(r, camera, list, first, end) {
  let state = scratch.get(r);
  if (!state) scratch.set(r, state = { node: new VelocityNode(), frame: {} });
  const { node, frame } = state;
  frame.camera = camera;
  frame.frameId = r._nodes.nodeFrame.frameId;
  node.projectionMatrix = velocity.projectionMatrix;
  let stable = true;
  try {
    for (let j = first; j < end; ++j) {
      const o = frame.object = list[j].object;
      node.update(frame);
      if (!node.previousModelWorldMatrix.value.equals(o.matrixWorld)) stable = false;
    }
  } finally {
    frame.camera = frame.object = node.projectionMatrix = null;
  }
  return stable;
}
