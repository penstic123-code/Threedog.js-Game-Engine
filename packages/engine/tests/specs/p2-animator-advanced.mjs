// P2-2 advanced skeletal animation primitives regression suite:
//   1. Multi-bone FABRIK IK (anim.addChain): dotted bone lookup, convergence < 0.02 m, pole bias, weight/remove restore, param validation.
//   2. Spring Bone secondary dynamics (anim.addSpring): trailing lag, maxAngle clamp, damped convergence, reset(), hold(), remove().
//   3. Additive animation layer (anim.addLayer({ blendMode: 'additive' })): deltaQ/deltaP over base pose, partial weight, weight=0/remove restore, validation.
//   4. Morph Targets blending (setMorph / getMorph / morphNames): smooth fade, multi-mesh sync, describe().morphs, hold(), unknown-name warning, null release, dispose() restore.

export const specs = [
  {
    name: 'P2-2: Animator advanced primitives (FABRIK addChain, Spring addSpring, additive maskLayer, Morph Targets)',
    url: '/tests/anim/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready === true, null, { timeout: 20000 });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      const r = await ev(async () => {
        engine.dev.halt();

        // Check API availability first so baseline fails cleanly with diagnostic details
        const probeRoot = new THREE.Group();
        const probeAnim = engine.assets.animate(probeRoot);
        const api = {
          addChain: typeof probeAnim.addChain === 'function',
          addSpring: typeof probeAnim.addSpring === 'function',
          setMorph: typeof probeAnim.setMorph === 'function',
          getMorph: typeof probeAnim.getMorph === 'function',
          morphNames: typeof probeAnim.morphNames === 'function',
        };
        probeAnim.dispose();
        if (!api.addChain || !api.addSpring || !api.setMorph || !api.getMorph || !api.morphNames) {
          return { ok: false, stage: 'api-missing', api };
        }

        const quatErr = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a.dot(b))));

        // =====================================================================
        // 1. Multi-bone FABRIK IK (anim.addChain)
        // =====================================================================
        const chainRoot = new THREE.Group();
        const tailBones = [];
        for (let i = 0; i < 4; i++) {
          const b = new THREE.Bone();
          // glTF strips dots from Blender names like 'Tail.001' -> 'Tail001'
          b.name = `Tail00${i + 1}`;
          b.position.set(0, i === 0 ? 1.0 : 0.4, 0);
          if (i === 0) chainRoot.add(b); else tailBones[i - 1].add(b);
          tailBones.push(b);
        }
        engine.scene.add(chainRoot);
        chainRoot.updateMatrixWorld(true);
        const chainAnim = engine.assets.animate(chainRoot);
        const chainBaseQ = tailBones.map(b => b.quaternion.clone());

        // Reachable target within total chain length 1.2 m from Tail001 at (0, 1, 0)
        const targetPos = new THREE.Vector3(0.55, 1.45, 0.55);
        const chain = chainAnim.addChain({
          bones: ['Tail.001', 'Tail.002', 'Tail.003', 'Tail.004'],
          target: targetPos,
          pole: [0, 1.5, 2.0],
          iterations: 12,
          tolerance: 0.002,
          fade: 0,
        });
        chainAnim.update(1 / 60);
        chainRoot.updateMatrixWorld(true);
        const tipPos = tailBones[3].getWorldPosition(new THREE.Vector3());
        const chainDistErr = tipPos.distanceTo(targetPos);
        const midZWithPosPole = tailBones[1].getWorldPosition(new THREE.Vector3()).z;
        const chainDesc = chainAnim.describe().ik;

        // Flip pole to -Z and check middle joint shifts toward -Z while still reaching target
        chain.set({ pole: [0, 1.5, -2.0] });
        chainAnim.update(1 / 60);
        chainRoot.updateMatrixWorld(true);
        const midZWithNegPole = tailBones[1].getWorldPosition(new THREE.Vector3()).z;
        const chainDistErrNegPole = tailBones[3].getWorldPosition(new THREE.Vector3()).distanceTo(targetPos);

        // weight: 0 restores base pose
        chain.set({ weight: 0, fade: 0 });
        chainAnim.update(1 / 60);
        const chainZeroErr = Math.max(...tailBones.map((b, i) => quatErr(b.quaternion, chainBaseQ[i])));

        // Re-engage then remove() restores exact pose immediately
        chain.set({ weight: 1, fade: 0 });
        chainAnim.update(1 / 60);
        chain.remove();
        const chainRemoveErr = Math.max(...tailBones.map((b, i) => quatErr(b.quaternion, chainBaseQ[i])));

        // Param validation errors
        let chainErrShort = '', chainErrIter = '', chainErrUnknown = '';
        try { chainAnim.addChain({ bones: ['Tail001'], target: [0, 1, 0] }); } catch (e) { chainErrShort = e.message; }
        try { chainAnim.addChain({ bones: ['Tail001', 'Tail002'], target: [0, 1, 0], iterations: 0 }); } catch (e) { chainErrIter = e.message; }
        try { chainAnim.addChain({ bones: ['Tail001', 'Tail002'], target: [0, 1, 0], boguz: 1 }); } catch (e) { chainErrUnknown = e.message; }

        const chainLiveAfterRemove = chainAnim.live;
        chainAnim.dispose();
        chainRoot.removeFromParent();

        // =====================================================================
        // 2. Spring Bone secondary dynamics (anim.addSpring)
        // =====================================================================
        const springRoot = new THREE.Group();
        const hairBones = [];
        for (let i = 0; i < 3; i++) {
          const b = new THREE.Bone();
          b.name = `Hair00${i + 1}`;
          b.position.set(0, i === 0 ? 1.5 : -0.35, 0);
          if (i === 0) springRoot.add(b); else hairBones[i - 1].add(b);
          hairBones.push(b);
        }
        engine.scene.add(springRoot);
        springRoot.updateMatrixWorld(true);
        const springAnim = engine.assets.animate(springRoot);
        const springBaseQ = hairBones.map(b => b.quaternion.clone());

        const maxAngleDeg = 40;
        const spring = springAnim.addSpring({
          bones: ['Hair.001', 'Hair.002', 'Hair.003'],
          stiffness: 22,
          damping: 0.35,
          gravity: [0, -9.8, 0],
          drag: 0.1,
          maxAngle: maxAngleDeg,
          fade: 0,
        });
        springAnim.update(1 / 60);
        const springDesc = springAnim.describe().ik;

        // Translate root rapidly along +X to induce trailing deflection
        let peakAngleRad = 0;
        let hasNaN = false;
        for (let i = 0; i < 12; i++) {
          springRoot.position.x += 0.25;
          springRoot.updateMatrixWorld(true);
          springAnim.update(1 / 60);
          for (let j = 0; j < hairBones.length; j++) {
            const q = hairBones[j].quaternion;
            if (!Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w)) hasNaN = true;
            peakAngleRad = Math.max(peakAngleRad, quatErr(q, springBaseQ[j]));
          }
        }
        const maxAngleRad = maxAngleDeg * Math.PI / 180;

        // Hold root stationary so damped spring converges back toward rest pose
        for (let i = 0; i < 150; i++) springAnim.update(1 / 60);
        const settledAngleRad = Math.max(...hairBones.map((b, i) => quatErr(b.quaternion, springBaseQ[i])));

        // Deflect again, then verify reset() zeroes deflection immediately
        for (let i = 0; i < 6; i++) {
          springRoot.position.x -= 0.3;
          springRoot.updateMatrixWorld(true);
          springAnim.update(1 / 60);
        }
        const beforeResetRad = Math.max(...hairBones.map((b, i) => quatErr(b.quaternion, springBaseQ[i])));
        spring.reset();
        springAnim.update(1 / 60);
        const afterResetRad = Math.max(...hairBones.map((b, i) => quatErr(b.quaternion, springBaseQ[i])));

        // Verify hold() pauses spring writes and release resets cleanly
        const holdH = springAnim.hold();
        const heldQ = hairBones.map(b => b.quaternion.clone());
        springRoot.position.x += 1.0;
        springRoot.updateMatrixWorld(true);
        springAnim.update(1 / 60);
        const heldDrift = Math.max(...hairBones.map((b, i) => quatErr(b.quaternion, heldQ[i])));
        holdH.remove();
        springAnim.update(1 / 60);
        const afterHoldRad = Math.max(...hairBones.map((b, i) => quatErr(b.quaternion, springBaseQ[i])));

        // Deflect once more, then remove() restores exact base pose
        springRoot.position.x += 0.4;
        springRoot.updateMatrixWorld(true);
        springAnim.update(1 / 60);
        spring.remove();
        const springRemoveErr = Math.max(...hairBones.map((b, i) => quatErr(b.quaternion, springBaseQ[i])));

        let springErrEmpty = '';
        try { springAnim.addSpring({ bones: [] }); } catch (e) { springErrEmpty = e.message; }

        springAnim.dispose();
        springRoot.removeFromParent();

        // =====================================================================
        // 3. Additive animation layer (anim.addLayer({ blendMode: 'additive' }))
        // =====================================================================
        const addRoot = new THREE.Group();
        const hips = new THREE.Bone(); hips.name = 'Hips';
        const spine = new THREE.Bone(); spine.name = 'Spine';
        const legL = new THREE.Bone(); legL.name = 'UpperLegL';
        // Give Spine a non-identity bind pose to verify delta is relative to reference pose
        const refSpineQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.2);
        const refSpineP = new THREE.Vector3(0, 1.0, 0);
        spine.quaternion.copy(refSpineQ);
        spine.position.copy(refSpineP);
        legL.position.set(-0.2, 0, 0);
        addRoot.add(hips); hips.add(spine); hips.add(legL);

        const qBaseSpine = refSpineQ.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.4));
        const qBaseLeg = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.5);
        const qDeltaY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.3);
        const qAddSpine = refSpineQ.clone().multiply(qDeltaY);
        const pAddSpine = refSpineP.clone().add(new THREE.Vector3(0, 0.12, 0));

        const baseClip = new THREE.AnimationClip('BaseWalk', 1.0, [
          new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1], [...qBaseSpine.toArray(), ...qBaseSpine.toArray()]),
          new THREE.VectorKeyframeTrack('Spine.position', [0, 1], [...refSpineP.toArray(), ...refSpineP.toArray()]),
          new THREE.QuaternionKeyframeTrack('UpperLegL.quaternion', [0, 1], [...qBaseLeg.toArray(), ...qBaseLeg.toArray()]),
        ]);
        const addClip = new THREE.AnimationClip('BreatheRecoil', 1.0, [
          new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1], [...qAddSpine.toArray(), ...qAddSpine.toArray()]),
          new THREE.VectorKeyframeTrack('Spine.position', [0, 1], [...pAddSpine.toArray(), ...pAddSpine.toArray()]),
        ]);
        addRoot.animations = [baseClip, addClip];
        engine.scene.add(addRoot);

        const addAnim = engine.assets.animate(addRoot, {
          fade: 0,
          states: { walk: { clip: 'BaseWalk' } },
        });
        addAnim.go('walk', { fade: 0 });
        addAnim.update(1 / 60);
        const baseMixerQ = spine.quaternion.clone();
        const baseMixerP = spine.position.clone();

        const addLayer = addAnim.addLayer({
          name: 'recoil',
          mask: ['Spine'],
          blendMode: 'additive',
          fade: 0,
          states: { breathe: { clip: 'BreatheRecoil' } },
        });
        addLayer.go('breathe', { fade: 0 });
        addAnim.update(1 / 60);

        const expectedFullQ = qBaseSpine.clone().multiply(qDeltaY);
        const expectedFullP = refSpineP.clone().add(new THREE.Vector3(0, 0.12, 0));
        const addFullQErr = quatErr(spine.quaternion, expectedFullQ);
        const addFullPErr = spine.position.distanceTo(expectedFullP);
        const addLegDrift = quatErr(legL.quaternion, qBaseLeg);
        const addNotOverride = quatErr(spine.quaternion, qAddSpine);
        const addDesc = addLayer.describe();

        // Half weight check
        addLayer.set({ weight: 0.5 });
        addAnim.update(1 / 60);
        const halfDeltaQ = new THREE.Quaternion().slerp(qDeltaY, 0.5);
        const expectedHalfQ = qBaseSpine.clone().multiply(halfDeltaQ);
        const expectedHalfP = refSpineP.clone().add(new THREE.Vector3(0, 0.06, 0));
        const addHalfQErr = quatErr(spine.quaternion, expectedHalfQ);
        const addHalfPErr = spine.position.distanceTo(expectedHalfP);

        // Weight 0 restores base pose
        addLayer.set({ weight: 0 });
        addAnim.update(1 / 60);
        const addZeroQErr = Math.max(...spine.quaternion.toArray().map((v, i) => Math.abs(v - baseMixerQ.toArray()[i])));
        const addZeroPErr = spine.position.distanceTo(baseMixerP);

        // Re-enable then remove() restores base pose immediately
        addLayer.set({ weight: 1 });
        addAnim.update(1 / 60);
        addLayer.remove();
        const addRemoveQErr = Math.max(...spine.quaternion.toArray().map((v, i) => Math.abs(v - baseMixerQ.toArray()[i])));
        const addRemovePErr = spine.position.distanceTo(baseMixerP);

        let addErrMode = '';
        try { addAnim.addLayer({ mask: ['Spine'], blendMode: 'multiply' }); } catch (e) { addErrMode = e.message; }

        // Scenario A: override upper layer + additive recoil layer share Spine; remove lower (override) first
        const qOverrideSpine = refSpineQ.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -0.55));
        const ovClip = new THREE.AnimationClip('AimOverride', 1.0, [
          new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1], [...qOverrideSpine.toArray(), ...qOverrideSpine.toArray()]),
        ]);
        const qDeltaZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.25);
        const addClip2 = new THREE.AnimationClip('FlinchAdd', 1.0, [
          new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1], [...refSpineQ.clone().multiply(qDeltaZ).toArray(), ...refSpineQ.clone().multiply(qDeltaZ).toArray()]),
        ]);
        addRoot.animations.push(ovClip, addClip2);

        const ovLayer = addAnim.addLayer({
          name: 'upperOv',
          mask: ['Spine'],
          blendMode: 'override',
          fade: 0,
          states: { aim: { clip: 'AimOverride' } },
        });
        const recoilLayer = addAnim.addLayer({
          name: 'recoilTop',
          mask: ['Spine'],
          blendMode: 'additive',
          fade: 0,
          states: { breathe: { clip: 'BreatheRecoil' } },
        });
        ovLayer.go('aim', { fade: 0 });
        recoilLayer.go('breathe', { fade: 0 });
        addAnim.update(1 / 60);
        const ovPlusAddErr = quatErr(spine.quaternion, qOverrideSpine.clone().multiply(qDeltaY));

        // Remove bottom override layer first: top additive layer must immediately re-base onto base walk pose
        ovLayer.remove();
        const afterOvRemoveImmediateErr = quatErr(spine.quaternion, expectedFullQ);
        for (let i = 0; i < 10; i++) addAnim.update(1 / 60);
        const afterOvRemove10FramesErr = quatErr(spine.quaternion, expectedFullQ);

        // Remove remaining additive layer: must return cleanly to base walk pose with zero stale override residue
        recoilLayer.remove();
        const afterBothRemovedQErr = Math.max(...spine.quaternion.toArray().map((v, i) => Math.abs(v - baseMixerQ.toArray()[i])));
        const afterBothRemovedPErr = spine.position.distanceTo(baseMixerP);

        // Scenario B: dual additive layers sharing Spine removed in forward order (l1.remove(); l2.remove()) on the same frame
        const a1 = addAnim.addLayer({
          name: 'add1',
          mask: ['Spine'],
          blendMode: 'additive',
          fade: 0,
          states: { breathe: { clip: 'BreatheRecoil' } },
        });
        const a2 = addAnim.addLayer({
          name: 'add2',
          mask: ['Spine'],
          blendMode: 'additive',
          fade: 0,
          states: { flinch: { clip: 'FlinchAdd' } },
        });
        a1.go('breathe', { fade: 0 });
        a2.go('flinch', { fade: 0 });
        addAnim.update(1 / 60);
        const dualAddBothErr = quatErr(spine.quaternion, qBaseSpine.clone().multiply(qDeltaY).multiply(qDeltaZ));
        a1.remove();
        const dualAddAfterFirstErr = quatErr(spine.quaternion, qBaseSpine.clone().multiply(qDeltaZ));
        a2.remove();
        const dualAddAfterBothQErr = Math.max(...spine.quaternion.toArray().map((v, i) => Math.abs(v - baseMixerQ.toArray()[i])));
        const dualAddAfterBothPErr = spine.position.distanceTo(baseMixerP);

        addAnim.dispose();
        addRoot.removeFromParent();

        // =====================================================================
        // 4. Morph Targets blending (setMorph / getMorph / morphNames)
        // =====================================================================
        const morphRoot = new THREE.Group();
        const makeMorphMesh = (name, dict, init) => {
          const geo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
          const pos = geo.attributes.position;
          geo.morphAttributes.position = Object.keys(dict).map(() => pos.clone());
          const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
          mesh.name = name;
          mesh.morphTargetDictionary = { ...dict };
          mesh.morphTargetInfluences = [...init];
          return mesh;
        };
        const faceMesh = makeMorphMesh('Face', { smile: 0, blink: 1 }, [0, 0.1]);
        const browMesh = makeMorphMesh('Brow', { smile: 0 }, [0]);
        morphRoot.add(faceMesh, browMesh);
        engine.scene.add(morphRoot);

        const morphAnim = engine.assets.animate(morphRoot);
        const names = morphAnim.morphNames();
        const liveBefore = morphAnim.live;

        // Smooth fade from 0 -> 0.8 over 0.2 s
        const setOk = morphAnim.setMorph('smile', 0.8, { fade: 0.2 });
        const liveAfterSet = morphAnim.live;
        morphAnim.update(0.1);
        const midWeight = morphAnim.getMorph('smile');
        const midMeshSync = Math.abs(faceMesh.morphTargetInfluences[0] - browMesh.morphTargetInfluences[0]);
        morphAnim.update(0.15);
        const endWeight = morphAnim.getMorph('smile');
        const endFace = faceMesh.morphTargetInfluences[0];
        const endBrow = browMesh.morphTargetInfluences[0];
        const descMorphs = morphAnim.describe().morphs;

        // Unknown morph name warns once and returns false without throwing
        let unknownRet = null;
        const { warns: unknownWarns } = await __t.warns(() => {
          unknownRet = morphAnim.setMorph('smyle', 0.5);
        });

        // hold() pauses morph updates
        morphAnim.setMorph('blink', 1.0, { fade: 0.2 });
        const mh = morphAnim.hold();
        const blinkHeldBefore = morphAnim.getMorph('blink');
        morphAnim.update(0.15);
        const blinkHeldAfter = morphAnim.getMorph('blink');
        mh.remove();
        morphAnim.update(0.25);
        const blinkResumed = morphAnim.getMorph('blink');

        // Releasing smile with null restores baseline 0; releasing blink restores baseline 0.1 and leaves LIVE
        morphAnim.setMorph('smile', null);
        const smileAfterNull = morphAnim.getMorph('smile');
        const faceSmileNull = faceMesh.morphTargetInfluences[0];
        const descAfterNull = morphAnim.describe().morphs;

        // dispose() restores remaining active morph override ('blink') back to baseline 0.1
        morphAnim.dispose();
        const blinkAfterDispose = faceMesh.morphTargetInfluences[1];
        const liveAfterDispose = morphAnim.live;

        // Also test clip-less _leave() when last morph is released with null
        const m2 = engine.assets.animate(morphRoot);
        m2.setMorph('smile', 0.5);
        const m2LiveOn = m2.live;
        m2.setMorph('smile', null);
        const m2LiveOff = m2.live;
        m2.dispose();
        morphRoot.removeFromParent();

        return {
          ok: true,
          chain: {
            distErr: chainDistErr,
            distErrNegPole: chainDistErrNegPole,
            midZWithPosPole,
            midZWithNegPole,
            zeroErr: chainZeroErr,
            removeErr: chainRemoveErr,
            desc: chainDesc,
            liveAfterRemove: chainLiveAfterRemove,
            errShort: chainErrShort,
            errIter: chainErrIter,
            errUnknown: chainErrUnknown,
          },
          spring: {
            peakAngleRad,
            maxAngleRad,
            hasNaN,
            settledAngleRad,
            beforeResetRad,
            afterResetRad,
            heldDrift,
            afterHoldRad,
            removeErr: springRemoveErr,
            desc: springDesc,
            errEmpty: springErrEmpty,
          },
          additive: {
            fullQErr: addFullQErr,
            fullPErr: addFullPErr,
            legDrift: addLegDrift,
            notOverride: addNotOverride,
            desc: addDesc,
            halfQErr: addHalfQErr,
            halfPErr: addHalfPErr,
            zeroQErr: addZeroQErr,
            zeroPErr: addZeroPErr,
            removeQErr: addRemoveQErr,
            removePErr: addRemovePErr,
            errMode: addErrMode,
            ovPlusAddErr,
            afterOvRemoveImmediateErr,
            afterOvRemove10FramesErr,
            afterBothRemovedQErr,
            afterBothRemovedPErr,
            dualAddBothErr,
            dualAddAfterFirstErr,
            dualAddAfterBothQErr,
            dualAddAfterBothPErr,
          },
          morph: {
            names,
            liveBefore,
            setOk,
            liveAfterSet,
            midWeight,
            midMeshSync,
            endWeight,
            endFace,
            endBrow,
            descMorphs,
            unknownRet,
            unknownWarns,
            blinkHeldBefore,
            blinkHeldAfter,
            blinkResumed,
            smileAfterNull,
            faceSmileNull,
            descAfterNull,
            blinkAfterDispose,
            liveAfterDispose,
            m2LiveOn,
            m2LiveOff,
          },
        };
      });

      check('Animator exposes P2-2 APIs (addChain, addSpring, setMorph, getMorph, morphNames)', r.ok === true, JSON.stringify(r));
      if (!r.ok) return;

      // 1. FABRIK checks
      check('FABRIK addChain resolves dotted bone names and converges end effector within 0.02 m',
        r.chain.distErr < 0.02 && r.chain.distErrNegPole < 0.02, JSON.stringify(r.chain));
      check('FABRIK addChain pole biases middle joints toward pole direction',
        r.chain.midZWithPosPole > r.chain.midZWithNegPole + 0.02, JSON.stringify(r.chain));
      check('FABRIK addChain weight=0 and remove() restore exact base pose and clip-less Animator leaves LIVE',
        r.chain.zeroErr < 1e-6 && r.chain.removeErr < 1e-6 && r.chain.liveAfterRemove === false
        && r.chain.desc?.[0]?.kind === 'chain', JSON.stringify(r.chain));
      check('FABRIK addChain rejects invalid params with [engine-misuse] and unknown keys with [module-params]',
        r.chain.errShort.includes('[engine-misuse]') && r.chain.errIter.includes('[engine-misuse]')
        && r.chain.errUnknown.includes('[module-params]'), JSON.stringify(r.chain));

      // 2. Spring Bone checks
      check('Spring addSpring lags behind root motion within maxAngle and produces no NaN',
        !r.spring.hasNaN && r.spring.peakAngleRad > 0.02 && r.spring.peakAngleRad <= r.spring.maxAngleRad + 0.02,
        JSON.stringify(r.spring));
      check('Spring addSpring damps back toward rest pose when root stops moving',
        r.spring.settledAngleRad < r.spring.peakAngleRad * 0.25 && r.spring.settledAngleRad < 0.08,
        JSON.stringify(r.spring));
      check('Spring addSpring reset(), hold() pause/resume, and remove() restore pose cleanly',
        r.spring.beforeResetRad > 0.02 && r.spring.afterResetRad < 0.02
        && r.spring.heldDrift < 1e-6 && r.spring.afterHoldRad < 0.02
        && r.spring.removeErr < 1e-6 && r.spring.desc?.[0]?.kind === 'spring'
        && r.spring.errEmpty.includes('[engine-misuse]'), JSON.stringify(r.spring));

      // 3. Additive layer checks
      check('Additive maskLayer composes deltaQ and deltaP onto base pose while keeping unmasked legs untouched',
        r.additive.fullQErr < 1e-4 && r.additive.fullPErr < 1e-4
        && r.additive.legDrift < 1e-6 && r.additive.notOverride > 0.1
        && r.additive.desc?.blendMode === 'additive', JSON.stringify(r.additive));
      check('Additive maskLayer scales smoothly at weight=0.5 and restores exact base pose on weight=0 and remove()',
        r.additive.halfQErr < 1e-4 && r.additive.halfPErr < 1e-4
        && r.additive.zeroQErr < 1e-6 && r.additive.zeroPErr < 1e-6
        && r.additive.removeQErr < 1e-6 && r.additive.removePErr < 1e-6
        && r.additive.errMode.includes('[engine-misuse]'), JSON.stringify(r.additive));
      check('Multi-layer stack remove: removing lower override or additive layer re-bases upper layer without stale pose residue',
        r.additive.ovPlusAddErr < 1e-4
        && r.additive.afterOvRemoveImmediateErr < 1e-4
        && r.additive.afterOvRemove10FramesErr < 1e-4
        && r.additive.afterBothRemovedQErr < 1e-6
        && r.additive.afterBothRemovedPErr < 1e-6
        && r.additive.dualAddBothErr < 1e-4
        && r.additive.dualAddAfterFirstErr < 1e-4
        && r.additive.dualAddAfterBothQErr < 1e-6
        && r.additive.dualAddAfterBothPErr < 1e-6, JSON.stringify(r.additive));

      // 4. Morph Targets checks
      check('Morph Targets morphNames() returns sorted unique names and setMorph() fades smoothly across all matching meshes',
        JSON.stringify(r.morph.names) === JSON.stringify(['blink', 'smile'])
        && r.morph.liveBefore === false && r.morph.setOk === true && r.morph.liveAfterSet === true
        && r.morph.midWeight > 0.35 && r.morph.midWeight < 0.45 && r.morph.midMeshSync < 1e-6
        && Math.abs(r.morph.endWeight - 0.8) < 1e-6 && Math.abs(r.morph.endFace - 0.8) < 1e-6 && Math.abs(r.morph.endBrow - 0.8) < 1e-6
        && Math.abs(r.morph.descMorphs?.smile - 0.8) < 1e-3, JSON.stringify(r.morph));
      check('Morph Targets hold() pauses fade, unknown name warns and returns false, null/dispose() restore baselines and leave LIVE',
        r.morph.unknownRet === false && r.morph.unknownWarns.some(w => w.includes('smyle') && w.includes('smile'))
        && Math.abs(r.morph.blinkHeldBefore - r.morph.blinkHeldAfter) < 1e-6 && Math.abs(r.morph.blinkResumed - 1.0) < 1e-6
        && Math.abs(r.morph.smileAfterNull) < 1e-6 && Math.abs(r.morph.faceSmileNull) < 1e-6
        && r.morph.descAfterNull?.smile === undefined
        && Math.abs(r.morph.blinkAfterDispose - 0.1) < 1e-6 && r.morph.liveAfterDispose === false
        && r.morph.m2LiveOn === true && r.morph.m2LiveOff === false, JSON.stringify(r.morph));

      check('zero console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
    },
  },
];
