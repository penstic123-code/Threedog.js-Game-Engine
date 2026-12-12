// exposureCore: while min = max the exposure has one possible value, so the metering draws (luminance sample, histogram) are skipped and the adapt pass
// writes the value as is, not eased by dt. Node test with stand-in TSL and render classes: it counts which full-screen draws a frame submits.
import { exposureNode, exposureState } from '../../render/exposureCore.js';

const url = '/tests/threads/';

/** A node stand-in that answers every chained call with itself, but keeps what the code assigns to it (updateBefore, value). */
function node() {
  const own = {};
  const self = new Proxy(() => self, {
    get(_, k) { return k in own ? own[k] : k === 'then' ? undefined : self; },
    set(_, k, v) { own[k] = v; return true; },
    apply() { return self; },
  });
  return self;
}

function rig() {
  const uniforms = [];
  const drawn = [];
  class RenderTarget { constructor() { this.texture = {}; } dispose() {} }
  class NodeMaterial { dispose() {} }
  class QuadMesh { constructor(m) { this.material = m; } render() { drawn.push(this.material); } }
  const tsl = new Proxy({}, { get: (_, k) => k === 'uniform' ? v => { const u = Object.assign(node(), { value: v }); uniforms.push(u); return u; } : () => node() });
  const three = { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType: 1, FloatType: 2, NearestFilter: 3 };
  const S = exposureState(three);
  const val = v => ({ value: v });
  const p = { key: val(0.18), speedUp: val(1), speedDown: val(3), min: val(0.25), max: val(4), pivot: val(0.18), keepDark: val(0.4), keepBright: val(0.2) };
  // texture() hands out the node whose updateBefore the frame calls: the last one made is exposureNode's `cur`
  const made = [];
  const wrapped = new Proxy(tsl, { get: (t, k) => k === 'texture' ? (...a) => { const n = t.texture(...a); made.push(n); return n; } : t[k] });
  const e = exposureNode(node(), { tsl: wrapped, three, p, S, now: () => 0, borrow: (r, f) => f() });
  const cur = made.find(n => n.updateBeforeType === 'frame');
  return { p, drawn, uniforms, frame: () => { drawn.length = 0; cur.updateBefore({ renderer: { setRenderTarget() {} } }); return drawn.length; }, e };
}

export const specs = [{
  name: 'exposureCore: with min = max the metering draws are skipped and the adapt pass writes the pinned value as is',
  url,
  async run({ check }) {
    const { p, frame, uniforms } = rig();
    const pinnedU = uniforms.at(-1);   // the last uniform exposureNode makes is the pinned flag
    check('a free range draws sample, histogram and adapt (3 draws), pinned flag 0', frame() === 3 && pinnedU.value === 0, `flag ${pinnedU.value}`);
    p.min.value = p.max.value = 1;
    check('min = max draws the adapt pass alone, pinned flag 1', frame() === 1 && pinnedU.value === 1, `flag ${pinnedU.value}`);
    p.max.value = 4;
    check('widening the range again meters again at once', frame() === 3 && pinnedU.value === 0);
  },
}];
