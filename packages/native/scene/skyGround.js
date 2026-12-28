// Not a scene: the sky the sample scenes see and are lit by. One equirect map, linear radiance: `sky` over the upper half, `ground` over the lower half, each
// colour x `scale`. A scene sets it as both scene.background and scene.environment, so the sky in the picture is the ambient light, and both native paths
// read it the same way: three's environment lighting on the raster path, the missed rays on the ray path (src/sky.js).
// A hemisphere light's (color, groundColor, intensity) as (sky, ground, intensity / PI) is the same light: its irradiance is this field's cosine integral.
import * as THREE from 'three/webgpu';

// Reference pages have no Node globals. An explicit camera wins on both hosts.
export function sceneCamera(cameras, name, envKey, fallback) {
  const key = name || globalThis.process?.env?.[envKey];
  return Object.hasOwn(cameras, key) ? cameras[key] : cameras[fallback];
}

const W = 64, H = 32;   // the cube three makes from it for the background has H px faces; the horizon is one row boundary

export function skyGround(sky, ground, scale) {
  const data = new Uint16Array(W * H * 4), c = new THREE.Color();
  for (let y = 0; y < H; y++) {
    c.set(y < H / 2 ? ground : sky).multiplyScalar(scale);   // row 0 is the bottom of the equirect (flipY false): the nadir
    const px = [c.r, c.g, c.b, 1].map(v => THREE.DataUtils.toHalfFloat(v));
    for (let x = 0; x < W; x++) data.set(px, (y * W + x) * 4);
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.magFilter = tex.minFilter = THREE.NearestFilter;   // a sharp horizon, as the hemisphere light's
  tex.needsUpdate = true;
  return tex;
}
