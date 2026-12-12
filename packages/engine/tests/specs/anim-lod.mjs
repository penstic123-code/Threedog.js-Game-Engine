// [guard] Animator distance / visibility LOD (core/assets/Animator.js): near models update every frame, far and off-screen ones a few times a second with
// the summed dt, so the pose at the same time matches; 200 characters cost clearly less; walking closer flushes the same frame (no stale pose).
import * as THREE from 'three';
import { Animator } from '../../core/assets/Animator.js';

const qx = a => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), a).toArray();

function model(x, z) {
  const root = new THREE.Group();
  const hips = new THREE.Bone(); hips.name = 'Hips';
  const spine = new THREE.Bone(); spine.name = 'Spine';
  hips.add(spine); root.add(hips);
  const tracks = [new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1.5, 3], [...qx(0), ...qx(1), ...qx(0)])];
  // extra bones so one mixer costs about what a real rig does (tens of animated bones)
  for (let i = 0; i < 40; i++) {
    const b = new THREE.Bone(); b.name = 'B' + i; spine.add(b);
    tracks.push(new THREE.QuaternionKeyframeTrack(`B${i}.quaternion`, [0, 1.5, 3], [...qx(0), ...qx(0.5), ...qx(0)]));
  }
  root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshBasicMaterial()));
  root.position.set(x, 0, z); root.updateMatrixWorld(true);
  root.animations = [new THREE.AnimationClip('Idle', 3, tracks)];
  return { root, spine };
}
function world() {
  const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  cam.position.set(0, 1.5, 0); cam.lookAt(0, 1.5, -1); cam.updateMatrixWorld(true);
  const hooks = [], added = {}, others = [];
  const engine = {
    camera: cam, cameras: { renderCameras: () => [engine.camera, ...others] }, surface: () => 0, events: { emit() {} }, time: { still: false },
    describe: { add: (k, f) => { added[k] = f; } },
    _onAnimate: fn => { hooks.push(fn); return { remove() { hooks.splice(hooks.indexOf(fn), 1); } }; },
  };
  // no renderer here: a frame is the hooks, then "drawing" = onBeforeRender of every model the test marks as in view (what three does for what it draws)
  const hidden = new Set();
  const frame = dt => { hooks.slice().forEach(h => h(dt)); for (const r of w.roots) if (!hidden.has(r)) r.traverse(o => o.isMesh && o.onBeforeRender()); };
  const w = { engine, cam, frame, added, hidden, roots: [], others };
  return w;
}
function spawn(w, x, z, cfg) {
  const m = model(x, z); w.roots.push(m.root);
  const anim = new Animator(w.engine, m.root, { fade: 0, states: { idle: { clip: 'Idle' } }, ...cfg });
  anim.go('idle');
  return { ...m, anim };
}
const ang = b => 2 * Math.atan2(b.quaternion.x, b.quaternion.w);

export const specs = [
  {
    name: '[guard] animator LOD: near every frame, far / off-screen summed dt gives the same pose, closer flushes at once, 200 models cost less',
    notRealWebGPU: 'Node animation-mixer checks',
    url: '/tests/threads/',
    async run({ check }) {
      const dt = 1 / 60;
      // 1. tiers: near (10 m ahead), far (120 m ahead), behind the camera (not drawn: hidden)
      {
        const w = world();
        const near = spawn(w, 0, -10), far = spawn(w, 0, -120), back = spawn(w, 0, 20), off = spawn(w, 0, -120, { lod: false });
        w.hidden.add(back.root);
        w.frame(dt); w.frame(dt);   // the first frames: the not-drawn model gets one frame of grace, everybody updates on the first
        const t0 = [ang(near.spine), ang(far.spine), ang(back.spine)];
        w.frame(dt);
        check('near model advances every frame', ang(near.spine) !== t0[0], String(ang(near.spine)));
        check('far model waits (1/15 s)', ang(far.spine) === t0[1], String(ang(far.spine)));
        check('model that was not drawn waits (2/15 s)', ang(back.spine) === t0[2]);
        for (let i = 0; i < 6; i++) w.frame(dt);   // 9 frames in total: far updated on frames 1, 5, 9
        // same time point: far (1/15 s at 60 fps: every 4th frame) after 9 frames = every-frame model after 8 frames: equal within tolerance
        check('far pose at the interval boundary equals the every-frame pose', Math.abs(ang(far.spine) - ang(off.spine)) < 1e-6, JSON.stringify([ang(far.spine), ang(off.spine)]));
        const c = w.added.animLod();
        w.frame(dt);   // 10 frames: the not-drawn model (hidden from frame 3, last updated on 2) updates now with the summed dt
        check('not-drawn pose at its interval boundary equals the every-frame pose', Math.abs(ang(back.spine) - ang(off.spine)) < 1e-6, JSON.stringify([ang(back.spine), ang(off.spine)]));
        check('describe().animLod counts the tiers', c.near === 1 && c.far === 1 && c.hidden === 1, JSON.stringify(c));
        // 3. walking closer: far -> near flushes the pile the same frame, no stale pose
        w.frame(dt); w.frame(dt);   // mid-interval for the far model
        far.root.position.set(0, 0, -10); far.root.updateMatrixWorld(true);
        w.frame(dt);
        check('far to near: updated in the very frame it became near', Math.abs(ang(far.spine) - ang(near.spine)) < 1e-6, JSON.stringify([ang(far.spine), ang(near.spine)]));
      }
      // 4. the update rate is per second: a far model at 30 and at 144 fps updates as often in a second of play
      {
        const perSecond = fps => {
          const w = world(), far = spawn(w, 0, -120);
          let n = 0; const up = far.anim.update.bind(far.anim); far.anim.update = d => { n++; up(d); };
          for (let i = 0; i < fps; i++) w.frame(1 / fps);   // the first frame updates at once: count from there
          n = 0;
          for (let i = 0; i < fps * 2; i++) w.frame(1 / fps);
          return n / 2;
        };
        const slow = perSecond(30), fast = perSecond(144);
        check('far tier: as many updates a second at 30 fps as at 144 fps', Math.abs(slow - fast) <= 1, `30 fps ${slow}/s, 144 fps ${fast}/s`);
      }
      // 5. the tier goes by size on screen: 50 m ahead is mid through a 60° lens, near through a 10° one (it looks about 9 m away)
      {
        const w = world(), m = spawn(w, 0, -50);
        w.frame(1 / 60); w.frame(1 / 60);
        const wide = m.anim._tier;
        w.cam.fov = 10; w.cam.updateProjectionMatrix(); w.frame(1 / 60);
        check('a narrow lens takes the nearer tier at the same spot', wide === 'mid' && m.anim._tier === 'near', `${wide} -> ${m.anim._tier}`);
      }
      // 6. orthographic: size on screen comes from the view box alone, so models 10 m and 120 m away share a tier, and widening the box moves them both
      {
        const w = world(), o = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 1000);
        o.position.copy(w.cam.position); o.quaternion.copy(w.cam.quaternion); o.updateMatrixWorld(true);
        w.engine.camera = o;
        const a = spawn(w, 0, -10), b = spawn(w, 0, -120);
        w.frame(1 / 60); w.frame(1 / 60);
        const tight = [a.anim._tier, b.anim._tier];
        o.top = 50; o.bottom = -50; o.left = -50; o.right = 50; o.updateProjectionMatrix(); w.frame(1 / 60);
        const wide = [a.anim._tier, b.anim._tier];
        check('orthographic: a 10 m tall view box is near for both, a 100 m one far for both', tight.join() === 'near,near' && wide.join() === 'far,far', JSON.stringify({ tight, wide }));
      }
      // 7. split screen: a model far from the main camera but beside a second render camera takes the near tier; the second camera alone decides nothing when it is far too
      {
        const w = world(), m = spawn(w, 0, -120), n = spawn(w, 0, -121);
        const second = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
        second.position.set(0, 1.5, -112); second.updateMatrixWorld(true);
        w.others.push(second);
        w.frame(1 / 60); w.frame(1 / 60);
        check('split screen: a model 8 m from the second camera is near, though 120 m from the main one', m.anim._tier === 'near' && n.anim._tier === 'near', `${m.anim._tier}, ${n.anim._tier}`);
        w.others.length = 0; w.frame(1 / 60);
        check('without the second camera it is far again', m.anim._tier === 'far', m.anim._tier);
      }
      // 2. 200 models: CPU time of the animation hooks, LOD on vs off (same machine, same load, so a ratio is the honest number)
      {
        const run = lod => {
          const w = world();
          for (let i = 0; i < 200; i++) spawn(w, ((i % 20) - 10) * 8, -(10 + Math.floor(i / 20) * 20), lod ? {} : { lod: false });
          for (let i = 0; i < 20; i++) w.frame(dt);
          const t = performance.now();
          for (let i = 0; i < 240; i++) w.frame(dt);
          return (performance.now() - t) / 240;
        };
        const off = run(false), on = run(true);
        console.log(`anim lod 200 models: ${off.toFixed(3)} ms/frame every frame, ${on.toFixed(3)} ms/frame with lod (x${(off / on).toFixed(2)})`);
        check('200 models: lod lowers the animation time per frame', on < off * 0.85, `${off.toFixed(3)} vs ${on.toFixed(3)} ms`);
      }
    },
  },
];
