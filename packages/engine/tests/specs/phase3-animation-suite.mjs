// Commercial 3D character animation suite tests (core/assets/maskLayer.js, core/assets/ik.js, Animator.js, Character.js):
//   1. 8-directional 2D blend space (`blend2d`) + automatic local `moveX` / `moveZ` on Character during strafing.
//   2. Bone-mask animation layers (`anim.addLayer({ mask: 'upper' })`): upper-body slash / aim without diluting lower-body stride, smooth fade-out, exact restore.
//   3. Two-bone limb IK (`anim.addLimb`), slope-aligned foot IK (`addFeet({ alignSlope, maxTilt, footOffset })`), and weighted spine aim (`addAim({ weights })`).

const SETUP = () => {
  engine.dev.halt();
  const p = engine.players.local.character, a = p.anim, model = a.root, v = new THREE.Vector3();
  a.sync('idle', 0.3);
  const run = n => { for (let i = 0; i < n; i++) a.update(1 / 30); model.updateMatrixWorld(true); };
  const pose = () => { const out = []; model.traverse(o => { if (o.isBone) out.push(...o.quaternion.toArray(), ...o.position.toArray()); }); return out; };
  const diff = (x, y) => Math.max(...x.map((n, i) => Math.abs(n - y[i])));
  const at = name => model.getObjectByName(name).getWorldPosition(v).clone();
  return { p, a, model, run, pose, diff, at };
};

export const specs = [
  {
    name: 'Blend2D & Character strafe: 8-way directional space interpolates smoothly without opposite-direction leak, syncs stride beats, and reads Character moveX/moveZ',
    url: '/tests/anim/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready === true, null, { timeout: 20000 });
      const r = await ev(async () => {
        engine.dev.halt();
        // Build synthetic 8-way clips on a test bone rig so every directional weight and timeScale is exact
        const root = new THREE.Group();
        const bone = new THREE.Bone(); bone.name = 'Hip'; root.add(bone);
        const mkClip = (name, dur, xVal) => new THREE.AnimationClip(name, dur, [
          new THREE.VectorKeyframeTrack('Hip.position', [0, dur], [xVal, 0, 0, xVal, 0, 1]),
        ]);
        const D = Math.SQRT1_2;
        root.animations = [
          mkClip('Idle', 2.0, 0),
          mkClip('F', 1.0, 1), mkClip('B', 1.0, -1), mkClip('L', 0.8, -2), mkClip('R', 0.8, 2),
          mkClip('FL', 0.9, 3), mkClip('FR', 0.9, 4), mkClip('BL', 0.9, -3), mkClip('BR', 0.9, -4),
        ];
        const anim = engine.assets.animate(root, {
          fade: 0,
          states: {
            strafe: {
              params: ['moveX', 'moveZ'],
              sync: true,
              blend2d: [
                { clip: 'Idle', at: [0, 0] },
                { clip: 'F', at: [0, 1] }, { clip: 'B', at: [0, -1] },
                { clip: 'L', at: [-1, 0] }, { clip: 'R', at: [1, 0] },
                { clip: 'FL', at: [-D, D] }, { clip: 'FR', at: [D, D] },
                { clip: 'BL', at: [-D, -D] }, { clip: 'BR', at: [D, -D] },
              ],
            },
          },
        });
        const weights = () => Object.fromEntries([...anim.actions.entries()].map(([k, act]) => [k, act.getEffectiveWeight()]));

        anim.set('moveX', 0).set('moveZ', 0);
        anim.go('strafe');
        anim.update(1 / 60);
        const atOrigin = weights();

        // Exact cardinal East (right strafe)
        anim.set('moveX', 1).set('moveZ', 0);
        anim.update(1 / 60);
        const atRight = weights();

        // Halfway angle between Forward (0, 1) and Forward-Right (D, D): angle ~22.5 deg
        const ang = Math.PI / 8;
        anim.set('moveX', Math.sin(ang)).set('moveZ', Math.cos(ang));
        anim.update(1 / 60);
        const betweenFFR = weights();
        const tsF = anim.actions.get('F').getEffectiveTimeScale();
        const tsFR = anim.actions.get('FR').getEffectiveTimeScale();
        // Effective cycle period of both F (1.0s) and FR (0.9s) must match: dur / timeScale === meanDur
        const periodDiff = Math.abs(1.0 / tsF - 0.9 / tsFR);

        // Character local moveX / moveZ computation when strafing right relative to facing (+Z)
        const p = engine.players.local.character;
        p.facing = 0; // facing +Z; local right along -cos/-sin convention: forward=(0,1), right=(-1,0) or (+1,0)
        const hold = engine.control.take(p, {
          owner: 'strafe-test', layer: 'script',
          step: () => ({ dx: 0.05, dz: 0 }),
        });
        engine.dev.step(1 / 60);
        const charParams = { moveX: p.anim.params.moveX, moveZ: p.anim.params.moveZ };
        hold.remove();
        anim.dispose();

        return { atOrigin, atRight, betweenFFR, periodDiff, charParams };
      });
      check('origin (0,0) selects Idle at weight 1 and zeroes directional clips',
        Math.abs(r.atOrigin.Idle - 1) < 1e-6 && r.atOrigin.F === 0 && r.atOrigin.B === 0, JSON.stringify(r.atOrigin));
      check('exact right strafe (1,0) gives R=1 with zero backward/left leak',
        Math.abs(r.atRight.R - 1) < 1e-6 && r.atRight.L === 0 && r.atRight.B === 0, JSON.stringify(r.atRight));
      check('22.5 deg forward-right blends F and FR smoothly (~0.5 each), sum=1, zero backward leak',
        r.betweenFFR.F > 0.4 && r.betweenFFR.FR > 0.4 && r.betweenFFR.B === 0 && r.betweenFFR.BL === 0
        && Math.abs(Object.values(r.betweenFFR).reduce((s, x) => s + x, 0) - 1) < 1e-5, JSON.stringify(r.betweenFFR));
      check('sync: true phase-locks blended clip periods so footfalls land together', r.periodDiff < 1e-5, JSON.stringify(r));
      check('Character updates local moveX / moveZ automatically during lateral movement',
        Math.abs(r.charParams.moveX) > 0.2 && Math.abs(r.charParams.moveZ) < 0.05, JSON.stringify(r.charParams));
    },
  },
  {
    name: 'Bone-mask layer (anim.addLayer): upper-body attack plays at full strength while lower-body legs stay 100% on Run, fades out cleanly, and remove() restores exact pose',
    url: '/tests/anim/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready === true, null, { timeout: 20000 });
      const r = await ev(async () => {
        engine.dev.halt();
        const a = engine.players.local.character.anim, model = a.root;
        a.sync('run', 0.25);
        const step = n => { for (let i = 0; i < n; i++) a.update(1 / 30); model.updateMatrixWorld(true); };
        step(15);   // let initial idle -> run crossfade settle completely to weight 1.0 before snapshotting

        // Snapshot pure Run pose on legs and upper body
        const legBones = [], upperSample = [];
        model.traverse(o => {
          if (!o.isBone) return;
          if (/leg|foot|shin|thigh/i.test(o.name)) legBones.push(o);
          if (/arm|hand|wrist|shoulder|head|chest|spine/i.test(o.name)) upperSample.push(o);
        });
        const snap = list => list.flatMap(b => [...b.quaternion.toArray(), ...b.position.toArray()]);
        const maxDiff = (x, y) => Math.max(0, ...x.map((n, i) => Math.abs(n - y[i])));

        const runLegs = snap(legBones);
        const runUpper = snap(upperSample);
        const fullPose0 = []; model.traverse(o => { if (o.isBone) fullPose0.push(...o.quaternion.toArray(), ...o.position.toArray()); });

        const upper = a.addLayer({
          name: 'upper',
          mask: 'upper',
          fade: 0.1,
          states: { slash: { clip: 'Sword_Slash', loop: false } },
        });
        upper.sync('slash', 0.24);
        step(1);

        const maskedLegs = snap(legBones);
        const maskedUpper = snap(upperSample);
        const descOn = a.describe().layers;

        // Release sync and fade out to null -> returns to pure Run pose
        upper.sync(null);
        step(6);
        const fadedUpper = snap(upperSample);

        // Sync again then remove() immediately -> exact pose restored on the spot
        upper.sync('slash', 0.24);
        step(1);
        upper.remove();
        const fullPoseAfter = []; model.traverse(o => { if (o.isBone) fullPoseAfter.push(...o.quaternion.toArray(), ...o.position.toArray()); });

        return {
          legCount: legBones.length,
          upperCount: upperSample.length,
          legDrift: maxDiff(maskedLegs, runLegs),
          upperChange: maxDiff(maskedUpper, runUpper),
          fadedDiff: maxDiff(fadedUpper, runUpper),
          removedDiff: maxDiff(fullPoseAfter, fullPose0),
          descOn,
          descAfter: a.describe().layers ?? null,
        };
      });
      check('upper mask moves upper-body bones strongly while leaving leg bones 100% untouched',
        r.legCount >= 2 && r.upperCount >= 2 && r.legDrift < 1e-7 && r.upperChange > 0.05, JSON.stringify(r));
      check('describe().layers reports the active masked layer and clears after remove()',
        r.descOn?.[0]?.name === 'upper' && r.descOn[0].state === 'slash' && r.descOn[0].weight === 1 && r.descAfter === null, JSON.stringify(r));
      check('releasing the masked layer crossfades back to base locomotion', r.fadedDiff < 1e-6, JSON.stringify(r));
      check('remove() restores the exact unmasked skeleton pose immediately', r.removedDiff < 1e-7, JSON.stringify(r));
    },
  },
  {
    name: 'IK suite: addLimb two-bone hand reach + grip rotation, addFeet slope ankle tilt vs flat stair tread, and addAim spine weights',
    url: '/tests/anim/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready === true, null, { timeout: 20000 });
      const r = await ev(async src => {
        const { a, model, run, pose, diff, at } = eval(`(${src})`)();
        run(3);
        const base = pose();

        // 1. Two-bone limb IK on a synthetic 3-bone arm (and auto-detected King arm/leg)
        const armRoot = new THREE.Group();
        const shoulder = new THREE.Bone(), elbow = new THREE.Bone(), hand = new THREE.Bone();
        shoulder.name = 'UpperArmL'; elbow.name = 'LowerArmL'; hand.name = 'HandL';
        shoulder.position.set(0, 1.4, 0); elbow.position.set(0, -0.3, 0.03); hand.position.set(0, -0.28, 0);
        armRoot.add(shoulder); shoulder.add(elbow); elbow.add(hand);
        engine.scene.add(armRoot);
        armRoot.updateMatrixWorld(true);
        const armAnim = engine.assets.animate(armRoot);
        const gripTarget = new THREE.Object3D();
        gripTarget.position.set(0.18, 1.22, 0.36);
        gripTarget.quaternion.setFromEuler(new THREE.Euler(0.5, -0.4, 0.25));
        engine.scene.add(gripTarget);
        gripTarget.updateMatrixWorld(true);

        const limb = armAnim.addLimb({ limb: 'leftArm', target: gripTarget, alignRotation: true, fade: 0 });
        armAnim.update(1 / 30); armRoot.updateMatrixWorld(true);
        const handPosErr = hand.getWorldPosition(new THREE.Vector3()).distanceTo(gripTarget.position);
        const handRotDot = Math.abs(hand.getWorldQuaternion(new THREE.Quaternion()).dot(gripTarget.quaternion));
        limb.remove(); armRoot.updateMatrixWorld(true);
        const armRestored = shoulder.quaternion.equals(new THREE.Quaternion()) && elbow.quaternion.equals(new THREE.Quaternion()) && hand.quaternion.equals(new THREE.Quaternion());
        armAnim.dispose(); armRoot.removeFromParent(); gripTarget.removeFromParent();

        // 2. Slope ankle alignment on King's addFeet: 20-deg ramp tilts ankles, while a vertical step cliff stays flat
        const fqFlatL = model.getObjectByName('FootL').getWorldQuaternion(new THREE.Quaternion());
        const slopeTan = Math.tan(20 * Math.PI / 180);
        const feet = a.addFeet({
          fade: 0, speed: 60, alignSlope: true, maxTilt: 30,
          ground: (x, z) => z * slopeTan,
        });
        run(25);
        const fqSlopeL = model.getObjectByName('FootL').getWorldQuaternion(new THREE.Quaternion());
        const slopeTiltDeg = 2 * Math.acos(Math.min(1, Math.abs(fqFlatL.dot(fqSlopeL)))) * 180 / Math.PI;

        // Vertical cliff edge under FootL (dz step of 0.4m across 0.16m -> slope > 1.15): rejected so ankle does not roll onto riser
        const L0 = at('FootL');
        feet.set({ ground: (x, z) => (z > L0.z ? 0.2 : 0) });
        run(25);
        const fqCliffL = model.getObjectByName('FootL').getWorldQuaternion(new THREE.Quaternion());
        const cliffTiltDeg = 2 * Math.acos(Math.min(1, Math.abs(fqFlatL.dot(fqCliffL)))) * 180 / Math.PI;
        feet.remove();
        const afterFeet = diff(pose(), base);

        // 3. Weighted spine + neck + head aim distribution
        const qNeck0 = model.getObjectByName('Neck').getWorldQuaternion(new THREE.Quaternion());
        const qHead0 = model.getObjectByName('Head').getWorldQuaternion(new THREE.Quaternion());
        const aim = a.addAim({ bones: ['Neck', 'Head'], weights: [0.2, 0.8], target: [2.0, 1.5, 2.0], fade: 0, speed: 720 });
        run(10);
        const neckDeg = 2 * Math.acos(Math.min(1, Math.abs(qNeck0.dot(model.getObjectByName('Neck').getWorldQuaternion(new THREE.Quaternion()))))) * 180 / Math.PI;
        // Total head rotation includes neck's 20% + head's own 80%
        const headLocal0 = model.getObjectByName('Head').quaternion.clone();
        aim.remove();
        const headLocalBase = model.getObjectByName('Head').quaternion.clone();
        const headOwnDeg = 2 * Math.acos(Math.min(1, Math.abs(headLocal0.dot(headLocalBase)))) * 180 / Math.PI;
        const afterAim = diff(pose(), base);

        return { handPosErr, handRotDot, armRestored, slopeTiltDeg, cliffTiltDeg, afterFeet, neckDeg, headOwnDeg, afterAim };
      }, SETUP.toString());
      check('addLimb reaches target within 1 mm and aligns hand grip rotation to target Object3D',
        r.handPosErr < 1e-3 && r.handRotDot > 0.999 && r.armRestored, JSON.stringify(r));
      check('addFeet tilts ankle onto a 20-deg ramp (~20 deg +- 3 deg) and stays flat (< 1 deg) on a vertical stair riser',
        Math.abs(r.slopeTiltDeg - 20) < 3 && r.cliffTiltDeg < 1 && r.afterFeet < 1e-8, JSON.stringify(r));
      check('addAim weights [0.2, 0.8] gives Head ~4x the turn of Neck and restores cleanly on remove()',
        r.neckDeg > 2 && r.headOwnDeg > r.neckDeg * 2.5 && r.afterAim < 1e-8, JSON.stringify(r));
    },
  },
];
