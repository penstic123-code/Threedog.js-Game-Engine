// Material test for raytraced hits: a chrome floor and sphere reflect objects that carry map, normalMap, roughnessMap, metalnessMap and emissiveMap.
// Procedural DataTextures only; plain three.js API.
import * as THREE from 'three';

export const SIZE = { width: 1280, height: 720 };

function dataTex(size, fill, srgb) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = (y * size + x) * 4;
    const px = fill(x / size, y / size);
    data[i] = px[0]; data[i + 1] = px[1]; data[i + 2] = px[2]; data[i + 3] = 255;
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

// Colored 4x4 tile map
const colorMap = dataTex(128, (u, v) => {
  const a = (Math.floor(u * 4) + Math.floor(v * 4)) % 2;
  return a ? [230, 60, 50] : [250, 220, 60];
}, true);
// Round bumps: tangent-space normal = ( -dh/du, -dh/dv, 1 ), +Y green (OpenGL convention, as three.js expects)
const normalMap = dataTex(128, (u, v) => {
  const cells = 4, fu = (u * cells) % 1 - 0.5, fv = (v * cells) % 1 - 0.5;
  const r = Math.hypot(fu, fv);
  let nx = 0, ny = 0;
  if (r < 0.45) { const s = 1.6 * Math.sin(r / 0.45 * Math.PI); nx = -s * fu / (r || 1); ny = -s * fv / (r || 1); }
  const l = Math.hypot(nx, ny, 1);
  return [(nx / l * 0.5 + 0.5) * 255, (ny / l * 0.5 + 0.5) * 255, (1 / l * 0.5 + 0.5) * 255];
}, false);
// Roughness in g, metalness in b: horizontal stripes
const rmMap = dataTex(64, (u, v) => {
  const s = Math.floor(v * 8) % 2;
  return [0, s ? 255 : 20, s ? 255 : 0];
}, false);
const emissiveMap = dataTex(64, (u, v) => ((Math.floor(u * 4) + Math.floor(v * 4)) % 2 ? [255, 120, 20] : [0, 0, 0]), true);

export function build() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fb4d9);
  const camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.1, 100);
  camera.position.set(0, 4.2, 9);
  camera.lookAt(0, 0.4, 0);
  camera.updateMatrixWorld();

  const add = (geo, mat, x, y, z, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = shadow; m.receiveShadow = true;
    scene.add(m);
    return m;
  };

  // Mirror floor: the reflections of everything below are what this scene is about
  add(new THREE.BoxGeometry(14, 0.1, 9), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.04 }), 0, -0.05, 0, false);
  add(new THREE.SphereGeometry(1.0, 48, 24), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.05 }), -5.2, 1.0, 2.4);

  // Objects behind the sphere, seen in the mirror
  add(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ map: colorMap, roughness: 0.8 }), -4.2, 0.75, -1);
  add(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0xa0b4d0, normalMap, roughness: 0.55 }), -2.1, 0.75, -1.5);
  add(new THREE.SphereGeometry(0.9, 48, 24), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1, roughnessMap: rmMap, metalnessMap: rmMap }), 0.1, 0.9, -1.5);
  add(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0x202020, roughness: 0.6, emissive: 0xffffff, emissiveMap, emissiveIntensity: 1.5 }), 2.2, 0.75, -1.5);
  add(new THREE.SphereGeometry(0.9, 48, 24), new THREE.MeshStandardMaterial({ map: colorMap, normalMap, roughness: 0.35, metalness: 0 }), 4.2, 0.9, -1);

  const sun = new THREE.DirectionalLight(0xfff2e0, 3);
  sun.position.set(4, 8, 6);
  sun.castShadow = true;
  sun.shadow.camera.left = -9; sun.shadow.camera.right = 9; sun.shadow.camera.top = 9; sun.shadow.camera.bottom = -9;
  sun.shadow.mapSize.set(2048, 2048);
  scene.add(sun);
  // Sky light for this scene's ray path, which has no GI: the hemisphere light stands in for the sky the camera sees (scene.background), the light the
  // reference path tracer's escaped rays take. A dome of radiance L gives irradiance PI * L, three's hemisphere gives color * intensity, so intensity PI;
  // the ground half is the same colour because the floor is a mirror that sends the sky back up.
  scene.add(new THREE.HemisphereLight(scene.background, scene.background, Math.PI));
  return { scene, camera };
}
