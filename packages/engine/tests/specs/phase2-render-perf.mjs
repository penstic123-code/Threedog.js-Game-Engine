// [guard] Phase 2 render & perf upgrades: occlusion onBeforeDraw + scissor cache, WebGPU outline MRT normal reuse & dynamic needsBuffers,
// dof dynamic If early-out, MRT byte budget & ao levels, CSM cross-cascade bias/normalBias scaling, lightPool Top-K assign & duskCount,
// impostor RGBA8 + IGN, sky dithering, and post handRolled hint.
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { Occlusion } from '../../render/occlusion.js';
import { syncProjection } from '../../render/backend.js';
import { PostFX, handRolled as postHandRolled } from '../../render/PostFX.js';
import { createCascades, dropCascades, CascadeNode } from '../../render/cascades.tsl.js';
import { syncChain } from '../../render/fx/postWebGPU.tsl.js';
import { outline } from '../../../post-effects/outline.js';
import { dof } from '../../../post-effects/dof.js';
import { ao } from '../../render/fx/ao.tsl.js';
import { lightPool } from '../../modules/lights/index.js';

function mockTslRecorder(takeBranch = true) {
  const calls = { fn: 0, if: 0, level0: 0 };
  const makeNode = (tag = 'n') => {
    const proxy = new Proxy(() => proxy, {
      get(_, prop) {
        if (prop === 'isNode') return true;
        if (prop === 'then') return undefined;
        if (prop === 'level') return v => { if (v === 0) calls.level0++; return proxy; };
        if (prop === 'value') return 1;
        return proxy;
      },
      apply() { return proxy; },
    });
    return proxy;
  };
  const node = makeNode();
  const T = new Proxy({}, {
    get(_, prop) {
      if (prop === 'Fn') return fn => () => { calls.fn++; return fn(); };
      if (prop === 'If') return (cond, body) => { calls.if++; if (takeBranch) body(); return node; };
      if (prop === 'screenUV' || prop === 'screenSize' || prop === 'time') return node;
      return (...args) => {
        if (prop === 'uniform') {
          const u = { value: args[0] };
          const pu = new Proxy(u, { get(t, k) { if (k === 'onRenderUpdate') return () => pu; return k in t ? t[k] : node; } });
          return pu;
        }
        return node;
      };
    },
  });
  return { T, node, calls };
}

// warnOnce says a warning once per page (core/base/validate.js), and this item is run more than once in one process: only the first run sees the dusk warning
// printed, so the later ones count it as said by the earlier one
let duskSaid = false;
export const specs = [
  {
    name: '[guard] phase2 render perf (Node unit checks): occlusion hook, WebGPU outline MRT & dof If & MRT byte budget & ao levels, CSM bias scaling, lightPool Top-K, sky dithering, impostor, post handRolled',
    notRealWebGPU: 'Node unit checks; draws nothing',
    url: '/tests/threads/',
    async run({ check }) {
      // 1. Occlusion draws its culling in the pre-draw hook (engine.onBeforeDraw), not an onRender hook (which takes the renderer)
      let beforeDrawCalls = 0, onRenderCalls = 0;
      const occ = new Occlusion({
        camera: new THREE.PerspectiveCamera(),
        scene: new THREE.Scene(),
        renderer: { getContext: () => ({ isContextLost: () => true }) },
        events: { on: () => ({ remove() {} }) },
        onBeforeDraw: () => { beforeDrawCalls++; return { remove() {} }; },
        onRender: () => { onRenderCalls++; return { remove() {} }; },
      });
      occ.enabled = true; occ.dispose();
      check('Occlusion registers on onBeforeDraw', beforeDrawCalls === 1 && onRenderCalls === 0, JSON.stringify({ beforeDrawCalls, onRenderCalls }));

      // 3. WebGPU outline functional needsBuffers + MRT normal reuse (zero extra scene pass)
      const outDepth = outline({ mode: 'depth' });
      const outNormal = outline({ mode: 'normal' });
      const outBoth = outline({ mode: 'both' });
      const nbDepth = outDepth.needsBuffers(outDepth.params);
      const nbNormal = outNormal.needsBuffers(outNormal.params);
      const nbBoth = outBoth.needsBuffers(outBoth.params);
      const { T, node } = mockTslRecorder(false);
      let extraPassCount = 0, mrtSamples = 0;
      const mrtNormalTex = { sample: () => { mrtSamples++; return node; } };
      const mkCtx = () => ({
        tsl: T, fx: { noise: () => node },
        display: { pass: () => { extraPassCount++; return { getTextureNode: () => ({ sample: () => node }), updateBefore() {}, dispose() {}, setLayers() {} }; } },
        scenePass: { getTextureNode: () => ({ sample: () => node }) },
        buffer: b => (b === 'normal' ? mrtNormalTex : null),
        scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(),
        params: outNormal.params, p: new Proxy({}, { get: () => node }), borrowRenderer: (_, fn) => fn(),
      });
      outNormal.node(node, mkCtx());
      const innerSamples = mrtSamples;
      outNormal.node(node, { ...mkCtx(), tsl: mockTslRecorder().T });
      const fractionalSamples = mrtSamples - innerSamples;
      check('outline declares functional needsBuffers and reuses MRT normal without extra scene pass',
        nbDepth === undefined && nbNormal?.join() === 'normal' && nbBoth?.join() === 'normal' && extraPassCount === 0 && innerSamples === 5 && fractionalSamples === 10,
        JSON.stringify({ nbDepth, nbNormal, nbBoth, extraPassCount, innerSamples, fractionalSamples }));

      // 4. WebGPU dof() uses Fn + If dynamic branch early-out and level(0) texture sampling
      const recDof = mockTslRecorder();
      dof().node(recDof.node, {
        tsl: recDof.T,
        display: { texture: () => ({ sample: () => recDof.node }) },
        scenePass: { getTextureNode: () => ({ sample: () => recDof.node }) },
        camera: new THREE.PerspectiveCamera(),
        p: new Proxy({}, { get: () => recDof.node }),
      });
      check('dof WebGPU node uses Fn + If early-out and level(0) samples inside non-uniform branch',
        recDof.calls.fn === 1 && recDof.calls.if === 1 && recDof.calls.level0 === 15, JSON.stringify(recDof.calls));

      // 5. MRT byte budget compression (diffuse + metalRough = 4B each) and ao() levels
      const makePostMock = maxBytes => {
        const fakeR = { isWebGPURenderer: true, samples: 0, backend: { device: { limits: { maxColorAttachments: 8, maxColorAttachmentBytesPerSample: maxBytes } } }, getSize: v => v.set(64, 64), getPixelRatio: () => 1 };
        const post = {
          engine: { renderer: fakeR, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() },
          _aa: false, _list: [], _pipe: null, _pipeOut: null,
          _sorted() { return this._list; },
          _size() { return new THREE.Vector2(64, 64); },
        };
        return post;
      };
      // output(8) + normal(8) + diffuse(4) + metalRough(4) = 24 bytes: throws at 20B naming 24 bytes, allowed at 24B (checked before RenderPipeline use)
      const p20 = makePostMock(20);
      p20._list.push({ name: 'combo', enabled: true, slot: 'hdr', params: {}, _def: { name: 'combo', node: c => c, needsBuffers: ['normal', 'diffuse', 'metalRough'] } });
      let err20 = '';
      try { syncChain(p20); } catch (e) { err20 = e.message; }
      const aoFx = ao();
      let aoNodeRes = null;
      // the effect's GTAO size is its own precision (p.resolutionScale) times the render scale s that aoCore's setScale keeps on the handle (a.scale); the handle here stands in for that
      const fakeAoNode = { getTextureNode: () => ({ r: node }) }, aoHandle = { gtao: fakeAoNode, scale: 1 };
      aoFx.node(node, {
        tsl: T,
        display: { indirectAO: () => aoHandle },
        p: { radius: { value: 0.25 }, intensity: { value: 1 }, resolutionScale: { value: 1 } },
      });
      aoNodeRes = fakeAoNode.resolutionScale;
      fakeAoNode.resolutionScale = 0.5;
      const afterSet = fakeAoNode.resolutionScale;
      aoHandle.scale = 0.75; const atS = fakeAoNode.resolutionScale; aoHandle.scale = 1;
      check('postWebGPU counts diffuse & metalRough as 4B in byte budget; ao() declares levels (low 0.5, medium 0.75 resolutionScale) wired in place',
        /24 bytes per pixel.*20 bytes/.test(err20) && aoFx.params.resolutionScale === 1 && aoFx.levels?.low?.resolutionScale === 0.5 && aoFx.levels?.medium?.resolutionScale === 0.75 && aoNodeRes === 1 && afterSet === 0.5 && atS === 0.375 && fakeAoNode.resolutionScale === 0.5,
        JSON.stringify({ err20, aoParams: aoFx.params, aoLevels: aoFx.levels, aoNodeRes, after: fakeAoNode.resolutionScale }));

      // 6. syncProjection numeric zero-alloc helper + CSM cross-cascade bias & normalBias scaling (WebGL & WebGPU)
      const cam = new THREE.PerspectiveCamera(60, 1.5, 0.1, 200);
      const pCache = {};
      const pFirst = syncProjection(cam, pCache), pSame = syncProjection(cam, pCache);
      cam.fov = 75;
      const pMoved = syncProjection(cam, pCache);
      const orthoCam = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 50);
      const oFirst = syncProjection(orthoCam, pCache), oSame = syncProjection(orthoCam, pCache);
      orthoCam.top = 8;
      const oMoved = syncProjection(orthoCam, pCache);
      for (const camera of [cam, orthoCam]) {
        const cache = {}, changed = () => syncProjection(camera, cache);
        changed();
        if (camera.isPerspectiveCamera) {
          camera.filmOffset = 2; const offset = changed();
          camera.filmGauge = 50;
          check('film shift includes the effective film width', offset && changed() && !changed());
        }
        camera.setViewOffset(1600, 800, 200, 100, 800, 400); const crop = changed();
        camera.setViewOffset(1600, 800, 201, 100, 800, 400); const pan = changed();
        camera.clearViewOffset(); const clear = changed();
        camera.projectionMatrix.elements[8] += 0.001;
        check(`${camera.type} tracks a crop, pan and removal but ignores temporary jitter`, crop && pan && clear && !changed());
        camera.updateProjectionMatrix();
      }

      // WebGPU CascadeNode scaling: widths 10, 30, 120 -> factors 1, 3, 8 (capped at 8)
      const scScene = new THREE.Scene(), setWidth = (l, w) => { l.shadow.camera.left = -w / 2; l.shadow.camera.right = w / 2; };
      const gpuLight = new THREE.DirectionalLight(0xffffff, 1);
      gpuLight.castShadow = true; gpuLight.shadow.bias = -0.0002; gpuLight.shadow.normalBias = 0.04;
      scScene.add(gpuLight);
      const gpuCsm = new CascadeNode({ scene: scScene, camera: cam, renderer: { isWebGPURenderer: true } }, gpuLight, { cascades: 3, maxFar: 120, fade: true, lightMargin: 100, split: 'practical' });
      gpuCsm.lights = [new THREE.DirectionalLight(), new THREE.DirectionalLight(), new THREE.DirectionalLight()];
      setWidth(gpuCsm.lights[0], 10); setWidth(gpuCsm.lights[1], 30); setWidth(gpuCsm.lights[2], 120);
      gpuCsm.shadowParams();
      // bias is written in meters per cascade (writeCascadeBias; the 0-1 depth bias follows each far - near): left out it is half a texel of that cascade's map, so it
      // grows with the cascade's width (10, 30, 120 m on one map size: 1 : 3 : 12, not capped); given meters scale with the width ratio, capped at 8
      const meters = l => ({ depth: -l.shadow.bias * (l.shadow.camera.far - l.shadow.camera.near), normal: l.shadow.normalBias });
      const texelHalf = l => 0.5 * Math.abs(l.shadow.camera.right - l.shadow.camera.left) / l.shadow.mapSize.x;
      const own = gpuCsm.lights.map(meters);
      const ownOk = gpuCsm.lights.every((l, i) => Math.abs(own[i].depth - texelHalf(l)) < 1e-9 && Math.abs(own[i].normal - texelHalf(l)) < 1e-9) && own[0].depth < own[1].depth && own[1].depth < own[2].depth;
      gpuCsm.setBias({ depth: 0.1, normal: 0.1 }); gpuCsm.shadowParams();
      const gpuScales = gpuCsm.lights.map(l => [+(meters(l).depth / 0.1).toFixed(2), +(meters(l).normal / 0.1).toFixed(2)]);
      gpuCsm.drop();
      check('syncProjection tracks perspective/ortho changes numerically; CSM bias: half a texel of each cascade when left out, given meters scaled by frustum width ratio (capped at 8)',
        pFirst && !pSame && pMoved && oFirst && !oSame && oMoved
        && ownOk && JSON.stringify(gpuScales) === '[[1,1],[3,3],[8,8]]',
        JSON.stringify({ pFirst, pSame, pMoved, oFirst, oSame, oMoved, own, gpuScales }));

      // 7. lightPool Top-K assign & O(1) duskCount
      const lpScene = new THREE.Scene(), lpCam = new THREE.PerspectiveCamera();
      lpCam.position.set(0, 0, 0); lpCam.updateMatrixWorld();
      const lpEngine = {
        scene: lpScene, camera: lpCam, ready: false, uniforms: {},
        i18n: { set() {} },
        events: { on: () => ({ remove() {} }) },
        measures: { value: () => null },
      };
      const lpMod = lightPool({ point: 2, shadows: 1, every: 0.1, fade: 0.1 });
      const lpApi = lpMod.install(lpEngine);
      const handles = [];
      for (let i = 0; i < 12; i++) {
        handles.push(lpApi.add([i * 2, 0, 0], { name: `p${i}`, intensity: 4, distance: 10, castShadow: i === 2 || i === 5, dusk: i === 0 ? true : false }));
      }
      // Without daylight info, p0 (dusk: true) stays off, so shadow picks p2 and plain picks p1 & p3 (skipping p2 already taken by shadow)
      const wOrig = console.warn; let duskWarned = false;
      console.warn = (...a) => { if (a.join(' ').includes('lightpool-dusk')) duskWarned = true; };
      try { lpMod.frame(0.1); } finally { console.warn = wOrig; }
      duskWarned ||= duskSaid; duskSaid ||= duskWarned;
      const st1 = lpApi.stats;
      const shadowSlot1 = st1.slots.find(s => s.shadow);
      const plainSlots1 = st1.slots.filter(s => !s.shadow).map(s => s.source).sort();
      // Switching p0 to dusk: false turns it on immediately and decrements duskCount; next tick picks p0 alongside p1
      handles[0].set({ dusk: false });
      lpMod.frame(0.1); lpMod.frame(0.1);
      const st2 = lpApi.stats;
      const plainSlots2 = st2.slots.filter(s => !s.shadow).map(s => s.source).sort();
      handles[1].remove();
      lpMod.dispose();
      check('lightPool Top-K assign picks best shadow source (p2), deduplicates across groups (p1, p3 when p0 off; p0, p1 when p0 on), and tracks duskCount in O(1)',
        duskWarned && shadowSlot1?.source === 'p2' && plainSlots1.join() === 'p1,p3' && st1.lit === 3 && plainSlots2.join() === 'p0,p1',
        JSON.stringify({ duskWarned, shadowSlot1, plainSlots1, plainSlots2, lit: st1.lit }));

      // 8. Sky dithering, impostor RGBA8 + IGN, and PostFX post handRolled hint
      const impostorSrc = readFileSync(new URL('../../render/impostor.tsl.js', import.meta.url), 'utf8');
      const skyTslSrc = readFileSync(new URL('../../render/fx/sky.tsl.js', import.meta.url), 'utf8');
      const postHint = postHandRolled.find(h => h.kind === 'post');
      check('sky dome TSL enables dithering, impostor uses UnsignedByteType + the shared IGN (ditherNoise), and PostFX exports post handRolled hint',
        skyTslSrc.includes('dithering: true')
        && impostorSrc.includes('UnsignedByteType') && !impostorSrc.includes('HalfFloatType') && impostorSrc.includes('ditherNoise')
        && !!postHint && postHint.code.test('new EffectComposer(r)') && postHint.quiet.test('engine.gfx.post.add(bloom())') && postHint.docRef === 'recipes/24-post.md#post-effect-chain-your-own-pass-extra-render-passes',
        JSON.stringify({ postHint: postHint?.kind }));
    },
  },
];
