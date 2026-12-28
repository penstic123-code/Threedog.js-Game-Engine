#!/usr/bin/env node
// Three failures that used to be silent or unnamed now say what is wrong:
//   camera   a NaN camera position throws native-camera-not-finite (it drew only the background)
//   geometry a Mesh with geometry null throws native-mesh-no-geometry naming the mesh (it was "Cannot read properties of null")
//   sky sun  with explicit lights the engine sun is in the scene with or without a sky (as in the browser); under lights: false sky() warns once (sky-no-sun)
// Usage: node examples/loud-errors-check.mjs
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { sky } = await import('@threedog/kits/open-world');

const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const make = async opts => { const e = createEngine({ headless: true, width: 160, height: 90, urlState: false, quality: { preset: 'low', rt: false, log: false }, ...opts }); await e.start(); return e; };
const codeOf = f => { try { f(); } catch (err) { return err; } return null; };

{
  const e = await make();
  check(!e.gfx.lights.sun.parent, 'low-level Native createEngine leaves daylight to the caller');
  e.camera.position.set(NaN, 1, 2);
  const err = codeOf(() => e.renderer.render(e.scene, e.camera));
  check(err?.code === 'native-camera-not-finite' && /PerspectiveCamera/.test(err.message), `NaN camera throws a named error (${err?.code})`);
  e.camera.position.set(0, 1, 2);
  e.camera.scale.x = NaN;
  check(codeOf(() => e.renderer.render(e.scene, e.camera))?.code === 'native-camera-not-finite', 'NaN scale with finite camera translation is rejected');
  e.camera.scale.x = 1;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()); mesh.name = 'merged'; mesh.geometry = null;
  const root = new THREE.Group(); root.name = 'level'; root.add(mesh); e.scene.add(root);
  const err2 = codeOf(() => e.renderer.render(e.scene, e.camera));
  check(err2?.code === 'native-mesh-no-geometry' && /level\/merged/.test(err2.message), `null geometry names the mesh (${err2?.message})`);
  await e.dispose();
}
{
  const e = await make({ lights: true });
  e.use(sky({ time: 0.5 }));
  const sun = e.gfx.lights.sun;
  check(!!sun.parent, 'lights:true: the engine sun is in the scene under the sky');
  e.unuse('sky');
  check(!!sun.parent, 'removing the sky leaves the engine sun in the scene');
  await e.dispose();
}
{
  const warns = []; const w = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  const e = await make({ lights: false });
  e.use(sky({ time: 0.5 }));
  console.warn = w;
  check(!e.gfx.lights.sun.parent && warns.filter(m => /sky-no-sun/.test(m)).length === 1, `lights:false: sun stays out and one sky-no-sun warning (${warns.length})`);
  await e.dispose();
}
if (fails.length) process.exit(1);
console.log('ok  loud-errors');
process.exit(0);
