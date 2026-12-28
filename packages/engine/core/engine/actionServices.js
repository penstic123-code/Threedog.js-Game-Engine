import { Ops } from '../ops/Ops.js';
import { defineSkipOp } from '../time/skip.js';

export function installActions(e) {
  e.ops = new Ops(e);
  defineSkipOp(e);
  e._runtime.onReady = () => e.ops.allow(() => e.events.emit('engine:ready'));
}
