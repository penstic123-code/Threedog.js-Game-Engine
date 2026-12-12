// N5b GPU-resident swarm scene: 100,000 instances updated by GPU ECS systems and read directly by material.positionNode (0 readbacks).
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import * as TSL from 'three/tsl';
import { createWorld } from '../src/data/index.js';

export const SIZE = { width: 1280, height: 720 };

export function build() {
  const COUNT = 100000;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0d1526);

  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.5, 400);
  camera.position.set(0, 34, 62);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  const world = createWorld({ capacity: COUNT, tickRate: 60, target: 'gpu' });
  world.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
  world.define.component('Velocity', { x: 'f32', y: 'f32', z: 'f32' });

  for (let i = 0; i < COUNT; i++) {
    const t = i / COUNT;
    const arm = i % 3;
    const r = 4.0 + Math.sqrt(t) * 32.0;
    const angle = arm * ((Math.PI * 2) / 3) + r * 0.22 + ((i * 2654435761) >>> 0) / 4294967296 * 0.6;
    const y = ((((i * 1597334677) >>> 0) / 4294967296) - 0.5) * (6.0 / (1.0 + r * 0.05));
    const speed = 10.0 / Math.sqrt(r + 1.0);
    world.spawn({
      Position: { x: Math.cos(angle) * r, y, z: Math.sin(angle) * r },
      Velocity: { x: -Math.sin(angle) * speed, y: 0, z: Math.cos(angle) * speed },
    });
  }

  const geo = new THREE.BoxGeometry(0.24, 0.24, 0.24);
  const mat = new MeshStandardNodeMaterial({ roughness: 0.35, metalness: 0.15 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.count = COUNT;
  mesh.frustumCulled = false;
  scene.add(mesh);

  const sun = new THREE.DirectionalLight(0xfff1dc, 3.0);
  sun.position.set(35, 60, 40);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0x9ec5ff, 0x26324d, 1.2));

  let initialized = false;

  function beforeRender(renderer) {
    if (!initialized) {
      initialized = true;
      world.setGpu({ renderer, tsl: TSL });

      // Two consecutive GPU systems: batched into a single renderer.compute([...]) call per step.
      world.system('swirl_step', { reads: [], writes: ['Position', 'Velocity'], target: 'gpu' }, (p, v, dt) => {
        const dx = p.x;
        const dy = p.y;
        const dz = p.z;
        const r2 = dx * dx + dz * dz + 1.0;
        const inv = 1.0 / Math.sqrt(r2);
        v.x -= dx * inv * 3.0 * dt;
        v.z -= dz * inv * 3.0 * dt;
        v.y -= dy * 1.5 * dt;
        p.x += v.x * dt;
        p.y += v.y * dt;
        p.z += v.z * dt;
      });
      world.system('vel_clamp', { reads: [], writes: ['Velocity'], target: 'gpu' }, (v, dt) => {
        const spd = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
        if (spd > 12.0) {
          const s = 12.0 / spd;
          v.x *= s;
          v.y *= s;
          v.z *= s;
        }
      });

      const posX = world.gpuColumn('Position', 'x');
      const posY = world.gpuColumn('Position', 'y');
      const posZ = world.gpuColumn('Position', 'z');
      const instPos = TSL.vec3(
        posX.element(TSL.instanceIndex),
        posY.element(TSL.instanceIndex),
        posZ.element(TSL.instanceIndex),
      );
      mat.positionNode = TSL.positionLocal.add(instPos);
      const radial = TSL.length(instPos.xz).div(36.0).clamp(0.0, 1.0);
      mat.colorNode = TSL.mix(TSL.vec3(1.0, 0.78, 0.35), TSL.vec3(0.25, 0.65, 1.0), radial);

      for (let f = 0; f < 30; f++) world.step(1 / 60);
    }

    const rbBefore = world.describe().readbacks;
    world.step(1 / 60);
    const rbAfter = world.describe().readbacks;
    console.log(`本帧回读次数 = ${rbAfter - rbBefore}`);
  }

  return { scene, camera, totalInstances: COUNT, beforeRender };
}
