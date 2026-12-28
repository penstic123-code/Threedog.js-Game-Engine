// Timeline camera and path steps (helper of Timeline.js): a shot adds a camera of its own (a shotRig at priority 100 in engine.cameras) and removes it when the run ends;
// a path moves any object (a character, the camera) along a spline. Each function takes the Timeline as `t`.
// One writer: a step writes what it drives only while its camera is the live one (written). Out of charge its clock runs on and it writes nothing; back in charge it writes where its
// clock is. So a shot under a higher camera, or a path on a character something above the cutscene has, ends on time and leaves the real owner's values alone.
import * as THREE from 'three/webgpu';
import { vec3 as v3 } from '../../core/base/math.js';
import { surfaceOr } from '../../core/scene/ground.js';
import { shotRig } from '../../core/scene/shotRig.js';
import { PRIORITY } from '../../core/scene/cameras.js';


/** The one check: a timed step whose step(k) runs only while mine() says it is in charge */
const written = (t, run, mine, o) => t._timed(run, { ...o, step: k => { if (mine()) o.step(k); } });
/** Is this run's camera the live one */
const onCamera = (t, st) => t.engine.cameras.live() === st.h;

/** Camera: { from?, to: { position, lookAt }, duration, ease, fov } or { release: true } */
export function cameraStep(t, c, run) {
  const e = t.engine;
  if (c.release) { releaseCamera(t, run); return Promise.resolve(); }
  const st = takeCamera(t, run);
  let fromP, fromL, fromFov, toP, toL;
  const pos = new THREE.Vector3();
  const lookOf = l => l?.isObject3D ? l.getWorldPosition(new THREE.Vector3()) : l;          // may look at a moving / nested object
  return written(t, run, () => onCamera(t, st), {
    duration: c.duration ?? 1, ease: c.ease ?? 'inOutCubic',
    start: () => {
      const cam = e.camera;
      fromP = c.from?.position ? v3(c.from.position) : cam.position.clone();
      toP = c.to?.position ? v3(c.to.position) : fromP.clone();
      // start look-at: use it if given, otherwise keep the current view direction at the same distance as the target
      if (c.from?.lookAt) fromL = v3(lookOf(c.from.lookAt));
      else { const d = c.to?.lookAt ? Math.max(1, cam.position.distanceTo(v3(lookOf(c.to.lookAt)))) : 10; fromL = cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(d).add(cam.position); }
      toL = c.to?.lookAt ? v3(lookOf(c.to.lookAt)) : fromL.clone();
      fromFov = c.from?.fov ?? cam.fov;
    },
    step: k => {
      const cam = st.rig.camera;
      if (c.to?.lookAt?.isObject3D) c.to.lookAt.getWorldPosition(toL);
      st.look.lerpVectors(fromL, toL, k);
      st.rig.focusAt = null;   // a previous path followed the camera instead of the look target
      const target = c.fov ?? c.to?.fov;
      const fov = target != null && cam.fov !== undefined ? (fromFov ??= cam.fov) + (target - fromFov) * k : undefined;   // a real orthographic camera has none
      st.rig.set({ position: pos.lerpVectors(fromP, toP, k), lookAt: st.look, fov });   // the shot's look point is the display centre: the world loads where the shot looks
    },
  });
}
function takeCamera(t, run) {
  const e = t.engine;
  if (!run.cam) {
    // a camera of its own, starting where the view is now (no cut): the camera that was live comes back when it is removed, and two overlapping runs are two cameras.
    // fov: the lens it starts with (null on an orthographic view), so the shot does not jump to the base lens
    const cam = e.camera, look = cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(10).add(cam.position);
    const h = e.cameras.addOwn(shotRig({ position: cam.position, lookAt: look, fov: cam.fov ?? null }), { priority: PRIORITY.cutscene, blend: 0 });
    run.cam = { look, h, rig: h.rig };
  }
  return run.cam;
}
export function releaseCamera(t, run) {
  const st = run.cam; if (!st) return;
  run.cam = null;
  st.h.remove();   // the view goes back to the next camera on the stack, blended
}

/** Path: { object, points, duration, ease, lookAhead, ground, closed, curve: 'catmullrom'|'centripetal'|'chordal', tension } */
export function pathStep(t, p, run) {
  // a character (Character) can be passed directly
  const e = t.engine, chr = p.object?.root?.isObject3D ? p.object : null, obj = chr ? chr.root : p.object;
  if (!obj || !p.points?.length) return Promise.resolve();
  const pts = p.points.map(x => v3(x));   // before the character is marked: a bad point throws, and nothing would unmark it
  // a character on a path is the cutscene's to drive until the run ends (core/ops/control.js): its keys / walk / behavior pause meanwhile
  if (chr) { t._take(run, chr); t._pathing.set(chr.id, (t._pathing.get(chr.id) ?? 0) + 1); }
  const unpath = () => { if (!chr) return; const n = (t._pathing.get(chr.id) ?? 1) - 1; if (n > 0) t._pathing.set(chr.id, n); else t._pathing.delete(chr.id); };
  if (pts.length === 1) pts.unshift(obj.position.clone());
  const curve = new THREE.CatmullRomCurve3(pts, !!p.closed, p.curve ?? 'centripetal', p.tension ?? 0.5);
  const zeroLength = !(curve.getLength() > 1e-6);
  const isCam = obj === e.camera;
  const st = isCam ? takeCamera(t, run) : null;
  // the camera goes through the cutscene's own rig (st.rig.set), not onto engine.camera or the rig's camera: the rig puts its stored pose back on that camera every frame
  const pos = new THREE.Vector3(), ahead = new THREE.Vector3();
  const mine = isCam ? () => onCamera(t, st) : chr ? () => !!t._held.get(chr.id)?.h.placing : () => true;
  return written(t, run, mine, {
    duration: p.duration ?? 2, ease: p.ease ?? 'inOutSine',
    step: progress => {
      const k = Math.min(1, Math.max(0, progress));
      if (zeroLength) pos.copy(pts[pts.length - 1]);
      else curve.getPointAt(k, pos);
      if (p.ground === true || typeof p.ground === 'number') pos.y = surfaceOr(e, pos.x, pos.z, pos.y, pos.y) + (typeof p.ground === 'number' ? p.ground : 0);
      if (isCam) st.rig.set({ position: pos }); else obj.position.copy(pos);
      if (p.lookAhead && !zeroLength) {
        const k2 = Math.min(1, k + p.lookAhead);
        if (k2 - k > 1e-4) {
          curve.getPointAt(k2, ahead);
          if (p.upright !== false && !isCam) ahead.y = pos.y;           // keep the character upright, only turn the horizontal heading
          if (isCam) { st.look.copy(ahead); st.rig.set({ lookAt: ahead }); } else {
            obj.lookAt(ahead);
            if (chr && 'facing' in chr) chr.facing = obj.rotation.y;     // sync the character's own facing too, so it does not turn back after the walk
          }
        }
      }
      if (isCam) (st.rig.focusAt ??= new THREE.Vector3()).copy(pos);   // the world loads along the path, not around where the shot first looked
    },
  }).then(r => {
    // the path moved the model, not the mover: the character's world record (the player's) catches up once, so a save right after the cutscene has the new
    // place. Not while another owner has it: the path wrote nothing on its last step, and the record is that owner's
    unpath();
    if (chr?.recordId && chr.syncRecord && mine()) e.ops.allow(() => chr.syncRecord());
    return r;
  }, err => { unpath(); throw err; });
}
