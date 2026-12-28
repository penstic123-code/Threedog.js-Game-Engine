import { THREE } from 'threedog-native/core';

// Put frequently edited scenery here. Keep controls and ongoing player state in main.mjs.
// After saving, run npm run live -- reload module stage.mjs in the matching dev session.
/** @param {import('threedog-native/core').NativeEngine} engine */
export function install(engine) {
  const name = 'myStage';
  /** @type {import('threedog').ModuleDef} */
  const part = { name, type: 'picture', provides: [name], install: (_, ctx) => build(engine, ctx) };
  if (engine.has(name)) engine.use(part, { replaces: name });
  else engine.use(part);
}

/** @param {import('threedog-native/core').NativeEngine} engine @param {import('threedog').ModuleCtx} ctx */
function build(engine, ctx) {
  const floor = engine.gfx.mesh(new THREE.PlaneGeometry(24, 24), { color: 0xd9c6ac, roughness: .82 });
  ctx.track({ remove() { engine.remove(floor); } });
  floor.name = 'floor';
  floor.rotation.x = -Math.PI / 2;
  engine.scene.add(floor);
}
