#!/usr/bin/env node
// 绘制记录（src/scene/records.js）的寿命跟 three 的 RenderObject：游戏 dispose 了材质 / 几何之后，记录不再重放已释放的句柄，
// 画面照常对（与关掉捷径画出的图逐像素相同），记录数不增长；物体级条件（onBeforeRender / occlusionTest）中途改了，捷径退回 three 原路径。
// 在 WARP 上跑（不要光追）。
import '../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 96, height: 96, warp: true }).init();
let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x203040);
// 没有灯：three 原生的灯节点是 FRAME / RENDER 级的 timed node，进非共享组的物体不走捷径（classify 的 timedInObject）；灯由 Quality 的灯路管，这里只测寿命
// 捷径要同一（NodeBuilderState, 材质）里有第二个物体才用得上（第一个是代表，走 three 原路径）：a、c 共用材质 A，b、d 共用材质 B
const std = color => new THREE.MeshStandardMaterial({ color, roughness: 0.6 });
const matA = std(0xff3030);
const mk = (x, material) => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material); m.position.set(x, 0, 0); scene.add(m); return m; };
const matB = std(0x30ff30);
const a = mk(-2.2, matA), b = mk(-0.7, matB), c = mk(0.7, matA), d = mk(2.2, matB);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50); camera.position.set(0, 1.5, 6); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();

const draw = () => { renderer.beginFrame(); renderer.render(scene, camera); };
const picture = () => { draw(); return Uint8Array.from(renderer.readPixels()); };
// 用三帧画图并取最后一帧（动画 / 管线重建的头几帧不算）；truth = 同一状态下关掉捷径画出的图
const settled = () => { picture(); picture(); return picture(); };
const truth = () => { renderer.records.enabled = false; const p = settled(); renderer.records.enabled = true; return p; };
const same = (x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; return true; };
const count = () => [a, b, c, d].reduce((n, m) => n + (renderer.records._byObject.get(m)?.length ?? 0), 0);
// 画一个稳定帧后的捷径数（truth() 最后画的是关了捷径的帧，不能紧接着读）
const fastNow = () => { settled(); return renderer.records.summary().fast; };

const f0 = fastNow();
// Debug single-stepping submits each DRAW immediately. Verify the fallback itself,
// and keep all record creation, replay and release checks mandatory for normal runs.
if (process.env.THREEDOG_NATIVE_DEBUG && process.env.THREEDOG_NATIVE_DEBUG !== '0') {
  const fallback = () => {
    const { fast, js, reasons } = renderer.records.summary();
    // Include renderer-owned draws such as the final output quad in the check.
    return fast === 0 && js >= scene.children.length && reasons.some(r => r.reason === 'stream step mode' && r.count === js) && count() === 0;
  };
  check(fallback(), 'debug: every stepped draw bypasses replay and capture');
  const before = picture();
  const old = b.material;
  b.material = d.material = std(0x00ffff);
  old.dispose();
  b.position.y += 0.5;
  c.geometry.dispose();
  const after = settled();
  check(fallback() && !same(before, after) && same(after, truth()), 'debug: replacement and disposal preserve the ordinary draw path');
  await renderer.dispose();
  process.exit(failed ? 1 : 0);
}
check(f0 === 2, `steady state: the two non-representative boxes take the fast road (fast ${f0})`);
// The index can change identity without changing its version or length.
const previous = c.geometry.index, visible = picture(), empty = previous.clone();
empty.array.fill(0);
c.geometry.setIndex(empty);
const changed = picture();
check(!same(changed, visible) && same(changed, truth()), 'a replacement index invalidates the very next replay');
c.geometry.setIndex(previous);
check(same(settled(), visible), 'restoring the index restores the image');
const base = count();
check(base === 4, `records exist (${base})`);

// 1. 材质 dispose 并换新：几帧都对，记录数不变，旧记录摘掉
const oldRec = renderer.records._byObject.get(b)[0];
for (let i = 0; i < 4; i++) {
  const old = b.material;
  b.material = d.material = std(i % 2 ? 0xffff00 : 0x00ffff);
  old.dispose();
  const got = settled();
  check(same(got, truth()), `material disposed and replaced (round ${i}): picture equals the three-road picture`);
}
check(count() === base, `record count did not grow after 4 material replacements (${count()} vs ${base})`);
check(oldRec.dead === true && !renderer.records._byObject.get(b).includes(oldRec), 'the record of the disposed RenderObject is dropped');

// 2. 同一个材质 dispose（three 重编译），物体继续画
for (let i = 0; i < 3; i++) {
  a.material.dispose();
  check(same(settled(), truth()), `material.dispose() on a live material (round ${i}): picture equals the three-road picture`);
}
// 3. 几何 dispose
for (let i = 0; i < 3; i++) {
  c.geometry.dispose();
  check(same(settled(), truth()), `geometry.dispose() (round ${i}): picture equals the three-road picture`);
}
check(count() === base, `record count did not grow after material / geometry dispose (${count()} vs ${base})`);
check(fastNow() === f0, `fast road is back after the disposals (fast ${f0} expected)`);

// 4. 物体级条件中途改了：onBeforeRender 装上后这个物体退回 three 原路径，且钩子每帧被调到
let calls = 0;
a.onBeforeRender = () => { calls++; };
settled();
check(calls >= 3, `onBeforeRender added after capture is called every frame (${calls} calls in 3 frames)`);
const f1 = fastNow();
check(f1 === f0 - 1, `the object with the new onBeforeRender left the fast road (fast ${f0} -> ${f1})`);
a.onBeforeRender = THREE.Object3D.prototype.onBeforeRender;
settled();
const f2 = fastNow();
check(f2 === f0, `after removing it the object is back on the fast road (fast ${f2})`);

// A lit material consumes a real normal matrix. In an unlit variant r188 can elide it.
const light = new THREE.DirectionalLight(0xffffff, 3);
light.position.set(2, 1, 3);
scene.add(light);
c.rotation.y = 0.72; c.scale.set(0.65, 1.4, 1.12);
d.rotation.z = -0.39; d.scale.set(1.2, 0.7, 0.88);
const litFast = fastNow();
check(litFast === 2 && same(settled(), truth()), `lit non-uniform transforms keep their normals (fast ${litFast})`);
scene.remove(light);
check(fastNow() === 2 && same(settled(), truth()), 'removing a light drops the unused normal matrix safely');

// 5. A draw that renders inside itself: the output quad of a RenderPipeline samples pass(scene), whose updateBefore renders the scene in the middle of
// the quad's own draw. The quad's record is found again every frame (it is not made again each frame), and its RenderObject carries one dispose hook however
// many frames ran: a hook per capture nested one closure per frame, and after a long session three's dispose of the quad overflowed the stack, the
// dispose of a closed window stopped half way and the game's process stayed alive
const { RenderPipeline } = await import('three/webgpu');
const { pass } = await import('three/tsl');
const pipeline = new RenderPipeline(renderer);
pipeline.outputNode = pass(scene, camera);
const quad = pipeline._quadMesh;
const frame = () => { renderer.beginFrame(); pipeline.render(); };
for (let i = 0; i < 5; i++) frame();
const quadRec = renderer.records._byObject.get(quad)?.[0];
for (let i = 0; i < 60; i++) frame();
check(!!quadRec && renderer.records._byObject.get(quad)?.[0] === quadRec, 'nested render inside the output quad\'s draw: the quad keeps its record across 60 frames (it is not made again every frame)');
const quadRo = renderer.records._byObject.get(quad)?.[0]?.ro;
check(!!quadRo, 'the output quad has a record');
const drop = renderer.records._drop;
let drops = 0;
renderer.records._drop = function (rec) { if (rec.ro === quadRo) drops++; return drop.call(this, rec); };
pipeline.dispose();
renderer.records._drop = drop;
check(drops === 1, `disposing the pipeline after 65 frames drops the quad's record once (${drops} drops: one per frame means the dispose hook nests per capture)`);
check(!(renderer.records._byObject.get(quad)?.length), 'the quad has no record left');

await renderer.dispose();
process.exit(failed ? 1 : 0);
