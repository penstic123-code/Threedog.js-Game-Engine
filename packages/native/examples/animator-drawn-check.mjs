#!/usr/bin/env node
// Animator 的「屏幕外不更新骨骼」在 native 上读渲染器自己的本帧画过标记（NativeRenderer.drawnAt，engine/render/backend.js drawStamps），
// 不再包 onBeforeRender（包了的话绘制记录会让这个物体退回 three 原路径）。屏幕内的模型每帧推进骨骼，屏幕外的（隐藏档，8 帧一次）几乎不动，
// 走进画面后下一帧就推进；网格上没有被装钩子，且仍走绘制记录捷径。在 WARP 上跑（不要光追）。
import '../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { Animator } = await import('../../engine/core/assets/Animator.js');

const renderer = await new NativeRenderer({ width: 96, height: 96, warp: true }).init();
let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x203040);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50); camera.position.set(0, 1, 6); camera.lookAt(0, 1, 0); camera.updateMatrixWorld();
const material = new THREE.MeshStandardMaterial({ color: 0xff3030 });   // 共用材质：非代表的网格才走捷径
const qx = a => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), a).toArray();
function model(x) {
  const root = new THREE.Group();
  const spine = new THREE.Bone(); spine.name = 'Spine'; root.add(spine);
  root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), material));
  root.position.set(x, 0, 0); scene.add(root); root.updateMatrixWorld(true);
  root.animations = [new THREE.AnimationClip('Idle', 100, [new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 50, 100], [...qx(0), ...qx(1), ...qx(0)])])];
  return { root, spine };
}
// 脚手架引擎：只有 Animator 用到的几样；一帧 = 先跑动画钩子再画（与引擎每帧的顺序一致）
const hooks = [];
const engine = { camera, cameras: { renderCameras: () => [camera] }, renderer, surface: () => 0, events: { emit() {} }, time: { still: false }, describe: { add() {} },
  _onAnimate: fn => { hooks.push(fn); return { remove() { hooks.splice(hooks.indexOf(fn), 1); } }; } };
const frame = () => { hooks.slice().forEach(h => h(1 / 60)); renderer.beginFrame(); renderer.render(scene, camera); };
const spawn = x => { const m = model(x); const anim = new Animator(engine, m.root, { fade: 0, states: { idle: { clip: 'Idle' } } }); anim.go('idle'); return { ...m, anim }; };

const A = spawn(0), B = spawn(0.7), C = spawn(60);   // A、B 在画面中央（共用材质，B 走捷径）；C 在相机视锥外
const ang = b => 2 * Math.atan2(b.quaternion.x, b.quaternion.w);
const advances = (m, n) => { let k = 0; for (let i = 0; i < n; i++) { const a = ang(m.spine); frame(); if (ang(m.spine) !== a) k++; } return k; };
for (let i = 0; i < 4; i++) frame();   // 头几帧：宽限与管线热身

const hasHook = m => { let h = false; m.root.traverse(o => { if (o.isMesh && o.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender) h = true; }); return h; };
check(!hasHook(A) && !hasHook(C), 'native: no onBeforeRender wrapper on the meshes');
check(renderer.drawnAt.get(A.root.children[1]) === renderer.info.frame, `the drawn model carries this frame's stamp (${renderer.drawnAt.get(A.root.children[1])} vs ${renderer.info.frame})`);
check(renderer.drawnAt.get(C.root.children[1]) !== renderer.info.frame, 'the model outside the frustum has no stamp for this frame');

// 一帧里先动画再画：数 16 帧里骨骼变了几次
const [a, c] = [advances(A, 16), advances(C, 16)];
check(a === 16, `on screen: the bones advance every frame (${a} / 16)`);
check(c <= 3, `off screen: the bones advance at the hidden stride, 8 frames (${c} / 16)`);
const fast = renderer.records.summary().fast;
check(fast >= 1, `the animated meshes still take the fast road (fast ${fast})`);

// 走进画面：下一帧就推进（标记是上一帧画过没有，进画面那一帧画了，再下一帧起每帧推进）
C.root.position.set(-0.7, 0, 0); C.root.updateMatrixWorld(true);
for (let i = 0; i < 9; i++) frame();   // 最长等一个隐藏档的步长，把积累的时间一次补上
const c2 = advances(C, 8);
check(c2 === 8, `after walking into view: every frame again (${c2} / 8)`);
// 走出画面再回来之外：把它移回去，又回到隐藏档
C.root.position.set(60, 0, 0); C.root.updateMatrixWorld(true);
for (let i = 0; i < 3; i++) frame();
const c3 = advances(C, 16);
check(c3 <= 3, `out of view again: back to the hidden stride (${c3} / 16)`);

await renderer.dispose();
process.exit(failed ? 1 : 0);
