// [guard] Bone-mask layers (core/assets/maskLayer.js) hold their pose when clip time stands still and hand back the base pose with no stale frame.
// three's mixer writes a bone only when its value changed and restores a bind-time value when the last action stops; the layer must not depend on either.
import * as THREE from 'three';
import { Animator } from '../../core/assets/Animator.js';

const qx = a => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), a).toArray();
const angle = q => 2 * Math.atan2(q.x, q.w);

function rig() {
  const root = new THREE.Group();
  const hips = new THREE.Bone(); hips.name = 'Hips';
  const spine = new THREE.Bone(); spine.name = 'Spine';
  root.add(hips); hips.add(spine);
  root.animations = [
    // base: Spine 0.5 -> 1.5 rad over 4 s, so the base angle at time t is 0.5 + t / 4
    new THREE.AnimationClip('Idle', 4, [new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 4], [...qx(0.5), ...qx(1.5)])]),
    new THREE.AnimationClip('Slash', 1, [new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1], [...qx(-1), ...qx(-0.2)])]),
  ];
  const engine = { surface: () => 0, events: { emit() {} }, _onAnimate: () => ({ remove() {} }), time: { still: false } };
  const anim = new Animator(engine, root, { fade: 0, states: { idle: { clip: 'Idle' } } });
  anim.go('idle');
  return { anim, spine, base: t => 0.5 + t / 4 };
}

export const specs = [
  {
    name: '[guard] mask layer pose: holds through dt 0 and repeated sync, no stale pose on fade-out or remove()',
    notRealWebGPU: 'Node animation-mixer checks',
    url: '/tests/threads/',
    async run({ check }) {
      // 1. pause (dt 0) and a sync() at a lower rate than the frames: the masked pose stays
      {
        const { anim, spine } = rig();
        const up = anim.addLayer({ mask: 'Spine', fade: 0, states: { slash: { clip: 'Slash' } } });
        up.go('slash');
        for (let i = 0; i < 6; i++) anim.update(1 / 30);
        const moving = angle(spine.quaternion);
        const paused = [];
        for (let i = 0; i < 3; i++) { anim.update(0); paused.push(angle(spine.quaternion)); }
        check('mask layer: the masked pose stays while time is stopped (dt 0)',
          moving < -0.6 && paused.every(a => Math.abs(a - moving) < 1e-6), JSON.stringify({ moving, paused }));

        const synced = [];
        for (let f = 0; f < 6; f++) { up.sync('slash', 0.1 * Math.floor(f / 2)); anim.update(1 / 60); synced.push(angle(spine.quaternion)); }
        // expected Slash angle at t: -1 + 0.8 t; two frames share each t
        const err = Math.max(...synced.map((a, f) => Math.abs(a - (-1 + 0.8 * 0.1 * Math.floor(f / 2)))));
        check('mask layer: sync() with the same t on two frames does not flicker back to the base pose', err < 1e-4, JSON.stringify(synced));
      }
      // 2. fade-out: every frame after the fade ends shows the current base pose, not the pose from when the layer started
      {
        const { anim, spine, base } = rig();
        let t = 0;
        const step = dt => { anim.update(dt); t += dt; };
        step(1 / 30);
        const up = anim.addLayer({ mask: 'Spine', fade: 0, states: { slash: { clip: 'Slash' } } });
        up.go('slash');
        for (let i = 0; i < 10; i++) step(1 / 30);
        up.go(null, { fade: 0.1 });
        let worst = 0;
        let zeroFrames = 0;
        for (let i = 0; i < 12; i++) {
          step(1 / 30);
          if (up.describe().weight === 0) { zeroFrames++; worst = Math.max(worst, Math.abs(angle(spine.quaternion) - base(t))); }
        }
        check('mask layer: after a fade-out the bones show the current base pose on every frame', zeroFrames >= 8 && worst < 1e-5, JSON.stringify({ worst, zeroFrames }));
      }
      // 3. remove() while active, then a paused frame: base pose
      {
        const { anim, spine, base } = rig();
        let t = 0;
        const step = dt => { anim.update(dt); t += dt; };
        step(1 / 30);
        const up = anim.addLayer({ mask: 'Spine', fade: 0, states: { slash: { clip: 'Slash' } } });
        up.go('slash');
        for (let i = 0; i < 10; i++) step(1 / 30);
        up.remove();
        const afterRemove = angle(spine.quaternion);
        step(0);
        const afterPause = angle(spine.quaternion);
        check('mask layer: remove() puts back the current base pose and it stays there',
          Math.abs(afterRemove - base(t)) < 1e-5 && Math.abs(afterPause - base(t)) < 1e-5, JSON.stringify({ afterRemove, afterPause, base: base(t) }));
      }
    },
  },
];
