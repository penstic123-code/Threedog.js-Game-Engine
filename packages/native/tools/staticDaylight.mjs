// Offline sky for still-scene comparisons. Games with a moving sun use sky()
// and its frame-budgeted jobs. Longitude matches three's equirectUV.
import { DataTexture, DataUtils, EquirectangularReflectionMapping, HalfFloatType,
  LinearFilter, LinearSRGBColorSpace, RepeatWrapping, RGBAFormat, Vector3 } from 'three/webgpu';
import { createAtmosphere, SUN_ANGULAR_DIAMETER_DEG } from '../../engine/modules/sky/atmosphere.js';

export function staticDaylight(scene) {
  const suns = [];
  scene.traverseVisible(o => { if (o.isDirectionalLight) suns.push(o); });
  if (suns.length !== 1 || scene.backgroundNode || scene.environmentNode)
    throw Error('Physical sky needs one directional sun and no custom sky nodes');
  const sun = suns[0];
  const dir = sun.getWorldPosition(new Vector3()).sub(sun.target.getWorldPosition(new Vector3()));
  if (!dir.lengthSq()) throw Error('Sun direction is undefined');
  dir.normalize();
  const elevation = Math.asin(dir.y), longitude = Math.atan2(dir.z, dir.x);
  const start = performance.now();
  const model = createAtmosphere(), view = model.buildSkyView(elevation);
  const direct = model.sunAt(elevation);
  const width = 256, height = 128, data = new Uint16Array(width * height * 4);
  const rgb = [0, 0, 0];
  for (let y = 0; y < height; y++) {
    const lat = Math.PI * ((y + 0.5) / height - 0.5);
    for (let x = 0; x < width; x++) {
      const lon = 2 * Math.PI * ((x + 0.5) / width - 0.5);
      model.skyRadiance(view, lat, lon - longitude, rgb);
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) data[i + c] = DataUtils.toHalfFloat(rgb[c]);
      data[i + 3] = 0x3c00;
    }
  }
  const map = new DataTexture(data, width, height, RGBAFormat, HalfFloatType);
  map.mapping = EquirectangularReflectionMapping;
  map.wrapS = RepeatWrapping;
  map.magFilter = map.minFilter = LinearFilter;
  map.colorSpace = LinearSRGBColorSpace;
  map.needsUpdate = true;
  // The LUT has no solar disc. The directional light supplies it exactly once.
  scene.background = scene.environment = map;
  scene.userData.sunAngularSize = SUN_ANGULAR_DIAMETER_DEG;
  sun.color.fromArray(direct.color);
  sun.intensity = direct.illuminance;
  return { map, buildMs: performance.now() - start };
}
