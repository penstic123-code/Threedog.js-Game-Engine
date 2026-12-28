// P2-3 Ribbon / Trail primitive regression suite (engine.gfx.particles.addTrail).
// Covers billboard ribbon trails, two-point blade slash ribbons (offsetA/offsetB),
// runtime set()/clear()/active/material/enabled/still-freeze/low-quality budget,
// scene-removal auto-cleanup, session scope & unuse('particles') zero-leak teardown,
// parameter validation, and WebGPU + WebGL2 dual-backend rendering with zero errors.
const THREADS = '/tests/threads/';

export const specs = [
  {
    name: 'P2-3: Ribbon / Trail primitive (engine.gfx.particles.addTrail) works on WebGPU and WebGL2 with full lifecycle',
    url: THREADS,
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      const r = await ev(async () => {
        const { createEngine, THREE, all } = threedogThreads;
        const { particles } = all;

        const webglHost = {
          ...engine.host,
          renderer: (canvas, opts) => engine.host.renderer(canvas, { ...opts, forceWebGL: true }),
        };

        const countBrightPixels = ({ width, height, data }, threshold = 20) => {
          let lit = 0;
          for (let i = 0; i < width * height * 4; i += 4) {
            if (data[i] > threshold || data[i + 1] > threshold || data[i + 2] > threshold) lit++;
          }
          return lit;
        };

        const checkFiniteAttrs = (geo, count) => {
          const verts = count * 2;
          for (const name of ['position', 'uv', 'aColor', 'aAlpha']) {
            const attr = geo.getAttribute(name);
            if (!attr) return { ok: false, reason: `missing attribute ${name}` };
            const len = verts * attr.itemSize;
            for (let i = 0; i < len; i++) {
              if (!Number.isFinite(attr.array[i])) return { ok: false, reason: `non-finite ${name}[${i}]` };
            }
          }
          return { ok: true };
        };

        const runBackend = async mode => {
          const canvas = document.createElement('canvas');
          canvas.style.width = '320px';
          canvas.style.height = '240px';
          document.body.appendChild(canvas);
          let E = null;
          try {
            E = createEngine({
              canvas,
              headless: true,
              urlState: false,
              saveKey: `p2-trail-${mode}`,
              ui: { loading: false },
              renderProfile: 'unlit-flat',
              ...(mode === 'webgl2' ? { host: webglHost } : {}),
            });
            E.use(particles());
            E.camera = new THREE.PerspectiveCamera(50, 320 / 240, 0.1, 50);
            E.camera.position.set(0, 0, 6);
            E.camera.lookAt(0, 0, 0);

            await E.start();
            E.dev.halt();

            if (typeof E.gfx.particles.addTrail !== 'function') {
              return { ok: false, mode, stage: 'api-missing', hasAddTrail: false };
            }

            const backend = E.describe('renderer').renderer.backend;

            // 1. Billboard ribbon trail
            const bullet = new THREE.Object3D();
            bullet.position.set(-2, 0, 0);
            E.scene.add(bullet);

            const trail = E.gfx.particles.addTrail(bullet, {
              width: [0.45, 0.08],
              lifetime: 0.35,
              minDistance: 0.05,
              color: [0xffcc44, 0x3388ff],
              opacity: [1, 0],
              blending: 'additive',
              fog: false,
            });

            E.dev.step(1 / 60, { describe: false });
            for (let i = 1; i <= 15; i++) {
              bullet.position.set(-2 + (i / 15) * 4, Math.sin(i * 0.35) * 0.4, 0);
              E.dev.step(1 / 60, { describe: false });
            }

            const bbActive = {
              count: trail.count,
              visible: trail.mesh.visible,
              drawCount: trail.mesh.geometry.drawRange.count,
              expectedDraw: (trail.count - 1) * 6,
              finite: checkFiniteAttrs(trail.mesh.geometry, trail.count),
              countsTrails: E.dev.counts().particles.trails,
              describeTrails: E.describe('particles').particles.trails,
              brightPixels: countBrightPixels(await E.dev.pixels(), 18),
            };

            // Hold stationary > lifetime -> decays to count 0 and hides
            for (let i = 0; i < 30; i++) E.dev.step(1 / 60, { describe: false });
            const bbDecayed = {
              count: trail.count,
              visible: trail.mesh.visible,
              drawCount: trail.mesh.geometry.drawRange.count,
            };

            trail.remove();
            E.scene.remove(bullet);

            // 2. Two-point blade slash ribbon (offsetA + offsetB)
            const sword = new THREE.Object3D();
            sword.position.set(0, -0.5, 0);
            sword.rotation.z = -Math.PI / 3;
            E.scene.add(sword);

            const blade = E.gfx.particles.addTrail(sword, {
              offsetA: [0, 0.3, 0],
              offsetB: [0, 1.8, 0],
              lifetime: 0.5,
              minDistance: 0.05,
              color: [0xffffff, 0x44ccff],
              opacity: [0.95, 0],
              blending: 'additive',
              fog: false,
            });

            E.dev.step(1 / 60, { describe: false });
            const steps = 12;
            for (let i = 1; i <= steps; i++) {
              sword.rotation.z = -Math.PI / 3 + (i / steps) * (2 * Math.PI / 3);
              E.dev.step(1 / 60, { describe: false });
            }

            sword.updateWorldMatrix(true, false);
            const expectedA = new THREE.Vector3(0, 0.3, 0).applyMatrix4(sword.matrixWorld);
            const expectedB = new THREE.Vector3(0, 1.8, 0).applyMatrix4(sword.matrixWorld);
            const posAttr = blade.mesh.geometry.getAttribute('position');
            const headA = new THREE.Vector3(posAttr.array[0], posAttr.array[1], posAttr.array[2]);
            const headB = new THREE.Vector3(posAttr.array[3], posAttr.array[4], posAttr.array[5]);

            let maxRadiusErrA = 0;
            let maxRadiusErrB = 0;
            for (let i = 0; i < blade.count; i++) {
              const ax = posAttr.array[i * 6] - sword.position.x;
              const ay = posAttr.array[i * 6 + 1] - sword.position.y;
              const az = posAttr.array[i * 6 + 2] - sword.position.z;
              const bx = posAttr.array[i * 6 + 3] - sword.position.x;
              const by = posAttr.array[i * 6 + 4] - sword.position.y;
              const bz = posAttr.array[i * 6 + 5] - sword.position.z;
              maxRadiusErrA = Math.max(maxRadiusErrA, Math.abs(Math.hypot(ax, ay, az) - 0.3));
              maxRadiusErrB = Math.max(maxRadiusErrB, Math.abs(Math.hypot(bx, by, bz) - 1.8));
            }

            const bladeRes = {
              count: blade.count,
              visible: blade.mesh.visible,
              headErrA: headA.distanceTo(expectedA),
              headErrB: headB.distanceTo(expectedB),
              maxRadiusErrA,
              maxRadiusErrB,
              brightPixels: countBrightPixels(await E.dev.pixels(), 18),
            };

            blade.remove();
            E.scene.remove(sword);

            return { ok: true, mode, backend, bbActive, bbDecayed, bladeRes };
          } catch (err) {
            return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
          } finally {
            E?.dispose();
            canvas.remove();
          }
        };

        const runLifecycle = async () => {
          const canvas = document.createElement('canvas');
          canvas.style.width = '256px';
          canvas.style.height = '192px';
          document.body.appendChild(canvas);
          let E = null;
          try {
            E = createEngine({
              canvas,
              headless: true,
              urlState: false,
              saveKey: 'p2-trail-lifecycle',
              ui: { loading: false },
              renderProfile: 'unlit-flat',
            });
            E.use(particles());

            // Boot trail (created before start)
            const bootObj = new THREE.Object3D();
            E.scene.add(bootObj);
            const bootTrail = E.gfx.particles.addTrail(bootObj, { lifetime: 1.0, minDistance: 0.05 });

            await E.start();
            E.dev.halt();

            if (typeof E.gfx.particles.addTrail !== 'function') {
              return { ok: false, stage: 'api-missing' };
            }

            // Advance boot trail so it has points
            E.dev.step(1 / 60, { render: false, describe: false });
            for (let i = 1; i <= 5; i++) {
              bootObj.position.x = i * 0.2;
              E.dev.step(1 / 60, { render: false, describe: false });
            }
            const bootCountBefore = bootTrail.count;

            // Play-time trail for controls, freeze, enabled, material, scene removal
            const obj = new THREE.Object3D();
            E.scene.add(obj);
            const t = E.gfx.particles.addTrail(obj, { width: 0.2, lifetime: 0.6, minDistance: 0.05 });
            E.dev.step(1 / 60, { render: false, describe: false });
            for (let i = 1; i <= 6; i++) {
              obj.position.set(i * 0.2, 0, 0);
              E.dev.step(1 / 60, { render: false, describe: false });
            }
            const beforePause = t.count;

            // active = false pauses sampling and breaks continuity on resume
            t.active = false;
            obj.position.set(20, 0, 0);
            E.dev.step(1 / 60, { render: false, describe: false });
            const duringPause = t.count;
            t.clear();
            const afterClear = { count: t.count, visible: t.mesh.visible, drawCount: t.mesh.geometry.drawRange.count };

            t.active = true;
            obj.position.set(20, 0, 0);
            E.dev.step(1 / 60, { render: false, describe: false });
            obj.position.set(20.2, 0, 0);
            E.dev.step(1 / 60, { render: false, describe: false });
            const posArr = t.mesh.geometry.getAttribute('position').array;
            const resumedDistFromOld = Math.hypot(posArr[0] - 1.2, posArr[1], posArr[2]);

            // set() updates width & lifetime
            const setRet = t.set({ width: [0.8, 0.2], lifetime: 0.12, minDistance: 0.05, color: [0x00ff00, 0x0000ff], opacity: [0.7, 0] });
            const setSame = setRet === t;
            obj.position.set(20.4, 0, 0);
            E.dev.step(1 / 60, { render: false, describe: false });
            const countBeforeShortExpire = t.count;

            // particles.enabled = false hides mesh while keeping points
            const offMod = E.mod('particles.enabled', { owner: 'test-off', set: false });
            E.dev.step(1 / 60, { render: false, describe: false });
            const hiddenWhenOff = t.mesh.visible === false && t.count >= 2;
            offMod.remove();
            E.dev.step(1 / 60, { render: false, describe: false });
            const shownWhenOn = t.mesh.visible === true;

            // still freeze holds points without expiring
            const holdCount = t.count;
            const freezeH = E.time.freeze('test-still', { still: true });
            for (let i = 0; i < 20; i++) E.dev.step(1 / 60, { render: false, describe: false });
            const countWhileFrozen = t.count;
            freezeH.remove();

            // After unfreezing, shortened lifetime (0.12s) expires within 12 frames (0.2s)
            for (let i = 0; i < 12; i++) E.dev.step(1 / 60, { render: false, describe: false });
            const countAfterShortExpire = t.count;

            // Custom material swap and non-disposal check
            const customMat = new THREE.MeshBasicNodeMaterial({ color: 0xff00ff, transparent: true });
            let customDisposed = 0;
            const origDispose = customMat.dispose.bind(customMat);
            customMat.dispose = () => { customDisposed++; origDispose(); };
            t.material = customMat;
            const matAssigned = t.mesh.material === customMat && t.material === customMat;
            t.material = null;
            const matRestored = t.mesh.material !== customMat && t.material !== customMat;
            t.material = customMat;

            // Auto-cleanup when object leaves scene
            E.scene.remove(obj);
            E.dev.step(1 / 60, { render: false, describe: false });
            const autoCleaned = !E.gfx.particles.trails.has(t._trail ?? t) && t.mesh.parent === null && customDisposed === 0;
            origDispose();

            // Low quality budget halves default maxPoints (32 -> 16), explicit maxPoints stays
            const lowMod = E.mod('gfx.particles', { owner: 'test-low', set: 'low' });
            const qObj = new THREE.Object3D();
            E.scene.add(qObj);
            const tDef = E.gfx.particles.addTrail(qObj, { lifetime: 10, minDistance: 0.05 });
            const tExp = E.gfx.particles.addTrail(qObj, { maxPoints: 24, lifetime: 10, minDistance: 0.05 });
            for (let i = 0; i < 40; i++) {
              qObj.position.x = i * 0.1;
              E.dev.step(1 / 60, { render: false, describe: false });
            }
            const lowBudget = { defCount: tDef.count, expCount: tExp.count };
            lowMod.remove();

            // Session newGame() removes play-time trails, keeps boot trail with cleared points
            const trackedBeforeNewGame = E.session.describe().tracked;
            await E.session.newGame();
            const afterNewGame = {
              trackedBeforeNewGame,
              trackedAfter: E.session.describe().tracked,
              trailsSize: E.gfx.particles.trails.size,
              bootCountAfter: bootTrail.count,
              playDetached: tDef.mesh.parent === null && tExp.mesh.parent === null,
            };

            // Validation errors
            const catchMsg = fn => { try { fn(); return ''; } catch (e) { return String(e?.message ?? e); } };
            const dummy = new THREE.Object3D();
            const errBadObj = catchMsg(() => E.gfx.particles.addTrail({ x: 0, y: 0, z: 0 }));
            const errNullObj = catchMsg(() => E.gfx.particles.addTrail(null));
            const errHalfBlade = catchMsg(() => E.gfx.particles.addTrail(dummy, { offsetA: [0, 0, 0] }));
            const errBadOffset = catchMsg(() => E.gfx.particles.addTrail(dummy, { offset: [1, 2] }));
            const errNegWidth = catchMsg(() => E.gfx.particles.addTrail(dummy, { width: -0.5 }));
            const errLowMax = catchMsg(() => E.gfx.particles.addTrail(dummy, { maxPoints: 1 }));
            const errUnknownOpt = catchMsg(() => E.gfx.particles.addTrail(dummy, { unknownOption: 1 }));
            const errBadSet = catchMsg(() => bootTrail.set({ bogusKey: 1 }));

            // unuse('particles') tears down remaining boot trail cleanly with 0 leaked meshes
            const bootMesh = bootTrail.mesh;
            const inSceneBeforeUnuse = bootMesh.parent === E.scene;
            E.unuse('particles');
            const afterUnuse = {
              inSceneBeforeUnuse,
              detached: bootMesh.parent === null,
              hasParticles: E.has('particles'),
            };

            return {
              ok: true,
              bootCountBefore,
              beforePause,
              duringPause,
              afterClear,
              resumedDistFromOld,
              setSame,
              countBeforeShortExpire,
              hiddenWhenOff,
              shownWhenOn,
              holdCount,
              countWhileFrozen,
              countAfterShortExpire,
              matAssigned,
              matRestored,
              autoCleaned,
              lowBudget,
              afterNewGame,
              errors: { errBadObj, errNullObj, errHalfBlade, errBadOffset, errNegWidth, errLowMax, errUnknownOpt, errBadSet },
              afterUnuse,
            };
          } catch (err) {
            return { ok: false, error: String(err?.stack ?? err?.message ?? err) };
          } finally {
            E?.dispose();
            canvas.remove();
          }
        };

        const webgpu = await runBackend('webgpu');
        const webgl2 = await runBackend('webgl2');
        const lifecycle = await runLifecycle();
        return { webgpu, webgl2, lifecycle };
      });

      for (const key of ['webgpu', 'webgl2']) {
        const res = r[key];
        check(`${key}: addTrail billboard and blade scenes run cleanly`, res.ok === true, JSON.stringify(res));
        if (!res.ok) continue;

        check(`${key}: active backend matches expected route`,
          key === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          JSON.stringify(res.backend));

        check(`${key}: billboard trail samples points, renders visible pixels, has finite vertices, and reports in counts/describe`,
          res.bbActive.count >= 10
          && res.bbActive.visible === true
          && res.bbActive.drawCount === res.bbActive.expectedDraw
          && res.bbActive.drawCount > 0
          && res.bbActive.finite.ok === true
          && res.bbActive.countsTrails === 1
          && res.bbActive.describeTrails === 1
          && res.bbActive.brightPixels > 30,
          JSON.stringify(res.bbActive));

        check(`${key}: stationary billboard trail expires past lifetime to count 0 and hides`,
          res.bbDecayed.count === 0 && res.bbDecayed.visible === false && res.bbDecayed.drawCount === 0,
          JSON.stringify(res.bbDecayed));

        check(`${key}: blade ribbon (offsetA/offsetB) vertices match world-space root/tip arc and render visible pixels`,
          res.bladeRes.count >= 8
          && res.bladeRes.visible === true
          && res.bladeRes.headErrA < 1e-4
          && res.bladeRes.headErrB < 1e-4
          && res.bladeRes.maxRadiusErrA < 1e-3
          && res.bladeRes.maxRadiusErrB < 1e-3
          && res.bladeRes.brightPixels > 30,
          JSON.stringify(res.bladeRes));
      }

      const lc = r.lifecycle;
      check('lifecycle suite completes without error', lc.ok === true, JSON.stringify(lc));
      if (lc.ok) {
        check('active=false pauses sampling, clear() empties trail, resume does not stretch from old position',
          lc.beforePause >= 5
          && lc.duringPause === lc.beforePause
          && lc.afterClear.count === 0 && lc.afterClear.visible === false && lc.afterClear.drawCount === 0
          && lc.resumedDistFromOld > 15,
          JSON.stringify({ beforePause: lc.beforePause, duringPause: lc.duringPause, afterClear: lc.afterClear, resumedDistFromOld: lc.resumedDistFromOld }));

        check('set() returns handle, updates lifetime/width/color/opacity, and shortened lifetime expires',
          lc.setSame === true && lc.countBeforeShortExpire >= 2 && lc.countAfterShortExpire === 0,
          JSON.stringify({ setSame: lc.setSame, countBeforeShortExpire: lc.countBeforeShortExpire, countAfterShortExpire: lc.countAfterShortExpire }));

        check('particles.enabled hides/shows trail and time.freeze(still:true) holds points in air',
          lc.hiddenWhenOff === true && lc.shownWhenOn === true && lc.holdCount >= 2 && lc.countWhileFrozen === lc.holdCount,
          JSON.stringify({ hiddenWhenOff: lc.hiddenWhenOff, shownWhenOn: lc.shownWhenOn, holdCount: lc.holdCount, countWhileFrozen: lc.countWhileFrozen }));

        check('custom material swaps cleanly and is never disposed by engine; object scene removal auto-cleans trail',
          lc.matAssigned === true && lc.matRestored === true && lc.autoCleaned === true,
          JSON.stringify({ matAssigned: lc.matAssigned, matRestored: lc.matRestored, autoCleaned: lc.autoCleaned }));

        check('low quality halves default maxPoints (16) while explicit maxPoints (24) is preserved',
          lc.lowBudget.defCount === 16 && lc.lowBudget.expCount === 24,
          JSON.stringify(lc.lowBudget));

        check('session.newGame() removes play-time trails, keeps boot trail with cleared history, and resets scope',
          lc.bootCountBefore >= 4
          && lc.afterNewGame.trackedBeforeNewGame >= 2
          && lc.afterNewGame.trackedAfter === 0
          && lc.afterNewGame.trailsSize === 1
          && lc.afterNewGame.bootCountAfter === 0
          && lc.afterNewGame.playDetached === true,
          JSON.stringify(lc.afterNewGame));

        check('invalid object3d, half blade offsets, bad offset, negative width, low maxPoints, unknown keys throw [module-params]',
          Object.values(lc.errors).every(msg => /\[module-params\]/.test(msg)),
          JSON.stringify(lc.errors));

        check('unuse("particles") detaches all trail meshes cleanly',
          lc.afterUnuse.inSceneBeforeUnuse === true && lc.afterUnuse.detached === true && lc.afterUnuse.hasParticles === false,
          JSON.stringify(lc.afterUnuse));
      }

      check('zero console, page, or shader errors', errors.length === 0, errors.slice(0, 5).join(' | '));
    },
  },
];
