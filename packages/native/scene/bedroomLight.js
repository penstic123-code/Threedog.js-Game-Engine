import { SpotLight } from 'three/webgpu';

// The window is only a few metres from the receiver. The outdoor 9 cm
// filter blurs away its narrow divider. Keep the camera far plane for the sky.
export function roomShadows(engine) {
  if (engine.quality?.caps.path !== 'raster') return;
  const light = engine.scene.children.find(o => o.isDirectionalLight && o.castShadow);
  if (!light) return;
  engine.gfx.shadows.add({ kind: 'cascades', light, maxFar: 8, blur: 0.025 });
}

// Just below the fixture (bottom at y=2.74). Its cone reaches the floor
// under the desk and chair, where the tabletop blocks the window light.
export function ceilingLight() {
  const lamp = new SpotLight(0xfff8ed, 9, 7, 1.02, 0.55, 2);
  lamp.position.set(0, 2.70, 0);
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(1024, 1024);
  lamp.shadow.camera.near = 0.08;
  lamp.shadow.normalBias = 0.003;
  lamp.shadow.bias = -0.0001;
  return lamp;
}
