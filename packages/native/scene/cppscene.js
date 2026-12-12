// Fixed CPU-cost scene (about 10,000 objects, fixed seed) for measuring the per-frame JS work of the native renderer: examples/cppscene-bench.mjs.
// Plain three.js, so the same content runs on any backend. Everything that changes between frames is a function of the frame number, so runs are comparable.
// build({ coverage: true }) adds what the draw-record check (examples/cppscene-verify.mjs) must also see but the measurement leaves out: a texture background
// (three's Background.js draws it with clippingContext null) and a ClippingGroup whose plane moves every frame and whose plane count switches between one
// and two every 32 frames (only a count change bumps its clippingContext version).
import * as THREE from 'three';
import { color, uniform } from 'three/tsl';
import { MeshStandardNodeMaterial, ClippingGroup } from 'three/webgpu';

export const SIZE = { width: 960, height: 540 };

const GEOMETRIES = 20, MATERIALS = 12, STATIC = 6000, MOVING = 3000, NESTED = 1000, TRANSPARENT = 500, TRANSMISSIVE = 50, INSTANCED = 10, INSTANCES = 1000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTexture() {
  const size = 64, data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) { const v = ((i % size >> 3) + (i / size >> 3)) & 1 ? 220 : 90; data.set([v, v, 255 - v, 255], i * 4); }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

export function build({ coverage = false } = {}) {
  const rand = mulberry32(20261205);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fb4d9);
  const camera = new THREE.PerspectiveCamera(60, SIZE.width / SIZE.height, 0.5, 400);

  const geoms = [];
  for (let i = 0; i < GEOMETRIES; i++) {
    const s = 0.3 + (i % 5) * 0.12;
    geoms.push([
      () => new THREE.BoxGeometry(s, s, s),
      () => new THREE.SphereGeometry(s * 0.6, 8 + i % 4, 6),
      () => new THREE.CylinderGeometry(s * 0.4, s * 0.5, s, 7 + i % 5),
      () => new THREE.IcosahedronGeometry(s * 0.6, i % 2),
    ][i % 4]());
  }

  // Materials 0-8 are plain standard materials (one textured, one emissive), 9-11 carry TSL nodes; the last node material has a uniform that changes every frame.
  const tex = makeTexture();
  const tint = uniform(new THREE.Color(1, 0.5, 0.2));
  const mats = [];
  for (let i = 0; i < 9; i++) {
    const m = new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(i / 9, 0.55, 0.55), roughness: 0.3 + 0.07 * i, metalness: i % 3 === 0 ? 0.8 : 0 });
    if (i === 1) m.map = tex;
    if (i === 2) { m.emissive.set(0xff8844); m.emissiveIntensity = 0.5; }
    mats.push(m);
  }
  for (let i = 0; i < 3; i++) {
    const m = new MeshStandardNodeMaterial({ roughness: 0.5 });
    m.colorNode = i === 2 ? tint : color(new THREE.Color().setHSL(0.1 + i * 0.3, 0.6, 0.5));
    mats.push(m);
  }
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, transmission: 1, roughness: 0.1, thickness: 0.3, side: THREE.DoubleSide });
  const clear = new THREE.MeshStandardMaterial({ color: 0x66aaff, transparent: true, opacity: 0.5 });

  const place = (mesh, spread) => {
    mesh.position.set((rand() - 0.5) * spread, rand() * 12, (rand() - 0.5) * spread);
    mesh.rotation.set(rand() * 6, rand() * 6, rand() * 6);
    return mesh;
  };
  const pick = () => new THREE.Mesh(geoms[rand() * GEOMETRIES | 0], mats[rand() * MATERIALS | 0]);

  for (let i = 0; i < STATIC; i++) {
    const m = place(pick(), 140);
    if (i % 97 === 0) m.visible = false;
    if (i % 89 === 0) m.frustumCulled = false;
    if (i % 53 === 0) m.layers.set(1);
    scene.add(m);
  }
  const movers = [];
  for (let i = 0; i < MOVING - NESTED; i++) { const m = place(pick(), 140); scene.add(m); movers.push(m); }
  // 250 chains of four groups, a mesh at the end of each: moving the top group moves a mesh four levels down
  const parents = [];
  for (let i = 0; i < NESTED / 4; i++) {
    let g = new THREE.Group();
    g.position.set((rand() - 0.5) * 140, rand() * 12, (rand() - 0.5) * 140);
    scene.add(g);
    parents.push(g);
    for (let d = 0; d < 3; d++) { const c = new THREE.Group(); c.position.set(0.2, 0.1, 0.2); g.add(c); g = c; }
    for (let k = 0; k < 4; k++) { const m = pick(); m.position.set(k * 0.4, 0, 0); g.add(m); }
  }
  for (let i = 0; i < TRANSPARENT; i++) {
    const m = place(new THREE.Mesh(geoms[rand() * GEOMETRIES | 0], i < TRANSMISSIVE ? glass : clear), 140);
    scene.add(m);
  }
  const instanced = [];
  for (let k = 0; k < INSTANCED; k++) {
    const im = new THREE.InstancedMesh(geoms[k], mats[k % MATERIALS], INSTANCES);
    const mx = new THREE.Matrix4();
    for (let i = 0; i < INSTANCES; i++) im.setMatrixAt(i, mx.makeTranslation((rand() - 0.5) * 140, rand() * 12, (rand() - 0.5) * 140));
    im.frustumCulled = false;
    scene.add(im);
    instanced.push(im);
  }

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshStandardMaterial({ color: 0x556b3a, roughness: 0.9 }));
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const sun = new THREE.DirectionalLight(0xfff2e0, 3);
  sun.position.set(40, 80, 30);
  scene.add(sun, new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1));
  const point = new THREE.PointLight(0xffaa66, 200, 60);
  scene.add(point);

  let clipPlane = null, clipped = null;
  const clipPlane2 = new THREE.Plane(new THREE.Vector3(0, 0, 1), 5);
  if (coverage) {
    const bg = new THREE.DataTexture(new Uint8Array([60, 90, 140, 255, 140, 180, 220, 255, 200, 220, 240, 255, 90, 110, 80, 255]), 2, 2);
    bg.mapping = THREE.EquirectangularReflectionMapping;
    bg.colorSpace = THREE.SRGBColorSpace;
    bg.needsUpdate = true;
    scene.background = bg;
    clipPlane = new THREE.Plane(new THREE.Vector3(1, 0, 0), 0);
    clipped = new ClippingGroup();
    clipped.clippingPlanes = [clipPlane];
    for (let i = 0; i < 40; i++) clipped.add(place(pick(), 30));
    scene.add(clipped);
  }

  // The world as it was at frame f, from the fixed rules below: nothing here reads the clock.
  const step = f => {
    const t = f / 60;
    for (let i = 0; i < movers.length; i++) { const m = movers[i]; m.position.y = 2 + 4 * Math.sin(t * 1.3 + i); m.rotation.y = t + i; }
    for (let i = 0; i < parents.length; i++) { parents[i].rotation.y = t * 0.5 + i; parents[i].position.y = 3 + Math.sin(t + i); }
    instanced[0].setMatrixAt(0, new THREE.Matrix4().makeTranslation(Math.sin(t) * 20, 5, 0)); instanced[0].instanceMatrix.needsUpdate = true;
    instanced[1].count = INSTANCES - (f % 100);
    tint.value.setHSL((t * 0.1) % 1, 0.7, 0.5);
    tex.needsUpdate = true;
    point.position.set(Math.sin(t) * 30, 6, Math.cos(t) * 30);
    sun.position.set(40 * Math.cos(t * 0.2), 80, 30);
    if (clipped !== null) { clipPlane.constant = 10 * Math.sin(t * 0.7); clipped.clippingPlanes = (f >> 5) & 1 ? [clipPlane, clipPlane2] : [clipPlane]; }
    camera.position.set(Math.sin(t * 0.3) * 50, 14, Math.cos(t * 0.3) * 50 + 20);
    camera.lookAt(0, 4, 0);
    camera.updateMatrixWorld();
  };
  step(0);
  return { scene, camera, step: (f) => step(f) };
}
