#!/usr/bin/env node
// 高度图（engine/render/heightField.js）在 native 上画得出、回读值对得上已知几何，并且只画静态建筑类：
//   盒子房屋顶（顶面 y = 3.1、底面 y = 2.9）：自上的图读到 3.1、自下的图读到 2.9；露天处（没有任何几何）读到 NaN；
//   地面植被实例、alphaTest 网格、蒙皮网格、userData.static = false 的网格各占一处空地，不进图（这几处读到 NaN）；
//   对照：同样位置的普通网格进图。画完后被隐藏的物体都原样可见（traverse 过滤不留副作用）。
// 为什么在 native 里测：native 没有 render-object 钩子，高度图只能靠 traverse 过滤 + 覆盖材质，这条路在这里最容易坏。
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { heightField } = await import('../../engine/render/heightField.js');

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const near = (v, want, tol = 0.02) => Math.abs(v - want) < tol;

const renderer = await new NativeRenderer({ width: 8, height: 8 }).init();
const scene = new THREE.Scene();
const mat = () => new THREE.MeshBasicMaterial();
const mesh = (geo, x, y, z, m = mat()) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = true; scene.add(o); return o; };
const slab = new THREE.BoxGeometry(4, 0.2, 4);

const roof = mesh(slab, 2, 3, 0);                                                    // 屋顶 x 0..4, z -2..2，y 2.9..3.1
const control = mesh(slab, -10, 1, 0);                                               // 对照：普通网格，y 0.9..1.1
const flagged = mesh(slab, 10, 5, 0); flagged.userData.static = false;               // 标了不静态（门、车）
const cutout = mesh(slab, 0, 6, 10, Object.assign(mat(), { alphaTest: 0.5 }));       // 叶片卡片类
const grass = new THREE.InstancedMesh(slab, mat(), 4); grass.castShadow = true; grass.position.set(-10, 4, 10); scene.add(grass);   // 地面植被实例
for (let i = 0; i < 4; i++) grass.setMatrixAt(i, new THREE.Matrix4());
const bone = new THREE.Bone(), skinGeo = slab.clone();
skinGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Array(skinGeo.attributes.position.count * 4).fill(0), 4));
skinGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Array(skinGeo.attributes.position.count).fill(0).flatMap(() => [1, 0, 0, 0]), 4));
const skinned = new THREE.SkinnedMesh(skinGeo, mat()); skinned.castShadow = true; skinned.add(bone); skinned.bind(new THREE.Skeleton([bone])); skinned.position.set(10, 4, 10); scene.add(skinned);
const noCast = mesh(slab, 0, 5, -10); noCast.castShadow = false;                     // 不投影的不挡天
scene.updateMatrixWorld(true);

const top = heightField(renderer, { size: 128 }), low = heightField(renderer, { size: 128, fromBelow: true });
const at = { x: 0, y: 0, z: 0, half: 24 };
top.draw(scene, at); low.draw(scene, at);
const t = await top.read(), b = await low.read();

check(near(t.at(2, 0), 3.1), `自上：屋顶中心读到 ${t.at(2, 0)}（应为 3.1）`);
check(near(b.at(2, 0), 2.9), `自下：屋顶中心读到 ${b.at(2, 0)}（应为 2.9）`);
check(near(t.at(0.5, -1.5), 3.1) && near(t.at(3.5, 1.5), 3.1), '屋顶四角附近都读到 3.1（x、z 没有镜像）');
check(Number.isNaN(t.at(-3, 0)) && Number.isNaN(t.at(2, 6)), '露天处（屋顶左侧、前方）为空');
check(near(t.at(-10, 0), 1.1), `对照的普通网格进图：${t.at(-10, 0)}（应为 1.1）`);
check(Number.isNaN(t.at(10, 0)), 'userData.static = false 的网格不进图');
check(Number.isNaN(t.at(0, 10)), 'alphaTest 材质的网格不进图');
check(Number.isNaN(t.at(-10, 10)), '地面植被实例（InstancedMesh）不进图');
check(Number.isNaN(t.at(10, 10)), '蒙皮网格不进图');
check(Number.isNaN(t.at(0, -10)), '不投影的网格不进图');
check(Number.isNaN(t.at(100, 0)), '图外为空');
check([roof, control, flagged, cutout, grass, skinned, noCast].every(o => o.visible), '画完后被隐藏的物体都原样可见');
renderer.dispose();
if (failed) { console.error('FAIL height field'); process.exit(1); }
console.log('ok   height field');
process.exit(0);
