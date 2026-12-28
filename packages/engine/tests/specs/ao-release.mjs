// aoCore.indirectAO hands back everything it built for the caller to dispose: the prepass's stand-in material included
// (three's PassNode.dispose frees only its render target, so a material left out of the list would leak on every rebuild of the AO).
import { Layers, Mesh, MeshBasicMaterial, MeshStandardNodeMaterial, NodeMaterial, PerspectiveCamera, Scene, Texture, WebGPURenderer } from 'three/webgpu';
import * as tsl from 'three/tsl';
import { indirectAO } from '../../render/aoCore.js';
import { copyCoverage, followCutouts } from '../../render/passCompile.js';
import { RESERVED_LAYERS } from '../../render/layers.js';

const url = '/tests/threads/';

/** Fakes for the injected three / TSL pieces: only what indirectAO touches, and a live count of materials not yet disposed. */
function fakes() {
  const live = new Set(); let seen = -1;
  class NodeMaterial { constructor() { live.add(this); } dispose() { live.delete(this); } }
  const node = () => ({ setResolutionScale() {}, getTextureNode: () => tsl.texture(new Texture()), dispose() {} });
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
}, {
  name: 'aoCore: TSL color and mask nodes see the current source map on the guide',
  url,
  async run({ check }) {
    const a = new Texture(), b = new Texture(), guide = new NodeMaterial();
    const source = new MeshStandardNodeMaterial({ map: a, alphaTest: .5 });
    source.colorNode = tsl.materialColor;
    for (const map of [a, b, a]) {
      source.map = map;
      copyCoverage(guide, source, tsl.materialOpacity);
      check('materialColor retains its color and map references', guide.colorNode === source.colorNode &&
        guide.color === source.color && guide.map === map);
    }
    source.alphaTest = 0;
    source.colorNode = null;
    source.maskNode = tsl.materialColor.a.greaterThan(.5);
    copyCoverage(guide, source, tsl.materialOpacity);
    check('a mask alone can read materialColor', guide.maskNode === source.maskNode && guide.map === a);
    source.maskNode = null;
    copyCoverage(guide, source, tsl.materialOpacity);
    check('a solid neighbour keeps no color, mask or map references', !guide.color && !guide.map && !guide.maskNode);
    source.dispose(); guide.dispose(); a.dispose(); b.dispose();
  },
}, {
  name: 'aoCore: the real PassNode restores an outer draw on failure and retry',
  url,
  async run({ check }) {
    const scene = new Scene(), camera = new PerspectiveCamera(), pass = tsl.pass(scene, camera);
    const guide = pass.overrideMaterial = new NodeMaterial(), outer = new MeshBasicMaterial();
    const layers = new Layers(); layers.set(3);
    pass.setLayers(layers);
    pass.name = 'guide'; pass.transparent = false; pass.lighting = {};
    pass.contextNode = tsl.context({});
    pass.setMRT(tsl.mrt({ output: tsl.normalView }));
    followCutouts(pass, tsl.materialOpacity);
    // Use r188's actual target / MRT setters (setting only the target resets its slice).
    const r = Object.create(WebGPURenderer.prototype), setTarget = r.setRenderTarget;
    const target = {}, mrt = {}, context = tsl.context({}), lighting = {}, handler = () => {};
    const failure = Error('first guide draw');
    let sets = 0, fail = true;
    r.getDrawingBufferSize = size => size.set(8, 8);
    r.setRenderTarget = (...args) => { sets++; setTarget.apply(r, args); };
    r.render = () => {
      check('the guide was active inside render', r.getRenderTarget() === pass.renderTarget && r.getMRT() === pass.getMRT() &&
        scene.overrideMaterial === guide && scene.name === pass.name && camera.layers.mask === layers.mask &&
        r.lighting === pass.lighting && r.contextNode !== context && !r.transparent && r.opaque);
      if (fail) {
        r._handleObjectFunction = r._renderObjectDirect;
        r._currentRenderObjectFunction = r.getRenderObjectFunction();
        throw failure;
      }
    };
    function enter(face, mip) {
      scene.name = 'outer'; scene.overrideMaterial = outer; camera.layers.mask = 1;
      r.setRenderTarget(target, face, mip); r.setMRT(mrt); r.setRenderObjectFunction(handler);
      r._handleObjectFunction = r._currentRenderObjectFunction = handler;
      r.contextNode = context; r.lighting = lighting;
      r.autoClear = r.autoClearColor = r.autoClearDepth = r.autoClearStencil = r.opaque = false;
      r.transparent = true;
      sets = 0;
    }
    const restored = (face, mip) => r.getRenderTarget() === target && r.getActiveCubeFace() === face &&
      r.getActiveMipmapLevel() === mip && r.getMRT() === mrt && r.contextNode === context && r.lighting === lighting &&
      !r.autoClear && !r.autoClearColor && !r.autoClearDepth && !r.autoClearStencil && !r.opaque && r.transparent &&
      scene.name === 'outer' && scene.overrideMaterial === outer && camera.layers.mask === 1 &&
      r.getRenderObjectFunction() === handler && r._handleObjectFunction === handler && r._currentRenderObjectFunction === handler;
    try {
      enter(4, 2);
      let error;
      try { pass.updateBefore({ renderer: r }); } catch (e) { error = e; }
      check('failure propagates intact and restores pass and renderer state', error === failure && restored(4, 2));
      fail = false;
      if (!restored(4, 2)) enter(4, 2); // isolate the normal path if failure recovery broke
      pass.updateBefore({ renderer: r });
      check('successful retry retains the outer cube face and mip level', restored(4, 2));
      enter(0, 0);
      pass.updateBefore({ renderer: r });
      check('a normal draw adds no extra target changes', restored(0, 0) && sets === 2);
    } finally { pass.dispose(); guide.dispose(); outer.dispose(); }
  },
}, {
  name: 'aoCore: per-object cutouts follow onBeforeRender through nested and failed guide draws',
  url,
  async run({ check }) {
    // Use Three's real callback / override ordering. Only the final GPU submission is a spy.
    const scene = new Scene(), guide = new NodeMaterial(), map = new Texture();
    const shared = new MeshBasicMaterial({ alphaTest: 0.5 }), a = new Mesh(undefined, shared), b = new Mesh(a.geometry, shared);
    const solid = new Mesh(a.geometry, new MeshBasicMaterial());
    const rows = [];
    let custom = 0, draws = 0;
    const renderer = {
      renderObject: WebGPURenderer.prototype.renderObject,
      _currentSourceMaterial: null,
      _renderObjectDirect(o, m) {
        rows.push([o === a ? 'a' : o === b ? 'b' : 'solid', m.opacity, m.map === map, m.alphaTest]);
      },
      getRenderObjectFunction() { return this.custom; },
      setRenderObjectFunction(fn) { this.custom = fn; },
      custom(...args) { custom++; this.renderObject(...args); },
    };
    const direct = renderer._renderObjectDirect, original = renderer.custom;
    renderer._handleObjectFunction = direct;
    function draw(o) { renderer.custom(o, scene, {}, o.geometry, o.material, null, null); }
    const pass = {
      scene, overrideMaterial: guide,
      updateBefore() {
        const previous = renderer._handleObjectFunction, override = scene.overrideMaterial, priorDraw = renderer._currentRenderObjectFunction;
        renderer._handleObjectFunction = renderer._renderObjectDirect;
        renderer._currentRenderObjectFunction = renderer.custom;
        scene.overrideMaterial = guide;
        draw(a); draw(b); draw(solid);
        // As in r188, a thrown callback skips the normal PassNode / renderer restore.
        scene.overrideMaterial = override;
        renderer._handleObjectFunction = previous;
        renderer._currentRenderObjectFunction = priorDraw;
      },
    };
    followCutouts(pass, tsl.materialOpacity);
    check('a fresh solid guide has the same map slot as a compiled solid', guide.map === null);
    for (const transparent of [undefined, null, false, true]) {
      const shadow = { transparent };
      copyCoverage(shadow, solid.material);
      check('missing transparency shares one key and explicit blend flags survive: ' + transparent,
        shadow.transparent === (transparent ?? null));
    }
    a.onBeforeRender = () => { draws++; shared.opacity = .49; shared.map = map; };
    b.onBeforeRender = () => { draws++; shared.opacity = .51; shared.map = null; };
    for (let i = 0; i < 2; i++) pass.updateBefore({ renderer });
    const expected = [['a', .49, true, .5], ['b', .51, false, .5], ['solid', 1, false, 0]];
    check('each draw uses its own post-callback opacity and map, including a solid neighbour',
      JSON.stringify(rows) === JSON.stringify([...expected, ...expected]), JSON.stringify(rows));
    check('custom draw and source callbacks run exactly once', custom === 6 && draws === 4);
    let inside = false, restored = false;
    const beforeB = b.onBeforeRender;
    b.onBeforeRender = () => {
      if (!inside) {
        inside = true;
        pass.updateBefore({ renderer });
        restored = guide.opacity === .49 && guide.map === map;
        inside = false;
      }
      beforeB();
    };
    pass.updateBefore({ renderer });
    check('re-entering this guide restores the outer group before the next callback returns',
      restored && renderer.custom === original && guide.map == null && guide.opacity === 1);
    rows.length = 0;
    const nested = new Scene();
    b.onBeforeRender = () => {
      renderer.custom(solid, nested, {}, solid.geometry, solid.material, null, null);
      throw new Error('guide test');
    };
    let error;
    try { pass.updateBefore({ renderer }); } catch (e) { error = e; }
    check('nested draws keep their original material and exceptions leave no guide hook or cutout behind',
      error?.message === 'guide test' && rows.length === 2 && rows[1][1] === 1 && !rows[1][2] &&
      renderer.custom === original && renderer._renderObjectDirect === direct && renderer._handleObjectFunction === direct &&
      renderer._currentRenderObjectFunction === undefined && scene.overrideMaterial === null &&
      guide.map == null && guide.opacity === 1 && guide.opacityNode === null);
    a.geometry.dispose(); shared.dispose(); solid.material.dispose(); guide.dispose(); map.dispose();
  },
}];
