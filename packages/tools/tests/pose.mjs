// engine.dev.pose (core/scene/pose.js): show adds a shotRig to engine.cameras at priority 1000 (a cut, named 'pose'), the handle's remove() gives the view back to
// whoever was live before (a cutscene keeps its camera); bad input is rejected with a code. The camera service itself is tested in the page (cameras service, group-hcc).
import * as THREE from 'three';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const { Pose } = await import(pathToFileURL(join(ENGINE, 'core/scene/pose.js')).href);
const { Events } = await import(pathToFileURL(join(ENGINE, 'core/base/Events.js')).href);

export const name = 'engine.dev.pose: show / remove / parse';

export async function run({ check }) {
  // a stand-in for engine.cameras: the same add(rigFactory, { priority, blend, name }) -> handle, the highest priority live and the latest among equals
  const engine = { camera: new THREE.PerspectiveCamera(60), view: { focus: new THREE.Vector3() }, events: new Events(), mod: { has: () => false, get: () => ({ value: () => null }) } };
  const stack = [];
  const live = () => stack.reduce((top, h) => (!top || h.priority >= top.priority ? h : top), null);
  // addOwn: the engine's own cameras (pose among them) skip the playthrough scope; the stand-in has no session, so it is add() here
  engine.cameras = { add(rig, opts = {}) { const h = { rig: rig.make ? rig.make(engine) : rig, ...opts, priority: opts.priority ?? 0, remove: () => { stack.splice(stack.indexOf(h), 1); } }; stack.push(h); return h; },
    addOwn(rig, opts) { return this.add(rig, opts); } };
  const cuts = []; engine.events.on('camera:shot', c => cuts.push(c.name));
  const v = new Pose(engine);
  const shown = v.show({ position: [0, 2, 10], target: [0, 2, 0], fov: 35 });
  check('show adds a still shot at the pose, priority 1000, a cut', shown && live().name === 'pose' && live().priority === 1000 && live().blend === 0 && live().rig.camera.position.z === 10 && live().rig.camera.fov === 35);
  check('show announces the cut, so the light pool settles at once', cuts.join() === '(pose)');
  const focus = live().rig.focus(new THREE.Vector3());
  check('[guard] the world loads around what the pose looks at: the focus of the shot is the target', focus.z === 0 && focus.y === 2);
  const dir = new THREE.Vector3(); live().rig.camera.getWorldDirection(dir);
  check('the camera looks at the target (down -z)', dir.z < -0.99);
  shown.remove();
  check('the handle show returns gives the camera back', live() === null);
  // a cutscene held the camera first: a pose on top, then remove, hands it back to the cutscene (not to nobody)
  const cut = engine.cameras.add({ camera: new THREE.PerspectiveCamera(), update() {} }, { priority: 100, name: 'timeline' });
  const on = v.show({ position: [0, 2, 10], target: [0, 2, 0], fov: 50 });
  check('the pose is above the cutscene', live().name === 'pose');
  on.remove();
  check('remove hands the camera back to the cutscene that held it', live().name === 'timeline');
  cut.remove();
  check('no camera left: the game gets the view', live() === null);
  let code = null; try { v.show({ position: [1, 2] }); } catch (err) { code = err.code; }
  check('a position that is not [x, y, z] throws pose-define', code === 'pose-define');
  check('parse reads the URL form, and rejects a fov of 0 / 500 / NaN', Pose.parse('0,5,5,0,0,0').position.join() === '0,5,5' && Pose.parse('0,5,5,0,0,0,60').fov === 60
    && Pose.parse('0,5,5,0,0,0,0') === null && Pose.parse('0,5,5,0,0,0,500') === null && Pose.parse('1,2,3') === null);
}
