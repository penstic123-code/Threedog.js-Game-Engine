// engine.dev.inspect.hdr (core/inspect/InspectHdr.js) on a scene whose light is known by hand: the frame it reads must carry the sun's direct light and its shadow, so a lit / shaded
// ratio read from it equals the one worked out from the light's numbers. Why this scene: the readouts that compare a sunlit wall with a shaded one (the inn gate's M1) trust
// inspect.hdr to draw the sun and its shadow map the way the player's frame does; a frame without them would read about 1 everywhere.
export const specs = [{
  name: 'inspect.hdr：太阳正照的墙，受光 / 阴影比等于按太阳照度手算的值（10% 以内）',
  url: '/tests/perf/index.html?mode=world',
  async run({ check, ev }) {
    const r = await ev(async () => {
      const { THREE, createEngine } = threedogTest;
      const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'inspect-hdr-sun', pixelRatio: 1, lights: false });
      await e.start(); e.dev.halt?.();
      // a white Lambert wall in the plane z = 0 facing +z; the sun comes from (0, 0.6, 0.8), so cos(theta) on the wall is 0.8; an ambient light is the only light in the shadow
      const ES = 3, A = 0.25, COS = 0.8, toSun = new THREE.Vector3(0, 0.6, COS);
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(10, 8), new THREE.MeshLambertMaterial({ color: 0xffffff }));
      wall.receiveShadow = true;
      // a board above the picture, in front of the left half of the wall: its shadow along -toSun covers x < 0 from y = 4 down to y = 4 - 0.75 * 8 = -2 (the camera sees y in about -3.2..3.2)
      const board = new THREE.Mesh(new THREE.BoxGeometry(6, 0.1, 8), new THREE.MeshLambertMaterial({ color: 0x808080 }));
      board.position.set(-3, 4, 4); board.castShadow = true;
      const sun = new THREE.DirectionalLight(0xffffff, ES);
      sun.position.copy(toSun).multiplyScalar(20); sun.castShadow = true; sun.shadow.mapSize.setScalar(1024);
      Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 10, bottom: -10, near: 1, far: 50 }); sun.shadow.camera.updateProjectionMatrix();
      e.scene.add(wall, board, sun, sun.target, new THREE.AmbientLight(0xffffff, A));
      e.camera.position.set(0, 0, 12); e.camera.lookAt(0, 0, 0); e.camera.fov = 30; e.camera.updateProjectionMatrix();
      e.dev.step(1 / 30, { render: true });   // one ordinary frame first: whatever the player's frame prepares (shadow map, light nodes) the readout must not depend on
      const W = 160, H = 90, img = await e.dev.inspect.hdr({ width: W, height: H });
      // mean red of a 10 x 10 block around a pixel (white light on a white wall: r = g = b)
      const block = (cx, cy) => { let s = 0; for (let y = cy - 5; y < cy + 5; y++) for (let x = cx - 5; x < cx + 5; x++) s += img.data[(y * W + x) * 4]; return s / 100; };
      const lit = block(W * 3 / 4, H / 2), shade = block(W / 4, H / 2);
      e.dispose?.();
      return { lit, shade, expect: (ES * COS + A) / A, litAbs: ES * COS + A };
    });
    // Lambert: radiance = albedo / pi x irradiance for the direct and the ambient light alike, so lit / shade = (E_sun cos + A) / A = (3 x 0.8 + 0.25) / 0.25 = 10.6
    const ratio = r.lit / r.shade;
    check('受光 / 阴影 = (3 x 0.8 + 0.25) / 0.25 = 10.6，相差 10% 以内', Math.abs(ratio - r.expect) <= 0.1 * r.expect, `measured ${ratio.toFixed(3)} expected ${r.expect}`);
    check('受光处的辐亮度 = 照度 / pi（反照率 1；曝光不进线性帧）', Math.abs(r.lit - r.litAbs / Math.PI) <= 0.1 * r.litAbs / Math.PI, `lit ${r.lit.toFixed(4)} expected ${(r.litAbs / Math.PI).toFixed(4)}`);
  },
}];
