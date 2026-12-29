// renderer.frame：渲染图在 JS 这边的唯一入口（设计 docs/plans/done/2026-12-04-native-render-graph.md）。
// pass 的读写、别名、屏障、计时全在 C++（addon/graph*.cpp），JS 只声明 three 不知道的事：哪些节点这一帧关掉。
//
//   frame.gate(node, on, { why, standIn, outputs })  关 / 开一个节点（engine 自己建的效果节点，或者游戏交过来的）。
//     关：把它的 updateBefore 换成空函数（节点的 updateBeforeType 不动：three 在材质第一次编译时按这个值把节点登记进更新表，
//         编译时是 NONE 的节点以后再恢复也不会被调用，所以一开始就关着的节点后来打不开）；这一帧它不执行，材质不重编；
//         它的输出贴图在 C++ 里换成 1×1 常量替身（standIn：'white' | 'black' | 'zero'，默认 'zero'），读它的材质照常采样。
//     开：恢复原来的 updateBefore、撤掉替身。
//     交过来的节点开着时也是剪枝候选：C++ 发现它的输出只被已关掉的节点读，下一帧自动关掉它（原因写进 culled）。
//     outputs：它写的贴图，默认取 node.renderTarget 的颜色和深度贴图（PassNode、RTTNode）；别的节点要给出。
//   frame.standIn(texture, kind | null)  节点照跑，只把它的某张输出换成替身（一个 pass 出两样东西、只关其中一样时用）。
//   frame.describe()  = describe().frame：pass 表、计时、显存、屏障、culled。
import { native } from './addon.js';
import { codedError } from '../../engine/core/base/errorHints.js';

const noop = () => {};
function restore(node, gate) {
  if (gate.saved) Object.defineProperty(node, 'updateBefore', gate.saved);
  else delete node.updateBefore;
  gate.saved = undefined;
}
// The gate and stand-in tables in C++ are one per device, gates are one per renderer: the Frame whose set C++ holds now.
// With two windows the other one's set is in C++ after its frame, so this one resends, and does not take prunable keys computed for the other.
let gateOwner = null;

// Node hooks and the device table must move together, including to an empty renderer.
function takeGates(frame, gates, subs) {
  native.rgGates(gates, subs);
  if (gateOwner && gateOwner !== frame) {
    for (const [node, g] of gateOwner._gates) if (g.saved !== undefined) restore(node, g);
  }
  gateOwner = frame;
}

export class Frame {
  constructor(renderer) {
    this.renderer = renderer;
    this.mergedDraws = 0;
    this.trimmedInstances = 0;
    this._gates = new Map();      // node -> { key, on, why, standIn, outputs, auto: null | 原因, saved: 关之前实例上自己的 updateBefore（没有则 null） }
    this._standIns = new Map();   // texture -> kind
    this._nextKey = 1;
    this._sent = '';              // 上次交给 C++ 的内容（贴图 id 会因改尺寸变，所以每帧比一次）
    this._anyOff = false;
    this._changed = false;        // 本帧手动开关变过：C++ 手里的可剪候选是按旧开关算的，这一帧不收
  }

  gate(node, on, { why = '', standIn = 'zero', outputs = null } = {}) {
    if (!node || typeof node.updateBeforeType !== 'string') throw codedError('native-frame-gate', 'frame.gate wants a node that renders in updateBefore (PassNode, RTTNode, GTAONode, ...)');
    let g = this._gates.get(node);
    on = !!on;
    if (!g || outputs) {
      const rt = outputs ? null : node.renderTarget;
      const outs = outputs ?? (rt && [...rt.textures, rt.depthTexture].filter(Boolean));
      if (!outs?.length) throw codedError('native-frame-gate', `frame.gate: ${node.constructor.name} has no renderTarget, pass its output textures as { outputs }`);
      if (!g) {
        g = { key: this._nextKey++, auto: null, saved: undefined, ids: [] };
        this._gates.set(node, g);
      }
      if (!g.outputs || g.rt !== rt || g.outputs.length !== outs.length || outs.some((t, i) => t !== g.outputs[i])) {
        g.rt = rt;
        g.outputs = outputs ? outs.slice() : outs;
        this._changed = true;
      }
    }
    if (g.on !== on) this._changed = true;
    g.on = on; g.why = why; g.standIn = standIn;
  }

  /** Take a node out of the gate list (its owner is being disposed): the node gets its own updateBefore back and C++ stops hearing of its textures. */
  release(node) {
    const g = this._gates.get(node);
    if (!g) return;
    if (g.saved !== undefined) restore(node, g);
    this._gates.delete(node);
    this._changed = true;
  }

  standIn(texture, kind) {
    if (kind) this._standIns.set(texture, kind);
    else this._standIns.delete(texture);
  }

  dispose() {
    if (gateOwner === this) takeGates(null, [], []);
    this._gates.clear();
    this._standIns.clear();
  }

  /** 每帧开头（renderer.beginFrame，native.beginFrame 之后）：收 C++ 上一帧算出的可剪候选，把开关落到节点上，有变化才交给 C++ */
  update() {
    this.mergedDraws = 0;
    this.trimmedInstances = 0;
    if (!this._gates.size && !this._standIns.size) {
      if (gateOwner) takeGates(null, [], []);
      return;
    }
    const backend = this.renderer.backend;
    // 要换替身的贴图必须已经建好：一开始就关着的节点从没画过，它的输出要等读它的材质第一次绑定才建，那一帧就读到没初始化的内容
    // 属于渲染目标的输出要按渲染目标建（带「可画」标志）：当普通贴图建了，节点第一次打开时往里画就画不进去，读它的材质永远读到 0
    const ensured = (t, rt) => { if (backend.get(t).id === undefined) { if (rt) this.renderer.initRenderTarget(rt); else this.renderer.initTexture(t); } return backend.get(t).id; };
    const gates = [], subs = [];
    // Validate the previous frame's candidates against the whole graph before pruning any producer.
    for (const [node, g] of this._gates) {
      if (g.rt) {
        const rt = node.renderTarget;
        const { textures, depthTexture } = rt;
        if (g.rt !== rt || g.outputs.length !== textures.length + (depthTexture ? 1 : 0)
            || textures.some((t, i) => t !== g.outputs[i]) || (depthTexture && depthTexture !== g.outputs[textures.length])) {
          g.rt = rt;
          g.outputs = [...textures, depthTexture].filter(Boolean);
          this._changed = true;
        }
      }
      let n = 0;
      for (const t of g.outputs) {
        const id = !g.on && g.standIn ? ensured(t, g.rt) : backend.get(t).id;
        if (!g.on && g.standIn) subs.push(id, g.standIn);
        if (id === undefined) continue;
        if (g.ids[n] !== id) this._changed = true;
        g.ids[n++] = id;
      }
      if (n !== g.ids.length) { g.ids.length = n; this._changed = true; }
    }
    for (const [t, kind] of this._standIns) subs.push(ensured(t), kind);
    if (this._changed) {
      for (const g of this._gates.values()) g.auto = null;
    } else if (this._anyOff && gateOwner === this) {
      const prunable = native.rgPrunable();
      if (prunable) for (const [key, why] of prunable) {
        for (const g of this._gates.values()) if (g.key === key && g.on && !g.auto) g.auto = why;
      }
    }
    let anyOff = false;
    for (const [node, g] of this._gates) {
      const off = !g.on || !!g.auto;
      anyOff ||= off;
      gates.push({ key: g.key, on: !off, name: node.name || g.outputs[0]?.name || '', why: g.auto ?? g.why, outputs: g.ids });
    }
    const sig = JSON.stringify([gates, subs]);
    if (sig !== this._sent || gateOwner !== this || this._changed) {
      takeGates(this, gates, subs);
      this._sent = sig;
      for (const [node, g] of this._gates) {
        const off = !g.on || !!g.auto;
        if (off && g.saved === undefined) {
          g.saved = Object.getOwnPropertyDescriptor(node, 'updateBefore') ?? null;
          node.updateBefore = noop;
        } else if (!off && g.saved !== undefined) {
          restore(node, g);
        }
      }
    }
    this._changed = false;
    this._anyOff = anyOff;
  }

  // scene：本帧绘制记录的捷径数、走 three 原路径的数与原因前几名（src/scene/records.js）
  describe(totalsOnly = false) {
    const scene = this.renderer.records.summary();
    scene.mergedDraws = this.mergedDraws;
    scene.trimmedInstances = this.trimmedInstances;
    return { ...native.frameStats(totalsOnly), scene };
  }
}
