// aoCore.indirectAO hands back everything it built for the caller to dispose: the prepass's stand-in material included
// (three's PassNode.dispose frees only its render target, so a material left out of the list would leak on every rebuild of the AO).
import { indirectAO } from '../../render/aoCore.js';
import { RESERVED_LAYERS } from '../../render/layers.js';

const url = '/tests/threads/';

/** Fakes for the injected three / TSL pieces: only what indirectAO touches, and a live count of materials not yet disposed. */
function fakes() {
  const live = new Set(); let seen = -1;
  class NodeMaterial { constructor() { live.add(this); } dispose() { live.delete(this); } }
  const node = () => ({ sample: () => ({ r: {} }), setResolutionScale() {}, getTextureNode: () => ({}), dispose() {} });
  const tsl = { mrt: () => ({}), normalView: {}, rtt: node, screenUV: {}, context: () => ({}), mix: () => ({}), float: () => ({}) };
  const pass = (scene, cam) => ({ ...node(), setMRT() {}, updateBefore() { seen = cam.layers.mask; }, getTextureNode: () => ({}), dispose() {} });
  const gtao = () => ({ ...node(), resolutionScale: 1 });
  return { live, get seen() { return seen; }, opts: { tsl, three: { NodeMaterial, DoubleSide: 2 }, pass, gtao, denoise: null } };
}

export const specs = [{
  name: 'aoCore: the prepass stand-in material is in the release list, so rebuilding the AO leaves no material behind',
  url,
  async run({ check }) {
    const { live, opts } = fakes();
    const first = indirectAO({}, {}, opts);
    check('the stand-in material is one of the nodes to dispose', first.nodes.includes(first.prePass.overrideMaterial));
    // the occlusion test boxes are off in the prepass's own render (native and 3.x alike), and back on after it
    const box = 1 << RESERVED_LAYERS.occlusionBox, cam = { layers: { mask: 1 | box, disable(l) { this.mask &= ~(1 << l); } } };
    const probe = fakes(), made = indirectAO({}, cam, probe.opts);
    made.prePass.updateBefore({});
    check('the prepass render has the box layer off, and it is restored after', (probe.seen & box) === 0 && cam.layers.mask === (1 | box), `during ${probe.seen}, after ${cam.layers.mask}`);
    for (const n of first.nodes) n.dispose?.();
    for (let i = 0; i < 5; i++) for (const n of indirectAO({}, {}, opts).nodes) n.dispose?.();
    check('after six builds and disposals no stand-in material is alive', live.size === 0, `live ${live.size}`);
  },
}];
