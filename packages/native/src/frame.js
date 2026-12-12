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
// The gate and stand-in tables in C++ are one per device, gates are one per renderer: the Frame whose set C++ holds now.
// With two windows the other one's set is in C++ after its frame, so this one resends, and does not take prunable keys computed for the other.
let gateOwner = null;

export class Frame {
  constructor(renderer) {
    this.renderer = renderer;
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
    if (!g) {
      const outs = outputs ?? (node.renderTarget ? [...node.renderTarget.textures, node.renderTarget.depthTexture].filter(Boolean) : null);
      if (!outs?.length) throw codedError('native-frame-gate', `frame.gate: ${node.constructor.name} has no renderTarget, pass its output textures as { outputs }`);
      g = { key: this._nextKey++, on: true, why: '', standIn, outputs: outs, rt: outputs ? null : node.renderTarget ?? null, auto: null, saved: undefined };
      this._gates.set(node, g);
    }
    on = !!on;
    if (g.on !== on) {
      // 手动开关一变，自动剪掉的全部撤销、从头推导：被剪的节点可能正是刚打开的那个要读的
      for (const x of this._gates.values()) x.auto = null;
      this._changed = true;
    }
    g.on = on; g.why = why; g.standIn = standIn;
  }

  /** Take a node out of the gate list (its owner is being disposed): the node gets its own updateBefore back and C++ stops hearing of its textures. */
  release(node) {
    const g = this._gates.get(node);
    if (!g) return;
    if (g.saved !== undefined) { if (g.saved) Object.defineProperty(node, 'updateBefore', g.saved); else delete node.updateBefore; }
    this._gates.delete(node);
    this._changed = true;
  }

  standIn(texture, kind) {
    if (kind) this._standIns.set(texture, kind);
    else this._standIns.delete(texture);
  }

  /** 每帧开头（renderer.beginFrame，native.beginFrame 之后）：收 C++ 上一帧算出的可剪候选，把开关落到节点上，有变化才交给 C++ */
  update() {
    if (!this._gates.size && !this._standIns.size && !this._sent) return;
    if (this._anyOff && !this._changed && gateOwner === this) {
      const prunable = native.rgPrunable();
      if (prunable) for (const [key, why] of prunable) {
        for (const g of this._gates.values()) if (g.key === key && g.on && !g.auto) g.auto = why;
      }
    }
    this._changed = false;
    const backend = this.renderer.backend;
    const idOf = t => backend.get(t).id;
    // 要换替身的贴图必须已经建好：一开始就关着的节点从没画过，它的输出要等读它的材质第一次绑定才建，那一帧就读到没初始化的内容
    // 属于渲染目标的输出要按渲染目标建（带「可画」标志）：当普通贴图建了，节点第一次打开时往里画就画不进去，读它的材质永远读到 0
    const ensured = (t, rt) => { if (backend.get(t).id === undefined) { if (rt) this.renderer.initRenderTarget(rt); else this.renderer.initTexture(t); } return backend.get(t).id; };
    const gates = [], subs = [];
    let anyOff = false;
    for (const [node, g] of this._gates) {
      const off = !g.on || !!g.auto;
      anyOff ||= off;
      // shortcut: 关节点靠把实例自己的 updateBefore 换成 noop（updateBeforeType 在着色器编译时就被收进渲染对象，运行时改它不生效，three 没有节点开关；它和上面灯光的两处不在同一个决定点，没有一个钩子能统一），three 改了 updateBefore 的调用方式就失效；长期给 three 提节点 enable 开关
      if (off && g.saved === undefined) { g.saved = Object.getOwnPropertyDescriptor(node, 'updateBefore') ?? null; node.updateBefore = noop; }
      else if (!off && g.saved !== undefined) { if (g.saved) Object.defineProperty(node, 'updateBefore', g.saved); else delete node.updateBefore; g.saved = undefined; }
      const ids = g.outputs.map(idOf).filter(id => id !== undefined);
      gates.push({ key: g.key, on: !off, name: node.name || g.outputs[0].name || '', why: g.auto ?? g.why, outputs: ids });   // 名字跟 pass 表一致：节点名，否则输出贴图名
      // 自动剪掉的不需要替身：读它的都已经关了
      if (off && !g.auto && g.standIn) for (const t of g.outputs) subs.push(ensured(t, g.rt), g.standIn);
    }
    for (const [t, kind] of this._standIns) subs.push(ensured(t), kind);
    this._anyOff = anyOff;
    const sig = JSON.stringify([gates, subs]);
    if (sig !== this._sent || gateOwner !== this) { native.rgGates(gates, subs); this._sent = sig; gateOwner = this; }
  }

  // scene：本帧绘制记录的捷径数、走 three 原路径的数与原因前几名（src/scene/records.js）
  describe() { return { ...native.frameStats(), scene: this.renderer.records.summary() }; }
}
