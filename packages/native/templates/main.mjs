import { THREE, runGame } from 'threedog-native/core';

// Run with npm start. Look up optional services with npm run --silent schema -- services.
// Edit scenery in stage.mjs. For repeated previews see npm run --silent schema -- live.scene.
// runGame owns daylight here. A plain THREE.Mesh works too. Override only what the project draws differently.
// Keep the generated key through title changes and releases. Change it for a separate game.
await runGame({ saveKey: 'starter-project' }, async engine => {
  const { scene, camera, gfx, input, onFixed } = engine;
  camera.position.set(2, 1.6, 5);
  camera.lookAt(0, 0, 0);

  // Ordinary Three geometry. gfx.mesh also accepts { positions, indices, hexColors }.
  const mesh = gfx.mesh(new THREE.TorusKnotGeometry(.82, .24, 160, 24), { color: 0x167d92, roughness: .36 });
  mesh.name = 'knot';
  mesh.geometry.computeBoundingBox();
  mesh.position.y = -mesh.geometry.boundingBox.min.y;
  camera.position.y += mesh.position.y;
  scene.add(mesh);

  // The same scene module runs in a packaged game and in a reloadable dev session.
  if (engine.hot) await engine.hot.loadModule(import.meta.dirname + '/stage.mjs');
  else (await import('./stage.mjs')).install(engine);

  // @intent state:knot Toggle the knot's light response with F. Press again to restore.
  // @preserve state:knot Keep the floor material and the daylight rig unchanged.
  let response;
  // Expose the existing value for a short --observe run or a live game.state query.
  engine.describe.add('knot', () => ({ banded: !!response }));
  input.bind({ toggle: ['KeyF'] });
  onFixed(() => {
    if (!input.pressed('toggle')) return;
    if (response) { response.remove(); response = undefined; }
    else response = gfx.terms.overrideDiffuseResponse({ bands: 3 }, { mesh });
  });
});
