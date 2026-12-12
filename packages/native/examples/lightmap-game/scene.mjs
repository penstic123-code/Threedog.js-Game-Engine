// The scene lightmap-game/main.js and examples/lightmap-stream-check.mjs share: a ground and two boxes 40 m apart (two blocks of a 16 m grid) under a sun and a sky.
// variant: '' as baked | 'moved' (a box 1 cm off) | 'color' (another ground colour) | 'light' (another sun colour): what `bake lightmap --check` and the loader must notice.
import * as THREE from 'three/webgpu';

export function buildScene(engine, variant = '') {
  const scene = engine.scene;
  scene.background = new THREE.Color(0.55, 0.65, 0.85);
  const ground = new THREE.Mesh(new THREE.BoxGeometry(80, 0.2, 20), new THREE.MeshStandardMaterial({ color: variant === 'color' ? 0xcc8844 : 0x998877, roughness: 1, metalness: 0 }));
  ground.name = 'ground'; ground.position.set(20, -0.1, 0); ground.userData.static = true;
  const boxMat = new THREE.MeshStandardMaterial({ color: 0xaa6655, roughness: 1, metalness: 0 });
  const a = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), boxMat), b = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), boxMat);
  a.name = 'boxA'; a.position.set(0 + (variant === 'moved' ? 0.01 : 0), 1, 0); b.name = 'boxB'; b.position.set(40, 1, 0);
  for (const m of [a, b]) m.userData.static = true;
  const sun = new THREE.DirectionalLight(variant === 'light' ? 0xffaa88 : 0xffffff, 3); sun.name = 'sun'; sun.position.set(10, 20, 8);
  scene.add(ground, a, b, sun, sun.target);
  return { ground, a, b, sun };
}

/**
 * The day variant: a running clock (engine.calendar, 600 s a day) with a year (four seasons of 91 days, latitude 40 degrees, axis tilt 23.44 degrees, so the sun climbs higher in
 * summer than in winter) and the sun moved along its track each frame from the calendar's own sun height, its strength following the elevation (what a game without the sky
 * module does). The bake takes its time keys from this clock on the day it stands at; the runtime blends them by it. Day 1 is the spring equinox, day 92 the summer solstice,
 * day 274 the winter one (the calendar's declination is tilt x sin(2 pi x year fraction)).
 * @param {any} engine @param {{ time?: number, day?: number }} [at] where the clock starts (a bake of one key at a chosen time and day: the reference a blend is compared with)
 */
export async function useDay(engine, at = {}) {
  const { calendar } = await import('../../../engine/modules/calendar/index.js');
  engine.use(calendar({ time: at.time ?? 0.3, day: at.day ?? 1, dayLength: 600, latitude: 40, axisTilt: 23.44, seasons: ['spring', 'summer', 'autumn', 'winter'], daysPerSeason: 91 }));
  const sun = engine.scene.getObjectByName('sun');
  const place = () => {
    if (!engine.calendar) return;   // the module is installed at start
    const t = engine.calendar.timeOfDay, a = (t - 0.25) * Math.PI * 2, h = engine.calendar.sunHeight;
    sun.position.set(Math.cos(a) * 20, Math.max(0.05, h) * 25, 8); sun.intensity = 3 * Math.max(0, h);
  };
  place(); engine.onFrame(place);
}
