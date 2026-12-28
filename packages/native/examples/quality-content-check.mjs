#!/usr/bin/env node
// Quality 跟着内容和相机走（WARP 上跑；ReSTIR 超尺寸那一项要 DLSS-RR 的真 GPU，没有就跳过并说明）：
// 内容在 prepare 之后才到齐 -> contentChanged 重新决定 GI；换相机 / 换场景后管线照常画（不退回朴素 render）；
// 阴影 mapSize：Quality 不写游戏自己的灯（太阳按档的尺寸由游戏用 engine.gfx.shadows.mapSizeForLevel() 自取，m1 起与浏览器一致）；自动曝光读环境时钟（time.now('ambient')）；dispose 还原写到 renderer 和游戏灯上的状态。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ title: 'quality-content', name: 'quality-content', width: 128, height: 128, headless: true, lights: false, warp: true, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
await engine.start();
const q = engine.quality;
try {
  // 空场景先 prepare：GI 没有内容可照
  const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(2, 4, 1); sun.castShadow = true;
  const lamp = new THREE.PointLight(0xffaa66, 5, 10); lamp.castShadow = true; lamp.shadow.mapSize.set(256, 256);
  engine.scene.add(sun, lamp);
  engine.camera.position.set(0, 1.5, 4); engine.camera.lookAt(0, 1, 0);
  await q.prepare(engine.scene, engine.camera);
  check(q.describe().levers.gi === 'none', 'prepared on an empty scene: no GI yet');
  check(typeof q.contentChanged === 'function' && typeof q.setCamera === 'function', 'Quality has contentChanged() and setCamera()');

  // 游戏自己的灯 Quality 一盏都不改尺寸（m1：只有引擎自己的太阳跟档，render/lights.js）；档位尺寸由 gfx.shadows 给出，和 Quality 读的是同一张表
  check(lamp.shadow.mapSize.x === 256, `point light keeps its own shadow map size (${lamp.shadow.mapSize.x})`);
  check(sun.shadow.mapSize.x === 512, `the game's sun keeps its own shadow map size (${sun.shadow.mapSize.x})`);
  check(engine.gfx.shadows.mapSizeForLevel() === q.levers.shadow, `the tier's sun size is one table for the game and Quality (${engine.gfx.shadows.mapSizeForLevel()} / ${q.levers.shadow})`);

  // 内容到齐
  const room = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 4), new THREE.MeshStandardMaterial({ side: THREE.BackSide }));
  room.position.y = 1.5; room.receiveShadow = true; engine.scene.add(room);
  const first = q.contentChanged(); q.flushContent();
  const changed = await first;
  // WARP 没有光追：光栅路径没有引擎 GI（three 自己的环境光 + 太阳阴影 + GTAO），内容到齐也不建
  check(!changed.includes('gi') && q.describe().levers.gi === 'none', `raster with DDGI off builds no engine GI (${changed.join(',')}, gi=${q.describe().levers.gi})`);
  const stand = { isGIPool: true }; engine.scene.children.push(stand);   // a stand-in for the game's GI volumes: the report says so in both places
  check(q.describe().levers.gi === 'volumes' && q._path().gi.startsWith('engine GI volumes'), `levers.gi and path.gi agree on engine GI volumes (${q.describe().levers.gi} / ${q._path().gi})`);
  engine.scene.children.pop();
  check(q.describe().content.changes === 1, 'describe().content records the change');
  const againP = q.contentChanged(); q.flushContent();
  const again = await againP;
  check(again.length === 0, `same content again changes nothing (${again.join(',')})`);

  const ao = engine.gfx.post.byRole('ao', 'ao')[0];
  check(!!ao, 'the public AO effect is available');
  const original = ao.enabled;
  for (const on of [false, true, false, original]) {
    ao.enabled = on;
    q.render(engine.scene, engine.camera);
    const path = q._path();
    const gates = engine.renderer.frame._gates;
    check(q.describe().levers.ao === on && path.gtao === on && path.gi.includes('GTAO') === on &&
      [q._aoPrePass, q._gtao].every(n => gates.get(n)?.on === on), 'AO status matches both frame gates ' + on);
  }
  const shadow = engine.renderer.shadowMap;
  const oldShadow = shadow.enabled;
  shadow.enabled = true;
  check(q._path().sunShadow === 'shadow maps', 'a visible casting sun enables sun shadows');
  sun.visible = false;
  check(q._path().sunShadow === 'off', 'a hidden sun contributes no shadow');
  sun.visible = true;
  shadow.enabled = false;
  check(q._path().sunShadow === 'off', 'global shadow switch disables sun shadows');
  shadow.enabled = oldShadow;

  // 合并：一帧内换 N 个模型只重判一次；跨帧各换一个，每帧一次
  const n0 = q.describe().content.changes;
  const burst = [q.contentChanged(), q.contentChanged(), q.contentChanged(), q.contentChanged()];
  check(q.describe().content.changes === n0, 'contentChanged only marks: nothing re-decided before the frame');
  const results = await Promise.all([q.flushContent(), ...burst]);
  check(q.describe().content.changes === n0 + 1 && results.every(x => x === results[0]), `4 changes in one frame are 1 re-decision (${q.describe().content.changes - n0})`);
  await q.flushContent();
  check(q.describe().content.changes === n0 + 1, 'a flush with nothing marked re-decides nothing');
  for (let f = 0; f < 3; f++) { const c = q.contentChanged(); q.flushContent(); await c; }
  check(q.describe().content.changes === n0 + 4, `one change per frame is 1 re-decision per frame (${q.describe().content.changes - n0 - 1} over 3 frames)`);

  const setupGI = q._setupGI, fault = new Error('content rebuild refused');
  const update = q.contentChanged();
  q._setupGI = () => { throw fault; };
  let frameError;
  try { q.render(engine.scene, engine.camera); }
  catch (err) { frameError = err; }
  finally { q._setupGI = setupGI; }
  check(frameError === fault && await update.catch(err => err) === fault, 'a failed decision stops this draw and reports the cause to the batch');
  await q.settle();
  check(q.describe().content.changes === n0 + 5, 'the failed batch retries once after the cause is gone');

  // C3：换相机，管线照画，用新相机的位姿
  let piped = 0;
  const render = q._pipeline.render.bind(q._pipeline);
  q._pipeline.render = () => { piped++; render(); };
  const cam2 = new THREE.PerspectiveCamera(70, 1, 0.1, 50); cam2.position.set(1, 2, 3); cam2.lookAt(0, 1, 0);
  engine.camera = cam2;
  q.render(engine.scene, cam2);
  check(piped === 1, 'a swapped camera is drawn through the pipeline');
  check(q.camera !== cam2 && q.camera.matrixWorld.equals(cam2.matrixWorld) && q.camera.fov === 70, 'pipeline camera follows the new camera');
  const ortho = Object.assign(new THREE.OrthographicCamera(-1, 1, 1, -1), {});
  let err = null; try { engine.camera = ortho; } catch (e) { err = e; }
  check(err?.code === 'native-quality-camera-type', `a camera of another projection fails at the assignment with a code (${err?.code})`);

  // C3：换场景
  const scene2 = new THREE.Scene(); scene2.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()), new THREE.DirectionalLight(0xffffff, 1));
  engine.scene = scene2;
  await q.flushContent();
  q.render(scene2, cam2);
  check(q.scene === scene2 && piped === 2 && q.scenePass.scene === scene2, 'a swapped scene is drawn through the pipeline');
  check(q._sceneLights.size === 1 && !q._sceneLights.has(sun) && q._path().sunShadow === 'off', 'switching scenes releases the old lights');
  let err2 = null; try { q.render(engine.scene === scene2 ? new THREE.Scene() : engine.scene, cam2); } catch (e) { err2 = e; }
  check(err2?.code === 'native-quality-scene', `an unannounced scene throws (${err2?.code})`);

  // 自动曝光读环境时钟（time.now('ambient')）
  check(q.exposureOpt.fixed === null && q.clock.time === engine.time.now('ambient'), "auto exposure reads the ambient clock (time.now('ambient'))");
  const noClock = (() => { try { new (q.constructor)(engine.renderer, { settings: () => ({}) }); } catch (e) { return e; } })();
  check(noClock?.code === 'native-quality-clock', `no clock and no fixed exposure is an error (${noClock?.code})`);

  // dispose 还原
  q.dispose();
  const r = engine.renderer;
  check(r.raytracing === null && r.engineGI === null && r.lighting !== q.lighting && sun.shadow.shadowNode == null && lamp.shadow.mapSize.x === 256 && sun.shadow.mapSize.x === 512, `dispose puts back what Quality wrote (sun map ${sun.shadow.mapSize.x})`);
} finally { await engine.dispose(); }   // disposes Quality a second time: dispose is safe to repeat
process.exit(failed ? 1 : 0);
