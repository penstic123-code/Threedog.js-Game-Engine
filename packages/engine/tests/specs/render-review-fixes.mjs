// [guard] Render review fixes: classic+shadow TSL stripping, multi-arg sceneDelta, shadowCache try/finally & depthTexture disposal,
// postWebGPU null-param uniform / take() / single rollback sync, three-console-hook in threePatches, outline & autoExposure disposal,
// per-light mapSize & cascade redraw, occlusion shadow camera cleanup, and threeCompat centralization.
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { patchMaterial, patchesOf } from '../../render/patches.js';
import { onSceneRoot, sceneVisitor } from '../../core/scene/sceneDelta.js';
import { threePatches } from '../../core/scene/threePatches.js';
import * as threeCompat from '../../render/threeCompat.js';
import * as nodePatches from '../../render/fx/patchNodes.tsl.js';
import { createCachedShadow } from '../../render/shadowCache.tsl.js';
import { outline } from '../../../post-effects/outline.js';
import { autoExposure } from '../../render/fx/autoExposure.tsl.js';
import { Areas } from '../../render/areas.js';

export const specs = [
  {
    name: '[guard] render review fixes (Node unit checks): shadowMaterial TSL strip, sceneDelta multi-arg, shadowCache error recovery, outline & autoExposure disposal, threeCompat',
    url: '/tests/threads/',
    async run({ check, ev }) {
      // 1. Classic material + shadow: true patch strips fragment TSL slots on derived depth/distance shadow material
      const mat = new THREE.MeshStandardMaterial();
      const posFn = ({ position }) => position;
      const shadowPosFn = ({ position }) => position.add(1);
      const roughFn = ({ roughness }) => roughness;
      const lightFn = () => null;
      patchMaterial(mat, [{
        name: 'review-sway',
        shadow: true,
        glsl: { position: 'transformed.x += 0.1;', shadowPosition: 'transformed.x += 0.2;', roughness: 'roughnessFactor *= 0.9;' },
        tsl: { position: posFn, shadowPosition: shadowPosFn, roughness: roughFn, lighting: lightFn },
      }]);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
      const depthMat = mesh.customDepthMaterial;
      const depthPatches = depthMat ? patchesOf(depthMat) : [];
      const depthTsl = depthPatches[0]?.tsl;
      const depthProblem = depthMat ? nodePatches.problem(depthMat, depthPatches) : 'missing';
      check('shadowMaterial strips fragment TSL slots (lighting/roughness), prefers shadowPosition, and validates cleanly on MeshDepthMaterial',
        depthMat?.isMeshDepthMaterial && depthTsl?.position === shadowPosFn && !depthTsl?.roughness && !depthTsl?.lighting && depthProblem === null,
        JSON.stringify({ type: depthMat?.type, keys: depthTsl ? Object.keys(depthTsl) : null, depthProblem }));
      mat.dispose();

      // 2. sceneDelta multi-arg scene.add(a, b) / scene.remove(a, b) fires once per object
      const scene = new THREE.Scene();
      const rootEnters = [], rootLeaves = [], visitEnters = [], visitLeaves = [];
      const hRoot = onSceneRoot(scene, o => rootEnters.push(o.name), o => rootLeaves.push(o.name));
      const hVis = sceneVisitor(scene, { enter: o => { if (o !== scene) visitEnters.push(o.name); }, leave: o => visitLeaves.push(o.name) });
      hVis.sync();
      const a = new THREE.Object3D(); a.name = 'A';
      const b = new THREE.Object3D(); b.name = 'B';
      scene.add(a, b);
      hVis.sync();
      scene.remove(a, b);
      hVis.sync();
      hRoot.remove(); hVis.remove();
      check('scene.add(a, b) and scene.remove(a, b) fire onSceneRoot and sceneVisitor once per object',
        rootEnters.join() === 'A,B' && rootLeaves.join() === 'A,B' && visitEnters.join() === 'A,B' && visitLeaves.join() === 'A,B',
        JSON.stringify({ rootEnters, rootLeaves, visitEnters, visitLeaves }));

      // 3. CachedShadowNode.renderShadow restores _filling and render target when super.renderShadow throws, and disposes depthTexture
      const dirLight = new THREE.DirectionalLight();
      const cacheNode = createCachedShadow(dirLight, () => true);
      let depthDisposed = 0, cacheDisposed = 0, lastTarget = null;
      const fakeCache = {
        width: 512, height: 512, depth: 1,
        depthTexture: { dispose() { depthDisposed++; } },
        texture: {},
        setSize() {},
        dispose() { cacheDisposed++; },
      };
      const fakeShadowMap = { width: 512, height: 512, depth: 1, depthTexture: {}, texture: {}, setSize() {}, dispose() {} };
      cacheNode._cache = fakeCache;
      cacheNode.shadowMap = fakeShadowMap;
      cacheNode._stale = true;
      cacheNode._fresh = false;
      const protoRender = Object.getPrototypeOf(Object.getPrototypeOf(cacheNode)).renderShadow;
      Object.getPrototypeOf(Object.getPrototypeOf(cacheNode)).renderShadow = () => { throw new Error('boom-shadow'); };
      let shadowThrew = '';
      try {
        cacheNode.renderShadow({ renderer: { setRenderTarget(t) { lastTarget = t; }, shadowMap: { transmitted: false } } });
      } catch (err) { shadowThrew = err.message; }
      finally { Object.getPrototypeOf(Object.getPrototypeOf(cacheNode)).renderShadow = protoRender; }
      const fillingAfterThrow = cacheNode._filling;
      cacheNode.dispose();
      check('shadowCache.renderShadow resets _filling and restores shadowMap render target on throw; dispose frees depthTexture',
        shadowThrew === 'boom-shadow' && fillingAfterThrow === false && lastTarget === fakeShadowMap && depthDisposed === 1 && cacheDisposed === 1,
        JSON.stringify({ shadowThrew, fillingAfterThrow, restored: lastTarget === fakeShadowMap, depthDisposed, cacheDisposed }));

      // 4. autoExposure frees S.ex synchronously on final dispose(true)
      const ae = autoExposure();
      const owned = [];
      const mockTsl = {
        vec2: () => ({}),
        vec4: () => ({}),
        float: () => ({ sub: () => ({}), mul: () => ({}) }),
        uniform: () => ({ value: 0 }),
        texture: t => ({ tex: t, r: {}, level: () => ({ r: {} }) }),
        exp: () => ({ div: () => ({}) }),
        log: () => ({}),
        clamp: () => ({ greaterThan: () => ({}) }),
        select: () => ({ and: () => ({}) }),
        mix: () => ({}),
        luminance: () => ({}),
      };
      // Patch arithmetic helpers cleanly via Proxy so node() executes without a GPU
      const chainNode = new Proxy(() => chainNode, {
        get(_, prop) {
          if (prop === 'value') return 0;
          if (prop === 'then') return undefined;
          return chainNode;
        },
        apply() { return chainNode; },
      });
      const fakeCtx = {
        engine: { disposed: false, time: { now: () => 0 } },
        tsl: new Proxy(mockTsl, { get: () => chainNode }),
        p: new Proxy({}, { get: () => chainNode }),
        display: { own(x) { owned.push(x); return x; } },
        scenePass: { getTextureNode: () => chainNode },
        borrowRenderer: (_, fn) => fn(),
      };
      ae.node(chainNode, fakeCtx);
      const disposer = owned[0];
      let syncDisposed = 0;
      const origDispose = THREE.RenderTarget.prototype.dispose;
      THREE.RenderTarget.prototype.dispose = function (...args) { syncDisposed++; return origDispose.apply(this, args); };
      try { disposer.dispose(true); } finally { THREE.RenderTarget.prototype.dispose = origDispose; }
      // lum + hist (2) + S.ex[0] + S.ex[1] (2) = 4 RenderTargets disposed synchronously
      check('autoExposure disposes lum, hist and both S.ex RenderTargets synchronously on final teardown',
        syncDisposed === 4, `syncDisposed=${syncDisposed}`);

      // Both versions of the chain are live until commit or rollback. A state belongs to one engine.
      const freed = [], build = (ctx = fakeCtx) => { ae.node(chainNode, ctx); return owned.at(-1); };
      const histories = () => freed.filter(t => t.width === 1 && t.height === 1).length;
      THREE.RenderTarget.prototype.dispose = function (...args) { freed.push(this); return origDispose.apply(this, args); };
      try {
        for (const rollback of [false, true]) {
          freed.length = 0;
          const old = build(), next = build(), drop = rollback ? next : old, keep = rollback ? old : next;
          drop.dispose(false); await Promise.resolve();
          check(`exposure history survives ${rollback ? 'rollback' : 'commit'}`, histories() === 0 && freed.length === 2);
          keep.dispose(true); drop.dispose(true);
          check('each chain frees its own targets and the last one frees history once', histories() === 2 && freed.length === 6 && new Set(freed).size === 6);
        }
        freed.length = 0;
        const left = build(), right = build({ ...fakeCtx, engine: { ...fakeCtx.engine } });
        left.dispose(true); right.dispose(true);
        check('two engines using one effect own separate histories', histories() === 4 && new Set(freed).size === 8);
      } finally { THREE.RenderTarget.prototype.dispose = origDispose; }

      // 5b. exposure areas (render/areas.js): weight fades in over blend metres inside the box, compensation and ambient blend, min / max blend in log steps, remove undoes it
      {
        let frame = () => {}; const hemi = { intensity: 1 }, scene = { environmentIntensity: 0.3 };
        const A = new Areas({ onBeforeDraw: fn => { frame = fn; return { remove() {} }; }, gfx: {}, scene, _picture: null });
        A.scale(hemi);   // a game's own hemisphere light
        const cam = { getWorldPosition(v) { return v.set(this.x, 3, 0); }, x: -5 };
        const room = A.add({ name: 'room', box: { min: [0, 0, -5], max: [10, 6, 5] }, blend: 2, exposure: { compensation: 1, min: 1, max: 4 }, ambient: 0.1 });
        frame({ camera: cam }); const out = { w: room.weight, amb: A.ambient, env: scene.environmentIntensity, ex: A.exposure({ min: 0.25, max: 16 }) };
        cam.x = 1; frame({ camera: cam }); const half = { w: room.weight, comp: A.exposure({ min: 0.25, max: 16 }).compensation };   // 1 m of the 2 m blend
        cam.x = 5; frame({ camera: cam }); const inn = { w: room.weight, amb: A.ambient, env: scene.environmentIntensity, hemi: hemi.intensity, ex: A.exposure({ min: 0.25, max: 16 }) };
        room.remove(); frame({ camera: cam }); const gone = { amb: A.ambient, env: scene.environmentIntensity, hemi: hemi.intensity };
        check('areas: weight 0 outside and nothing written; 0.5 halfway through the blend; inside the values apply (ambient on the environment and a scaled light, min / max, compensation); remove puts it back',
          out.w === 0 && out.amb === 1 && out.env === 0.3 && out.ex.min === 0.25 && out.ex.compensation === 0 && Math.abs(half.w - 0.5) < 1e-9 && Math.abs(half.comp - 0.5) < 1e-9
          && inn.w === 1 && Math.abs(inn.env - 0.03) < 1e-9 && Math.abs(inn.hemi - 0.1) < 1e-9 && inn.ex.min === 1 && inn.ex.max === 4 && inn.ex.compensation === 1
          && gone.amb === 1 && Math.abs(gone.env - 0.3) < 1e-9 && Math.abs(gone.hemi - 1) < 1e-9, JSON.stringify({ out, half, inn, gone }));
      }

      {
        const scene = { environmentIntensity: 10 }, light = { intensity: 10 };
        const engine = { scene, onBeforeDraw: () => ({ remove() {} }) }, areas = new Areas(engine);
        areas.add({ box: { min: [-1, -1, -1], max: [1, 1, 1] }, blend: 0, ambient: 0.5 });
        const draw = () => areas._frame({ getWorldPosition: v => v.set(0, 0, 0) });
        const first = areas.scale(light); draw();
        const second = areas.scale(light); draw(); first.remove(); first.remove(); draw();
        check('overlapping light registrations share a base until the final release', light.intensity === 5 && areas.worldIntensity(light) === 10);
        const restore = areas.suspendAmbient();
        second.remove(); restore();
        check('a capture cannot restore a removed scale', light.intensity === 10);
        const current = areas.scale(light); draw(); second.remove();
        const finish = areas.suspendAmbient();
        light.intensity = 14; finish();
        check('external light writes survive capture and stale handles', light.intensity === 14);
        engine.scene = { environmentIntensity: 5 };
        check('equal intensities do not alias scenes', areas.worldIntensity(engine.scene) === 5);
        draw();
        check('old scene restored and new base scaled once', scene.environmentIntensity === 10 && engine.scene.environmentIntensity === 2.5 && light.intensity === 7);
        current.remove(); areas.dispose();
        check('teardown restores the new scene and light', engine.scene.environmentIntensity === 5 && light.intensity === 14);
      }

      // 6. threeCompat stays free of direct three imports and handles null safely
      const compatSrc = readFileSync(new URL('../../render/threeCompat.js', import.meta.url), 'utf8');
      const noThreeImport = !/from\s+['"]three/.test(compatSrc);
      const camera = {}, calls = [];
      threeCompat.prepareCamera({ _updateCamera: (...args) => calls.push(args) }, camera);
      const compatOk = calls.length === 1 && calls[0][0] === camera && calls[0][1] === false
        && threeCompat.setLightShadowAutoUpdate(null, true) === undefined
        && threeCompat.canvasViewportOf(null) === null
        && threeCompat.cascadeShadowNodesOf(null).length === 0
        && threeCompat.nodeBuilderStateOf(null) === null
        && threeCompat.fogNodeColorInput({ rawInputs: ['c'] }) === 'c';
      check('threeCompat has no three import and centralizes internal Three.js access safely',
        noThreeImport && compatOk, JSON.stringify({ noThreeImport, compatOk }));
      // drawnShadowMap answers from three's texture store; with the store gone (three renamed it) it must stop and name itself, not report every map as drawn
      const live = { depthTexture: {} }, store = new Set([live.depthTexture]), inited = { _initialized: true, _textures: store };
      let named = '';
      try { threeCompat.drawnShadowMap({ _initialized: true }, { map: live }); } catch (err) { named = String(err.message); }
      check('drawnShadowMap: a drawn map is returned, a freed one or none is null, a renderer init without the texture store throws naming threeCompat.drawnShadowMap',
        threeCompat.drawnShadowMap(inited, { map: live }) === live && (store.clear(), threeCompat.drawnShadowMap(inited, { map: live })) === null
        && threeCompat.drawnShadowMap(inited, {}) === null && threeCompat.drawnShadowMap({ _initialized: false }, { map: live }) === null && named.includes('threeCompat.drawnShadowMap'), named);

      // 7. Browser checks on /tests/threads/: three-console-hook in threePatches, per-light mapSize, non-square texel snap, cascade closure split, occlusion shadow camera pruning
      const br = await ev(async () => {
        const { createEngine, THREE: T, all } = window.threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'render-fixes-' + Math.random() });
        await E.start();
        const patchEntry = all.threePatches.list().find(p => p.id === 'three-console-hook');

        // mapSize should only flag the target light, not another throttled light
        const sun = new T.DirectionalLight(0xffffff, 1); sun.castShadow = true; sun.position.set(10, 20, 10);
        const other = new T.DirectionalLight(0xffffff, 1); other.castShadow = true; other.shadow.autoUpdate = false; other.shadow.needsUpdate = false;
        E.scene.add(sun, other);
        E.gfx.shadows.setMapSize(sun, 512, 256);
        const mapSizeScoped = sun.shadow.needsUpdate === true && other.shadow.needsUpdate === false && sun.shadow.mapSize.x === 512 && sun.shadow.mapSize.y === 256;

        // Non-square texel snap uses shadow.camera.up and mapSize.x / mapSize.y
        sun.shadow.camera.left = -10; sun.shadow.camera.right = 10;
        sun.shadow.camera.bottom = -10; sun.shadow.camera.top = 10;
        sun.shadow.mapSize.set(20, 10);   // texX = 1.0, texY = 2.0
        sun.shadow.camera.up.set(0, 1, 0);
        sun.position.set(0, 0, 10);       // dir = (0, 0, 1), f = (0, 0, -1), r = (1, 0, 0), u = (0, 1, 0)
        const targetObj = new T.Object3D(); targetObj.position.set(1.4, 1.4, 0);
        E.scene.add(targetObj);
        const boxH = E.gfx.shadows.add({ kind: 'box', light: sun, follow: targetObj, snap: 'texel' });
        E.gfx.shadows._frame();
        // With texX=1 -> round(1.4)=1, with texY=2 -> round(1.4/2)*2=2
        const snapped = [sun.target.position.x, sun.target.position.y];
        boxH.remove();

        // ownCascades distinguishes two closures with identical source text
        E.gfx.lights.sun.castShadow = false;
        other.castShadow = false;
        const makeSplit = bias => (count, near, far, target) => { for (let i = 1; i <= count; i++) target.push((i / count) * bias); };
        const ch = E.gfx.shadows.add({ kind: 'cascades', light: sun, count: 2, maxFar: 40, split: makeSplit(0.8) });
        const csm1 = ch.csm;
        ch.set({ split: makeSplit(0.95) });
        const csm2 = ch.csm;
        const splitRebuilt = csm1 !== csm2;
        ch.remove();

        // occlusion _shadowCameras prunes shadow cameras of lights removed from scene
        E.gfx.occlusion.enabled = true;
        const lamp = new T.PointLight(0xffffff, 1, 10); lamp.castShadow = true;
        E.scene.add(lamp);
        E.gfx.occlusion._shadowCameras(E.camera);
        const trackedWhileIn = E.gfx.occlusion._shadowBits.has(lamp.shadow.camera);
        E.scene.remove(lamp);
        E.gfx.occlusion._shadowCameras(E.camera);
        const prunedAfterLeave = !E.gfx.occlusion._shadowBits.has(lamp.shadow.camera);
        E.gfx.occlusion.enabled = false;

        E.dispose();
        return {
          consoleHook: patchEntry ? { on: patchEntry.on, offable: patchEntry.offable, scope: patchEntry.scope, hasLost: !!patchEntry.lost } : null,
          mapSizeScoped,
          snapped,
          splitRebuilt,
          trackedWhileIn,
          prunedAfterLeave,
        };
      });
      check('threePatches registers three-console-hook as offable with scope and lost',
        br.consoleHook?.offable === true && br.consoleHook.scope === 'page' && br.consoleHook.hasLost, JSON.stringify(br.consoleHook));
      check('engine.gfx.shadows.setMapSize flags only the target light without waking other throttled shadow lights',
        br.mapSizeScoped, JSON.stringify(br));
      check('texel snapping uses shadow camera up and independent mapSize.x / mapSize.y texel sizes',
        Math.abs(br.snapped[0] - 1) < 1e-4 && Math.abs(br.snapped[1] - 2) < 1e-4, JSON.stringify(br.snapped));
      check('cascades.set({ split }) rebuilds when given a new closure function with the same source text',
        br.splitRebuilt, JSON.stringify(br));
      check('occlusion prunes _shadowBits when a shadow light leaves the scene',
        br.trackedWhileIn && br.prunedAfterLeave, JSON.stringify(br));
    },
  },
  {
    name: '[guard] postWebGPU set(): null->number uniform creation, take() keeps _impl intact, rollback without another _sync on throw',
    url: '/tests/lifetime/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const out = {};
        const E = window.lifetime.make({ renderer: 'webgpu' }, false);
        await E.start();
        const pg = E.gfx.post;
        const h = pg.add({
          name: 'nullParamFx', slot: 'ldr',
          params: { mode: 'a', gain: null },
          node(input, { tsl: T, params, p }) {
            if (params.mode === 'bad') throw new Error('bad-mode');
            return p.gain ? T.vec4(input.rgb.mul(p.gain), input.a) : input;
          },
        });
        E.dev.step(0.016);
        out.initNoU = h._u.gain === undefined;
        // null -> number creates live uniform; subsequent number write updates in place without rebuild
        h.set({ gain: 0.5 });
        out.createdU = !!h._u.gain && h._u.gain.value === 0.5;
        const outBefore = pg._pipe.output;
        h.set({ gain: 0.75 });
        out.liveAfterCreate = pg._pipe.output === outBefore && h._u.gain.value === 0.75;
        // number -> null deletes uniform
        h.set({ gain: null });
        out.deletedU = h._u.gain === undefined;

        // take() mode: set() of a non-uniform param must not dispose h._impl
        const hold = pg.take();
        const implBefore = h._impl;
        let disposedWhileOwned = 0;
        const origDisp = implBefore.dispose.bind(implBefore);
        implBefore.dispose = (...a) => { disposedWhileOwned++; return origDisp(...a); };
        h.set({ mode: 'b' });
        out.ownedKept = h._impl === implBefore && disposedWhileOwned === 0;
        hold.remove();

        // A failed build restores the previous chain in place without rebuilding it.
        const previous = h._impl, output = pg._pipe.output;
        let syncCalls = 0;
        const realSync = pg._sync.bind(pg);
        pg._sync = () => { syncCalls++; return realSync(); };
        let threw = '';
        try { h.set({ mode: 'bad' }); } catch (err) { threw = err.message; }
        pg._sync = realSync;
        out.rollback = { threw, syncCalls, modeBack: h.params.mode, retained: h._impl === previous && pg._pipe.output === output };

        E.dispose();
        return out;
      });
      check('null -> number creates a live uniform, subsequent writes stay live, and number -> null removes it',
        r.initNoU && r.createdU && r.liveAfterCreate && r.deletedU, JSON.stringify(r));
      check('post.take(): set() of a rebuild param keeps h._impl intact without disposing it',
        r.ownedKept, JSON.stringify(r));
      check('set() throwing on WebGPU rebuild keeps the working graph after one build attempt',
        /bad-mode/.test(r.rollback.threw) && r.rollback.syncCalls === 1 && r.rollback.retained && r.rollback.modeBack === 'b', JSON.stringify(r.rollback));
    },
  },
];
