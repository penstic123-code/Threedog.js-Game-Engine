// [guard] Phase 2 render & perf upgrades: occlusion onBeforeDraw + scissor cache, WebGPU outline MRT normal reuse & dynamic needsBuffers,
// dof dynamic If early-out, MRT byte budget & ao cheaper tier, CSM cross-cascade bias/normalBias scaling, lightPool Top-K assign & duskCount,
// impostor RGBA8 + IGN, sky dithering, and post handRolled hint.
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { Occlusion } from '../../render/occlusion.js';
import { readScissorState } from '../../render/threeCompat.js';
import { syncProjection, webgpuPart, mathClasses } from '../../render/backend.js';
import { PostFX, handRolled as postHandRolled } from '../../render/PostFX.js';
import { createCascades, dropCascades } from '../../render/cascades.js';
import '../../render/fx/index.js';
import { outline } from '../../../post-effects/outline.js';
import { dof } from '../../../post-effects/dof.js';
import { ao } from '../../../post-effects/hdr.js';
import { lightPool } from '../../modules/lights/index.js';
import { domeFragment } from '../../modules/sky/shader.js';
import { resolveClouds } from '../../modules/sky/clouds.js';

mathClasses({ Vector4: THREE.Vector4, Color: THREE.Color });

function mockTslRecorder() {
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
      if (prop === 'If') return (cond, body) => { calls.if++; body(); return node; };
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

export const specs = [
  {
    name: '[guard] phase2 render perf (Node unit checks): occlusion hook & scissor cache, WebGPU outline MRT & dof If & MRT byte budget & ao cheaper, CSM bias scaling, lightPool Top-K, sky dithering, impostor, post handRolled',
    notRealWebGPU: 'Node unit checks; draws nothing',
    url: '/tests/threads/',
    async run({ check }) {
      // 1. Occlusion uses onBeforeDraw when present and falls back to onRender otherwise
      let beforeDrawCalls = 0, onRenderCalls = 0;
      const makeMockEngine = withBeforeDraw => ({
        camera: new THREE.PerspectiveCamera(),
        scene: new THREE.Scene(),
        renderer: { getContext: () => ({ isContextLost: () => true }) },
        events: { on: () => ({ remove() {} }) },
        ...(withBeforeDraw ? { onBeforeDraw: fn => { beforeDrawCalls++; return { remove() {} }; } } : {}),
        onRender: fn => { onRenderCalls++; return { remove() {} }; },
      });
      const occ1 = new Occlusion(makeMockEngine(true));
      occ1.enabled = true; occ1.dispose();
      const occ2 = new Occlusion(makeMockEngine(false));
      occ2.enabled = true; occ2.dispose();
      check('Occlusion registers on onBeforeDraw when available and falls back to onRender otherwise',
        beforeDrawCalls === 1 && onRenderCalls === 1, JSON.stringify({ beforeDrawCalls, onRenderCalls }));

      // 2. readScissorState caches scissor box & test after one initial GL read and mirrors state mutations
      let glGetParamCalls = 0, glIsEnabledCalls = 0;
      const glMock = {
        SCISSOR_BOX: 0x0c10, SCISSOR_TEST: 0x0c11, canvas: { width: 800, height: 600 },
        isContextLost: () => false,
        getParameter: k => { if (k === 0x0c10) { glGetParamCalls++; return new Int32Array([1, 2, 30, 40]); } return null; },
        isEnabled: k => { if (k === 0x0c11) { glIsEnabledCalls++; return true; } return false; },
      };
      const fakeRenderer = {
        getContext: () => glMock,
        state: { scissor() {}, setScissorTest() {}, enable() {}, disable() {}, reset() {} },
      };
      const box = new THREE.Vector4();
      const t1 = readScissorState(fakeRenderer, box);
      const b1 = box.toArray().join();
      fakeRenderer.state.scissor(new THREE.Vector4(5, 6, 70, 80));
      fakeRenderer.state.setScissorTest(false);
      const t2 = readScissorState(fakeRenderer, box);
      const b2 = box.toArray().join();
      fakeRenderer.state.reset();
      const t3 = readScissorState(fakeRenderer, box);
      const b3 = box.toArray().join();
      check('readScissorState reads GL once, avoids subsequent gl.getParameter stalls, and mirrors scissor/setScissorTest/reset',
        glGetParamCalls === 1 && glIsEnabledCalls === 1 && t1 === true && b1 === '1,2,30,40' && t2 === false && b2 === '5,6,70,80' && t3 === false && b3 === '0,0,800,600' && readScissorState(null, box) === false,
        JSON.stringify({ glGetParamCalls, glIsEnabledCalls, t1, b1, t2, b2, t3, b3 }));

      // 3. WebGPU outline functional needsBuffers + MRT normal reuse (zero extra scene pass) + fallback when buffer('normal') is null
      const outDepth = outline({ mode: 'depth' });
      const outNormal = outline({ mode: 'normal' });
      const outBoth = outline({ mode: 'both' });
      const nbDepth = outDepth.needsBuffers(outDepth.params);
      const nbNormal = outNormal.needsBuffers(outNormal.params);
      const nbBoth = outBoth.needsBuffers(outBoth.params);
      const { T, node } = mockTslRecorder();
      let extraPassCount = 0, mrtSamples = 0;
      const mrtNormalTex = { sample: () => { mrtSamples++; return node; } };
      const mkCtx = hasMrt => ({
        tsl: T, fx: { noise: () => node },
        display: { pass: () => { extraPassCount++; return { getTextureNode: () => ({ sample: () => node }), updateBefore() {}, dispose() {}, setLayers() {} }; } },
        scenePass: { getTextureNode: () => ({ sample: () => node }) },
        buffer: b => (hasMrt && b === 'normal' ? mrtNormalTex : null),
        scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(),
        params: outNormal.params, p: new Proxy({}, { get: () => node }), borrowRenderer: (_, fn) => fn(),
      });
      outNormal.node(node, mkCtx(true));
      const passesWithMrt = extraPassCount, samplesWithMrt = mrtSamples;
      outNormal.node(node, mkCtx(false));
      const passesFallback = extraPassCount;
      check('outline declares functional needsBuffers and reuses MRT normal without extra scene pass (falling back only when MRT normal is null)',
        nbDepth === undefined && nbNormal?.join() === 'normal' && nbBoth?.join() === 'normal' && passesWithMrt === 0 && samplesWithMrt === 5 && passesFallback === 1,
        JSON.stringify({ nbDepth, nbNormal, nbBoth, passesWithMrt, samplesWithMrt, passesFallback }));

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

      // 5. MRT byte budget compression (diffuse + metalRough = 4B each) and ao() cheaper tier
      const webgpuPost = webgpuPart('post', 'test');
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
      try { webgpuPost.sync(p20); } catch (e) { err20 = e.message; }
      const aoFx = ao();
      let aoNodeRes = null;
      const fakeAoNode = { getTextureNode: () => ({ r: node }) };
      aoFx.node(node, {
        tsl: T,
        display: { ao: () => fakeAoNode, denoise: () => ({ r: node }) },
        scenePass: { getTextureNode: () => node },
        camera: new THREE.PerspectiveCamera(),
        p: { radius: { value: 0.25 }, intensity: { value: 1 }, resolutionScale: { value: 1 } },
      });
      aoNodeRes = fakeAoNode.resolutionScale;
      fakeAoNode.resolutionScale = 0.5;
      check('postWebGPU counts diffuse & metalRough as 4B in byte budget; ao() declares cheaper resolutionScale 0.5 wired in place',
        /24 bytes per pixel.*20 bytes/.test(err20) && aoFx.params.resolutionScale === 1 && aoFx.cheaper?.resolutionScale === 0.5 && aoNodeRes === 1 && fakeAoNode.resolutionScale === 0.5,
        JSON.stringify({ err20, aoParams: aoFx.params, aoCheaper: aoFx.cheaper, aoNodeRes, after: fakeAoNode.resolutionScale }));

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

      // WebGL LightCSM scaling: widths 10, 30, 120 -> factors 1, 3, 8 (capped at 8)
      const scScene = new THREE.Scene(), scLight = new THREE.DirectionalLight(0xffffff, 1);
      scLight.castShadow = true; scLight.shadow.bias = -0.0002; scLight.shadow.normalBias = 0.04;
      scScene.add(scLight);
      const mockGlEngine = { scene: scScene, camera: cam, renderer: { isWebGPURenderer: false, shadowMap: { enabled: true, autoUpdate: true, needsUpdate: false } } };
      const glCsm = createCascades(mockGlEngine, scLight, { cascades: 3, maxFar: 120, fade: true, lightMargin: 100, split: 'practical' }, 'test');
      const setWidth = (l, w) => { l.shadow.camera.left = -w / 2; l.shadow.camera.right = w / 2; };
      setWidth(glCsm.lights[0], 10); setWidth(glCsm.lights[1], 30); setWidth(glCsm.lights[2], 120);
      glCsm.shadowParams();
      const glScales = glCsm.lights.map(l => [+(l.shadow.bias / scLight.shadow.bias).toFixed(2), +(l.shadow.normalBias / scLight.shadow.normalBias).toFixed(2)]);
      dropCascades(mockGlEngine);

      // WebGPU CascadeNode scaling with same widths -> identical factors 1, 3, 8
      const gpuLight = new THREE.DirectionalLight(0xffffff, 1);
      gpuLight.castShadow = true; gpuLight.shadow.bias = -0.0002; gpuLight.shadow.normalBias = 0.04;
      scScene.add(gpuLight);
      const gpuCsm = webgpuPart('cascades', 'test').create({ scene: scScene, camera: cam, renderer: { isWebGPURenderer: true } }, gpuLight, { cascades: 3, maxFar: 120, fade: true, lightMargin: 100, split: 'practical' });
      gpuCsm.lights = [new THREE.DirectionalLight(), new THREE.DirectionalLight(), new THREE.DirectionalLight()];
      setWidth(gpuCsm.lights[0], 10); setWidth(gpuCsm.lights[1], 30); setWidth(gpuCsm.lights[2], 120);
      gpuCsm.shadowParams();
      const gpuScales = gpuCsm.lights.map(l => [+(l.shadow.bias / gpuLight.shadow.bias).toFixed(2), +(l.shadow.normalBias / gpuLight.shadow.normalBias).toFixed(2)]);
      gpuCsm.drop();
      check('syncProjection tracks perspective/ortho changes numerically; CSM scales bias and normalBias by frustum width ratio (capped at 8) identically on WebGL and WebGPU',
        pFirst && !pSame && pMoved && oFirst && !oSame && oMoved
        && JSON.stringify(glScales) === '[[1,1],[3,3],[8,8]]' && JSON.stringify(gpuScales) === '[[1,1],[3,3],[8,8]]',
        JSON.stringify({ pFirst, pSame, pMoved, oFirst, oSame, oMoved, glScales, gpuScales }));

      // 7. lightPool Top-K assign & O(1) duskCount
      const lpScene = new THREE.Scene(), lpCam = new THREE.PerspectiveCamera();
      lpCam.position.set(0, 0, 0); lpCam.updateMatrixWorld();
      const lpEngine = {
        scene: lpScene, camera: lpCam, ready: false, uniforms: {},
        i18n: { add() {} },
        events: { on: () => ({ remove() {} }) },
        measures: { value: () => null },
      };
      const lpMod = lightPool({ point: 3, shadows: 1, every: 0.1, fade: 0.1 });
      const lpApi = lpMod.install(lpEngine);
      const handles = [];
      for (let i = 0; i < 12; i++) {
        handles.push(lpApi.add([i * 2, 0, 0], { name: `p${i}`, intensity: 4, distance: 10, castShadow: i === 2 || i === 5, dusk: i === 0 ? true : false }));
      }
      // Without daylight info, p0 (dusk: true) stays off, so shadow picks p2 and plain picks p1 & p3 (skipping p2 already taken by shadow)
      const wOrig = console.warn; let duskWarned = false;
      console.warn = (...a) => { if (a.join(' ').includes('lightpool-dusk')) duskWarned = true; };
      try { lpMod.frame(0.1); } finally { console.warn = wOrig; }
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
      const domeGlsl = domeFragment(resolveClouds(undefined), { decl: '', body: '' });
      const impostorSrc = readFileSync(new URL('../../render/impostor.tsl.js', import.meta.url), 'utf8');
      const skyTslSrc = readFileSync(new URL('../../render/fx/sky.tsl.js', import.meta.url), 'utf8');
      const postHint = postHandRolled.find(h => h.kind === 'post');
      check('sky dome GLSL/TSL enable dithering, impostor uses UnsignedByteType + IGN, and PostFX exports post handRolled hint',
        domeGlsl.includes('#include <dithering_pars_fragment>') && domeGlsl.includes('#include <dithering_fragment>')
        && skyTslSrc.includes('dithering: true')
        && impostorSrc.includes('UnsignedByteType') && !impostorSrc.includes('HalfFloatType') && impostorSrc.includes('interleavedGradientNoise')
        && !!postHint && postHint.code.test('new EffectComposer(r)') && postHint.quiet.test('engine.post.add(pass)') && postHint.docRef === 'recipes/52-around-the-picture.md#post-effect-chain',
        JSON.stringify({ hasDither: domeGlsl.includes('#include <dithering_fragment>'), postHint: postHint?.kind }));
    },
  },
];
