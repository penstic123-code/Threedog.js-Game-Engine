// [guard] The low preset keeps every shadow and draws it at lower precision: the sun's map is smaller and redrawn every other frame, the point and spot lights' maps are half size
// (gfx.lightShadows); the player's shadows row stays the master switch.
// Why: low used to set shadows.enabled false (then dropped the lamps' shadows), so a roofed room was lit by the sun straight through its roof, a wrong picture and not a cheaper one.
const J = JSON.stringify;

export const specs = [
  {
    name: '[guard] low preset: the sun keeps a (small, every-other-frame) shadow map, point and spot lights keep casting with half-size maps that come back at high; the shadows row still turns everything off',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, THREE = T.THREE, E = T.mk(T.createEngine, 'low-shadows'), out = {};
        E.use(T.all.settings());
        const point = new THREE.PointLight(0xffffff, 5, 20); point.castShadow = true; point.position.set(2, 3, 0);
        const spot = new THREE.SpotLight(0xffffff, 5, 20); spot.castShadow = true; spot.position.set(-2, 3, 0);
        const own = new THREE.DirectionalLight(0xffffff, 1); own.castShadow = true; own.position.set(5, 9, 5);
        const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); m.castShadow = m.receiveShadow = true;
        E.scene.add(point, spot, own, own.target, m);
        out.game = { point: point.shadow.mapSize.x, spot: spot.shadow.mapSize.x };   // what the game gave (three's default 512); this page's software GPU starts on the low preset already
        await E.start(); E.dev.step(0.2);
        const sun = E.gfx.lights.sun, snap = () => ({ enabled: E.gfx.shadows.enabled, renderer: E.renderer.shadowMap.enabled, sun: sun.castShadow, own: own.castShadow, point: point.castShadow, spot: spot.castShadow, auto: sun.shadow.autoUpdate, map: sun.shadow.mapSize.x, pointMap: point.shadow.mapSize.x, spotMap: spot.shadow.mapSize.x });
        out.before = snap();
        E.settings.applyPreset('low'); E.dev.step(0.2);
        out.low = snap(); out.lowLevel = E.mod.get('gfx.shadows').value(); out.lowMap = !!sun.shadow.shadowNode?.lights?.every(l => l.shadow.map);   // the engine sun draws its cascades' maps, never its own
        E.settings.set('shadows', false); E.dev.step(0.1);
        out.off = snap();
        E.settings.set('shadows', true); E.settings.applyPreset('high'); E.dev.step(0.2);
        out.high = snap();
        E.dispose();
        return out;
      });
      check('before any preset: everything casts', r.before.enabled && r.before.sun && r.before.point && r.before.spot, J(r.before));
      check('low: shadows stay on, the sun and a directional light of the game cast, the sun has a drawn map of 1024', r.low.enabled && r.low.renderer && r.low.sun && r.low.own && r.lowMap && r.low.map === 1024, J([r.low, r.lowMap]));
      check('low: the sun redraws every other frame (autoUpdate off at the gfx.shadows low level)', r.lowLevel === 'low' && r.low.auto === false, J(r.low));
      check('low: point and spot lights still cast, with maps half the size the game gave', r.low.point && r.low.spot && r.game.point > 0 && r.low.pointMap === r.game.point / 2 && r.low.spotMap === r.game.spot / 2, J([r.game, r.low]));
      check("the player's shadows row off still turns every shadow off", !r.off.enabled && !r.off.renderer, J(r.off));
      check('high gives the lamps their full maps back and the sun its every-frame map', r.high.enabled && r.high.point && r.high.spot && r.high.pointMap === r.game.point && r.high.spotMap === r.game.spot && r.high.auto === true && r.high.map === 2048, J(r.high));
    },
  },
  {
    name: '[guard] low preset: the floor of a roofed box is not lit by the sun (pixel readback), and the adaptive ladder at its lowest still leaves the sun casting',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, THREE = T.THREE, E = T.mk(T.createEngine, 'low-roof', { autoExposure: false }), out = {};
        E.use(T.all.settings());
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 })); floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true;
        const roof = new THREE.Mesh(new THREE.BoxGeometry(14, 0.3, 14), new THREE.MeshStandardMaterial({ color: 0x888888 })); roof.position.y = 3; roof.castShadow = roof.receiveShadow = true;
        E.scene.add(floor, roof);
        // a camera below the roof level, outside the box, looking at the floor centre under the roof, and the same floor point with the roof hidden as the sunlit reference
        const cam = E.camera; cam.position.set(0, 1.5, 13); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
        const R = E.renderer, W = R.domElement.width, H = R.domElement.height, c2 = Object.assign(document.createElement('canvas'), { width: W, height: H }), ctx = c2.getContext('2d');
        const lum = () => {
          // two frames: the low preset redraws the sun's map every other frame by design, so a change (the roof hidden) shows in the map one frame later at worst
          E.dev.step(0.1, { describe: false }); E.dev.step(0.1, { describe: false });
          ctx.clearRect(0, 0, W, H); ctx.drawImage(R.domElement, 0, 0, W, H);
          const v = new THREE.Vector3(0, 0, 0).project(cam), x = Math.round((v.x + 1) / 2 * W), y = Math.round((1 - v.y) / 2 * H), k = (y * W + x) * 4, b = ctx.getImageData(0, 0, W, H).data;
          return 0.2126 * b[k] + 0.7152 * b[k + 1] + 0.0722 * b[k + 2];
        };
        await E.start();
        E.settings.applyPreset('low');
        out.roofed = lum();
        roof.visible = false; out.open = lum(); roof.visible = true;
        // auto quality runs only in the 'auto' mode (a fixed preset holds it off), so the ladder is walked there
        E.settings.applyPreset('auto');
        // adaptive: every window counts as far over budget, so the ladder walks to its last step
        // (the controller is driven directly with a 50 ms frame cost: a headless page has no real frames to judge)
        const a = E.view.adaptive; a.on = true; a.lowered = false;
        for (let i = 0; i < 60; i++) E._adapt(1, 50, false, false);
        E.dev.step(0.1, { describe: false });
        out.lowest = { lowered: a.lowered, held: [...a.held.keys()], sun: E.gfx.lights.sun.castShadow, enabled: E.gfx.shadows.enabled, renderer: E.renderer.shadowMap.enabled, ratio: E.describe().render.scale.current /* buffer x scene scale: the resolution step moves s, not the buffer */, min: a.min };
        E.dispose();
        return out;
      });
      check('the roof shades the floor at low: under the roof it is well below the same floor point with no roof', r.open > 0 && r.roofed < r.open * 0.85, J(r));
      check('adaptive at its lowest step (the ladder did walk down: resolution at its floor): the sun still casts and shadows stay on', r.lowest.lowered && r.lowest.ratio <= r.lowest.min + 0.01 && r.lowest.sun && r.lowest.enabled && r.lowest.renderer, J(r.lowest));
    },
  },
];
