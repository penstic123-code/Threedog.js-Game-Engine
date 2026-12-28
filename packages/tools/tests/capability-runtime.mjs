// Capability runtime ownership & state projection tests (Batch 40):
// instantiates real PostFX objects (zero GPU) to verify _nativeOwner = null initialization, cross-instance isolation,
// Web render.post backward compatibility, and all 5 Native ownership/held states through real describeRender().
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';
const { resolveRenderProfile } = await import(pathToFileURL(join(ENGINE, 'render/renderProfile.js')).href);

export const name = 'capability runtime: real PostFX instances, five-state ownership table, Web shape preservation, and isolation';

function makeEngineWithRealPost(PostFX, Stacks, { nativeOwner = null, heldReason = null } = {}) {
  const engine = {
    _renderBase: { owned: true },
    _createParams: { picture: false },
    _oTone: { on: true },
    _ownFrame: { yielded: nativeOwner === 'game-draw' },
    _probeSets: [],
    _gameLights: { list: () => [] },
    _pixelSize: 0,
    _owned: new Map(),
    host: {
      surface: { ratio: () => 1 },
      canAdaptResolution: () => !nativeOwner,
      hasUpscaler: () => false,
    },
    view: { adaptive: { on: false, min: 0.5, max: 1, base: 1 } },
    dev: { viewMode: () => ({ mode: 'off' }) },
    events: { on: () => ({ remove() {} }), emit() {} },
    time: { now: () => 0 },
    camera: { isPerspectiveCamera: true, position: { x: 0, y: 0, z: 5 } },
    renderer: {
      isWebGPURenderer: true,
      toneMapping: 0,
      toneMappingExposure: 1,
      outputColorSpace: 'srgb',
      shadowMap: { enabled: false, type: 1 },
      info: { render: { frame: 0 } },
      getPixelRatio: () => 1,
      getSize: v => v.set(320, 180),
      render() {},
    },
    scene: { background: null, fog: null, fogNode: null, environment: null, environmentIntensity: 1, children: [] },
    gfx: { lights: {} },
  };
  const mod = new Stacks(engine);
  engine.mod = mod;
  mod.define('render.upscaler', { kind: 'value', base: 'off', save: false, settingsSet: true });
  mod.define('render.pixelRatio', { kind: 'value', base: 1, save: false });

  resolveRenderProfile({}, engine._createParams);
  const post = new PostFX(engine, { antialias: 'off' });
  engine.gfx.post = post;
  // No device in this fixture. Keep the real ownership and held-state decisions.
  if (nativeOwner === null) post._sync = () => {};
  else post._attachDriver({ owner: nativeOwner, held: () => heldReason, sync: () => null });
  return { engine, post };
}

const dummyBloom = () => ({
  name: 'bloom',
  slot: 'hdr',
  order: 810,
  params: { strength: 0.25 },
  node: input => input,
});

export async function run({ check }) {
  const { describeRender } = await import(pathToFileURL(join(ENGINE, 'core/inspect/describeRender.js')).href);
  const { PostFX } = await import(pathToFileURL(join(ENGINE, 'render/PostFX.js')).href);
  const { Stacks } = await import(pathToFileURL(join(ENGINE, 'core/ops/stacks.js')).href);

  // Real PostFX constructor initializes _nativeOwner = null (not a tautological typeof check).
  const web = makeEngineWithRealPost(PostFX, Stacks, { nativeOwner: null });
  check('real PostFX constructor initializes _nativeOwner to null', web.post._nativeOwner === null, String(web.post._nativeOwner));
  const webFx = web.post.add(dummyBloom());
  const webRow = describeRender(web.engine).post.find(p => p.name === 'bloom');
  check('Web render.post on real PostFX preserves legacy shape without requested/pipelineOwner',
    webFx.enabled === true && webRow?.on === true && !('requested' in webRow) && !('pipelineOwner' in webRow),
    JSON.stringify(webRow));

  // State 1 & State 2: real PostFX with nativeOwner='game-draw' toggled off vs on.
  const drawReason = 'native game draw owns the pipeline (createEngine({ draw }))';
  const drawCase = makeEngineWithRealPost(PostFX, Stacks, { nativeOwner: 'game-draw', heldReason: drawReason });
  const drawFx = drawCase.post.add(dummyBloom());
  const state2 = describeRender(drawCase.engine).post.find(p => p.name === 'bloom');
  check('State 2 (on + game-draw): requested=true, on=false, preserves real held reason',
    state2.requested === true && state2.on === false && state2.pipelineOwner === 'game-draw' && state2.held === drawReason,
    JSON.stringify(state2));

  drawFx.enabled = false;
  const state1 = describeRender(drawCase.engine).post.find(p => p.name === 'bloom');
  check('State 1 (off + game-draw): requested=false, on=false, no held conflict',
    state1.requested === false && state1.on === false && state1.pipelineOwner === 'game-draw' && !state1.held,
    JSON.stringify(state1));

  // State 3: real PostFX with nativeOwner='quality' and device/ray block reason.
  const blockReason = 'per-pixel ray GI already carries the occlusion';
  const blockedCase = makeEngineWithRealPost(PostFX, Stacks, { nativeOwner: 'quality', heldReason: blockReason });
  blockedCase.post.add(dummyBloom());
  const state3 = describeRender(blockedCase.engine).post.find(p => p.name === 'bloom');
  check('State 3 (on + quality blocked): requested=true, on=false, preserves block reason',
    state3.requested === true && state3.on === false && state3.pipelineOwner === 'quality' && state3.held === blockReason,
    JSON.stringify(state3));

  // State 4: real PostFX with nativeOwner='quality' and no block.
  const qualityCase = makeEngineWithRealPost(PostFX, Stacks, { nativeOwner: 'quality', heldReason: null });
  qualityCase.post.add(dummyBloom());
  const state4 = describeRender(qualityCase.engine).post.find(p => p.name === 'bloom');
  check('State 4 (on + quality unblocked): requested=true, on=true, pipelineOwner=quality, no gpuExecuted claim',
    state4.requested === true && state4.on === true && state4.pipelineOwner === 'quality' && !state4.held && !('gpuExecuted' in state4),
    JSON.stringify(state4));

  // State 5: fresh default PostFX constructed AFTER a game-draw instance never inherits _nativeOwner or _held.
  const freshDefault = makeEngineWithRealPost(PostFX, Stacks, { nativeOwner: null, heldReason: null });
  freshDefault.post.add(dummyBloom());
  const freshRow = describeRender(freshDefault.engine).post.find(p => p.name === 'bloom');
  check('State 5 (recreated real PostFX instance): resets _nativeOwner=null and inherits no previous _held',
    freshDefault.post._nativeOwner === null && freshRow.on === true && !freshRow.held && !('pipelineOwner' in freshRow),
    JSON.stringify(freshRow));
}
