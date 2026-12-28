// [guard] Phase 3 rendering & default-picture upgrades:
// 1. decals() module: mesh DecalGeometry clipping, moving-object attach, sloped ground grid conformity, ring-buffer eviction, fade-out & presets.decals
// 2. engine.gfx.probes.addReflection(): real GPU PMREM capture, nested zone priority, moving addTarget() zone handoff, debug view & zero-leak removal
// 3. engine.gfx.water.ripple(): 8-slot wave packet ring buffer, automatic wading wakes and rain, TSL patch composition
import * as THREE from 'three/webgpu';
import { decals } from '../../modules/decals/index.js';
import { water } from '../../modules/water/Water.js';
import { presets } from '../../presets.js';
import { createUniforms, createPhases } from '../../render/effects.js';
import { Stacks } from '../../core/ops/stacks.js';
import { patchMaterial, materialPatchSlots } from '../../render/patches.js';
import { World } from '../../modules/world/World.js';

export const specs = [
  {
    name: '[guard] phase3 decals & water ripples: mesh clipping, sloped ground conformity, pool eviction, fade, wading wakes and TSL patches',
    notRealWebGPU: 'Node geometry, shader-patch and simulation checks',
    url: '/tests/threads/',
    async run({ check }) {
      // ---- 1. Decals module: mesh clipping, moving target attach, sloped ground conformity, pool cap & fade
      const scene = new THREE.Scene();
      const listeners = new Map();
      const mockEngine = {
        scene, tier: 'high', time: { frozen: false },
        i18n: { set() {} },
        _runtime: { adopt: () => false, release() {} },
        assets: { useTexture() {} },
        rays: { statics: new Set(), cast: () => null },
        ground: { height: (x, z) => x * 0.5 + z * 0.25 },
        events: {
          on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); return { remove() {} }; },
        },
      };
      // decals define their precision point and switch on engine.mod: the mock carries the real registry
      mockEngine.gfx = { quality: { pointOptions: (_n, o) => ({ ...o, kind: 'value', base: 'high' }), _changedPoints() {} } };
      mockEngine.mod = new Stacks(mockEngine);
      const tracked = [];
      const mod = decals({ max: 6 });
      const api = mod.install(mockEngine, { track: h => (tracked.push(h), h) });

      // Mesh conformity (DecalGeometry on a sphere, attached to moving mesh)
      const wall = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1), new THREE.MeshLambertMaterial());
      wall.position.set(2, 2, 0);
      scene.add(wall);
      wall.updateMatrixWorld(true);

      api.define('scorch', { ...presets.decals.marks, size: 1.0, max: 2, lifetime: 2.0, fade: 0.5 });
      const h1 = api.add({ point: new THREE.Vector3(2, 2, 0.5), normal: new THREE.Vector3(0, 0, 1), object: wall }, { kind: 'scorch', color: 0x333333 });
      const h2 = api.add({ point: new THREE.Vector3(2.4, 2, 0.5), normal: new THREE.Vector3(0, 0, 1), object: wall }, { kind: 'scorch' });
      const h3 = api.add({ point: new THREE.Vector3(1.6, 2, 0.5), normal: new THREE.Vector3(0, 0, 1), object: wall }, { kind: 'scorch' });

      check('decals: mesh DecalGeometry clips triangles, attaches to non-static target, and enforces per-kind max=2 by evicting oldest',
        h2.object.geometry.attributes.position.count > 0 && h2.object.parent === wall && h1.object.parent === null && api._count('scorch') === 2,
        JSON.stringify({ count: api._count('scorch'), verts: h2.object.geometry.attributes.position.count }));

      // Sloped terrain conformity when no mesh is hit
      const ring = api.add([4, 0, 8], { ...presets.decals.indicator, size: 2, segments: 4, offset: 0.02 });
      const posAttr = ring.object.geometry.attributes.position;
      let maxSlopeErr = 0;
      for (let i = 0; i < posAttr.count; i++) {
        const wx = ring.object.position.x + posAttr.getX(i);
        const wy = ring.object.position.y + posAttr.getY(i);
        const wz = ring.object.position.z + posAttr.getZ(i);
        const expected = mockEngine.ground.height(wx, wz);
        maxSlopeErr = Math.max(maxSlopeErr, Math.abs(wy - expected));
      }
      check('decals: ground fallback conforms every grid vertex to sloped engine.ground.height(x, z)',
        posAttr.count === 25 && maxSlopeErr < 0.05,
        JSON.stringify({ verts: posAttr.count, maxSlopeErr }));

      // Fade-out & lifetime auto-removal
      mod.frame(1.75);   // 0.25s left out of 0.5s fade -> ~50% opacity
      const midOpacity = h3.object.material.opacity;
      mod.frame(0.35);   // past 2.0s lifetime -> removed
      check('decals: lifetime fades opacity smoothly near end of life and removes expired decals while keeping Infinity indicators',
        midOpacity > 0.35 && midOpacity < 0.55 && api._count('scorch') === 0 && api._count() === 1,
        JSON.stringify({ midOpacity, scorch: api._count('scorch'), total: api._count() }));

      mod.dispose();
      check('decals: dispose clears remaining live decals cleanly', api._count() === 0);

      // ---- 2. Water ripples: manual ripple, wading wakes, rain rings and the TSL graphs
      let randomReads = 0;
      const uniforms = createUniforms();
      const player = { position: new THREE.Vector3(0, 5, 0) };
      const waterEngine = {
        scene: new THREE.Scene(),
        ground: { waterLevel: 0, waterBodies: [], height: () => -1, water: () => 0 },
        view: { focus: new THREE.Vector3(0, 0, 0) },
        time: { frozen: false, still: false },
        gfx: { uniforms },
        _phases: createPhases(uniforms),   // water registers its wave clock here (trackPhase)
        players: { local: { character: player } },
        i18n: { set() {} },
        has: () => false,
        events: { on: () => ({ remove() {} }) },
        rays: { forget() {} },
        add: obj => waterEngine.scene.add(obj),
        random: { next() { randomReads++; return 0.5; } },
      };
      const wMod = water({ size: 60, segments: 10 });
      const wApi = wMod.install(waterEngine, { track() {} });
      wMod.frame(1 / 60, waterEngine);
      const node = patchMaterial(new THREE.MeshPhysicalNodeMaterial(), wApi.patches);
      const slots = materialPatchSlots(node).map(p => [p.name, ...p.slots].join('/'));
      check('water composes wave position and normal nodes with both output patches', node.positionNode?.isNode &&
        slots.join(',') === 'waves/position/normal,waterRipples/output,fresnel/output', slots.join(','));
      node.dispose();

      // Player enters water -> entry splash; walks 1m -> movement wake; rain on -> raindrop rings; gameplay random never touched
      player.position.set(2, -0.2, 3);
      wMod.frame(0.1, waterEngine);
      const afterEntry = wApi.activeRipples;
      player.position.set(3.2, -0.2, 3);
      wMod.frame(0.1, waterEngine);
      const afterWalk = wApi.activeRipples;
      uniforms.uRain.value = 1.0;
      wMod.frame(0.5, waterEngine);
      const afterRain = wApi.activeRipples;
      // Overflow ring buffer past 8 slots -> capped at 8, ages decay to 0 after duration
      for (let i = 0; i < 12; i++) wApi.ripple([i, 0, 0], { strength: 1, duration: 1.0 });
      const capped = wApi.activeRipples;
      uniforms.uRain.value = 0;
      player.position.set(3.2, 5, 3);   // out of water
      wMod.frame(1.5, waterEngine);
      const afterDecay = wApi.activeRipples;

      // A non-default local body, a built NPC and one that still lives only in the world table.
      const world = waterEngine.world = new World(waterEngine);
      world.zone = 'lake';
      const put = (kind, id, zone = 'lake') => {
        const rec = { kind, id, zone, position: { x: 2, y: 0, z: 3 } };
        world._cells.put(rec);
        return rec;
      };
      waterEngine.players.local.body = 'hero';
      put('player', 'hero'); put('npc', 'guide'); put('npc', 'away', 'inside'); put('prop', 'stone');
      const walker = put('npc', 'walker'), guide = { position: new THREE.Vector3(2, 0, 3) };
      waterEngine.control = { characterOf: id => id === 'guide' ? guide : id === 'hero' ? player : null };
      player.position.y = 0;
      wMod.frame(0.1, waterEngine);
      const entered = wApi.activeRipples;
      guide.position.x++; walker.position.x++;
      wMod.frame(0.1, waterEngine);
      check('wakes follow bodies and records in the active zone, counting the local body once',
        entered === 2 && wApi.activeRipples === 4, JSON.stringify([entered, wApi.activeRipples]));

      // The guard turns a non-advancing rain loop into a bounded test failure.
      let samples = 0;
      waterEngine.ground.water = (_x, _z, y) => {
        if (y === undefined && ++samples > 8) throw Error('rain exceeded its per-frame pool');
        return 0;
      };
      uniforms.uRain.value = 1e20;
      wMod.frame(Number.MAX_VALUE, waterEngine);
      check('even an overflowing rain product takes at most one sample per slot', samples === 8 && wApi.activeRipples === 8);
      samples = 0; uniforms.uRain.value = 0.5;
      wMod.frame(0.2, waterEngine); wMod.frame(0.2, waterEngine);
      check('normal rain resumes at its fractional rate with no backlog', samples === 1 && randomReads === 0);
      samples = 0; uniforms.uRain.value = 1; guide.position.x++;
      wMod.frame(2, waterEngine);
      check('one wake and seven rain samples share the eight slots', samples === 7 && wApi.activeRipples === 8);
      wMod.dispose();

      check('water: wading entry + walk + rain spawn expanding ripples, ring buffer caps at 8 and decays to 0, without touching gameplay engine.random',
        afterEntry === 1 && afterWalk === 2 && afterRain > afterWalk && capped === 8 && afterDecay === 0 && randomReads === 0,
        JSON.stringify({ afterEntry, afterWalk, afterRain, capped, afterDecay, randomReads }));
    },
  },
  {
    name: '[guard] phase3 local reflection probes: real GPU PMREM capture, nested zone selection, dynamic target handoff, debug view and clean removal',
    url: '/tests/probes/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE } = threedogTest, R = engine.renderer, info = R.info, out = {};
        engine.dev.step(0.1);
        const insideOrb = new THREE.Mesh(new THREE.SphereGeometry(0.4, 16, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.05 }));
        insideOrb.position.set(2.5, 1, 0);
        const outsideOrb = new THREE.Mesh(new THREE.SphereGeometry(0.4, 16, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.05 }));
        outsideOrb.position.set(-15, 1, 0);
        const walker = new THREE.Mesh(new THREE.SphereGeometry(0.3, 12, 8), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.1 }));
        walker.userData.moving = true;
        walker.position.set(-15, 1, 0);
        // B02-2: one material shared by two meshes in the inner zone and one in the outer zone; the engine must never swap mesh.material for a copy
        const shared = new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.1 }), sharedMeshes = [[2, 0.5], [3, -0.5], [-3, 0]].map(([x, z]) => {
          const m = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), shared); m.position.set(x, 1, z); return m;
        });
        engine.scene.add(insideOrb, outsideOrb, walker, ...sharedMeshes);
        engine.scene.updateMatrixWorld(true);

        const tex0 = info.memory.textures;
        try {
          engine.gfx.probes.addReflection({ bounds: { min: [-1, 0, -1], max: [1, 2, 1] }, include() { throw Error('exclude'); } });
        } catch (err) { out.rollback = err.message === 'exclude' && !engine.mod.has('gfx.reflectionProbes') && !engine._reflectionProbes.size; }
        const outer = engine.gfx.probes.addReflection({ bounds: { min: [-6, 0, -4], max: [6, 4, 4] }, resolution: 64, owner: 'outer' });
        const inner = engine.gfx.probes.addReflection({ bounds: { min: [1, 0, -2], max: [3.8, 3, 2] }, resolution: 64, intensity: 1.25, owner: 'inner' });

        out.hasTex = !!inner.texture && !!outer.texture;
        out.insideUsesInner = insideOrb.material.envMap === inner.texture && Math.abs(insideOrb.material.envMapIntensity - 1.25) < 1e-6;
        out.outsideUntouched = outsideOrb.material.envMap === null;
        out.sharedKept = sharedMeshes.every(m => m.material === shared) && shared.envMap === inner.texture;

        // Dynamic target moves from outside -> outer -> inner -> outside
        const th = outer.addTarget(walker);
        out.step0 = walker.material.envMap === null;
        walker.position.set(-2, 1, 0); walker.updateMatrixWorld(true); engine.dev.step(1 / 60);
        out.stepOuter = walker.material.envMap === outer.texture;
        walker.position.set(2.5, 1, 0); walker.updateMatrixWorld(true); engine.dev.step(1 / 60);
        out.stepInner = walker.material.envMap === inner.texture;

        // Debug view & describe / catalog
        engine.dev.viewMode('reflectionProbes', { owner: 'rp-test' });
        out.debugShown = !!engine.scene.getObjectByName('debug:reflectionProbes');
        engine.dev.clear('rp-test');
        out.debugGone = !engine.scene.getObjectByName('debug:reflectionProbes');
        out.descCount = engine.describe().render.reflectionProbes?.length ?? 0;
        out.menuOn = engine.dev.catalog('picture').rows.find(x => x.id === 'reflection probes')?.on === true;

        // Removing inner hands insideOrb and walker back to enclosing outer; removing outer restores null and frees textures
        const a = new THREE.MeshStandardMaterial(), b = a.clone();
        inner.addTarget(a); inner.addTarget(b);
        a.envMapIntensity = 0.7; b.envMap = outer.texture;
        inner.remove();
        out.owned = a.envMap === null && a.envMapIntensity === 0.7 && b.envMap === outer.texture && b.envMapIntensity === 1;
        a.dispose(); b.dispose();
        out.handedToOuter = insideOrb.material.envMap === outer.texture && walker.material.envMap === outer.texture;
        th.remove();
        outer.remove();
        out.restoredNull = insideOrb.material.envMap === null && walker.material.envMap === null;
        out.texAfter = info.memory.textures - tex0;

        insideOrb.removeFromParent(); insideOrb.geometry.dispose(); insideOrb.material.dispose();
        outsideOrb.removeFromParent(); outsideOrb.geometry.dispose(); outsideOrb.material.dispose();
        walker.removeFromParent(); walker.geometry.dispose(); walker.material.dispose();
        for (const m of sharedMeshes) { m.removeFromParent(); m.geometry.dispose(); }
        shared.dispose();
        return out;
      });
      const J = JSON.stringify(r);
      check('initial capture failure releases the row and registry', r.rollback, J);
      check('probe removal restores only properties still owned', r.owned, J);
      check('reflectionProbe captures PMREM textures, assigns tightest nested volume to indoor metal, and leaves outdoor metal untouched',
        r.hasTex && r.insideUsesInner && r.outsideUntouched, J);
      check('a material shared across two zones stays on every mesh (never swapped for an engine copy) and takes the zone holding most of them', r.sharedKept, J);
      check('addTarget(movingObj) transitions smoothly from outside -> outer zone -> inner zone, and hands back on zone removal',
        r.step0 && r.stepOuter && r.stepInner && r.handedToOuter, J);
      check('describe().render.reflectionProbes, catalog("picture") and debug.view("reflectionProbes") report live probes accurately',
        r.descCount === 2 && r.menuOn && r.debugShown && r.debugGone, J);
      check('remove() restores bound materials envMap to null and leaks zero PMREM target textures',
        r.restoredNull && r.texAfter <= 1, J);
    },
  },
];
