// Shared directional light and environment. Native daylight uses one PMREM for
// background, diffuse and specular. Only the managed map follows the sun.
import { publishHorizon } from './fogLook.js';
import { engineOwned } from '../core/scene/things.js';
import * as THREE from 'three/webgpu';
import { mix, smoothstep, positionWorldDirection, vec3, pmremTexture, backgroundRotation, normalWorldGeometry, backgroundBlurriness } from 'three/tsl';
import { markEngineMade } from './patches.js';
import { SUN_MAP, followLevelMap } from './shadows.js';
import { writeBias } from './shadowBias.js';

// The default ambient: a white sky over a gray ground, total irradiance AMBIENT on an upward surface (three light units; picked, not measured).
// Radiance L(w) = AMBIENT / PI * mix(GROUND, SKY, smoothstep(-0.1, 0.1, w.y)) in linear RGB: two uniform hemispheres joined by a narrow soft horizon. Its cosine
// integral is E(n) = AMBIENT * (GROUND + (SKY - GROUND) * (1 + n.y) / 2) for every normal (exact for a sharp horizon, and the soft band is antisymmetric about
// the horizon, so a side normal is exact too): 0.95 up, 0.531 side, 0.111 down. A plain linear gradient would lose a third of that contrast under the cosine.
// Measured through three's PMREM: 0.941 / 0.530 / 0.119 (its roughest level spreads a little light across the horizon; tests/specs/lighting-defaults.mjs).
const SKY = new THREE.Color(0xffffff), GROUND = new THREE.Color(0x606060), AMBIENT = 0.95;

/** @param {any} engine @returns {{ sun: THREE.DirectionalLight }} */
export function createDefaultLights(engine, { add = true } = {}) {
  const key = engine._renderProfile?.sun;
  const sun = new THREE.DirectionalLight(key?.color ?? 0xffffff, key?.intensity ?? 1.85);
  sun.position.set(45, 75, 35);   // above and to the side, balanced so neutral surfaces read with crisp form without blowing highlights out
  if (key?.direction) {
    const distance = sun.position.length();
    const [x, y, z] = key.direction, length = Math.hypot(x, y, z);
    sun.position.set(x / length, y / length, z / length).multiplyScalar(distance);
  }
  sun.castShadow = true;          // the engine's light casts; whether anything draws shadows is engine.gfx.shadows.enabled (render/shadows.js)
  // A sky module may take ownership of the sun during its lifetime.
  // the sun's shadow is the engine's cascades (render/shadows.js sunPolicy, mounted before the first compile); here only each map's size, blur and bias.
  // Map size is the 'gfx.shadows' level's (SUN_MAP: 1024 on low, 2048 on medium / high, 4096 on ultra). The bias is half a shadow texel in meters and the blur 9 cm
  // (render/shadowBias.js holdShadow, written each frame by the shadow handle that holds the sun, so both follow the map size and the box)
  const map = SUN_MAP[engine.gfx.quality.running('gfx.shadows')];
  sun.shadow.mapSize.set(map, map);
  writeBias(sun.shadow);
  // add: false (createEngine({ lights: false })): the sun still exists so engine.gfx.lights.sun and the sky module never hit undefined, but it
  // is not in the scene, so nothing is lit by it and it costs no shader light slot; the game brings all its own lights
  // the size is a level default: it follows 'gfx.shadows' (a stored preset arrives after this runs, settings installs last) unless the game wrote another size
  // on the sun, which stays (followLevelMap in render/shadows.js; engine.gfx.shadows.setMapSize is the one resize path); the engine lives as long as this listener
  followLevelMap(engine, sun, map);
  engineOwned('lights', sun, sun.target);   // the module's, not the game's, when the scene adopts what is added (core/scene/things.js)
  if (add) engine.scene.add(sun, sun.target);
  return { sun };
}

// Directional light remains live every frame. The sky is a low-frequency field:
// accumulate subpixel changes and commit the final pose once motion stops.
const SKY_FLOOR = 0.2;
function daylightField(upper, lower, strength) {
  const horizon = new THREE.Color();
  const w = 256, h = w / 2, length = w * h * 4;
  const pixels = new Uint16Array(length), field = new Float32Array(length);
  const base = new Float32Array(length), dir = new Float32Array(length);
  const reflection = new THREE.DataTexture(pixels, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  reflection.mapping = THREE.EquirectangularReflectionMapping;
  reflection.wrapS = THREE.RepeatWrapping;
  reflection.minFilter = reflection.magFilter = THREE.LinearFilter;
  const weights = [0,0];
  // Latitude pairs have equal solid angle. The symmetric blend removes the
  // horizon discontinuity without changing mean radiance for media or GI.
  for (let y=0; y<h; y++) {
    const t=(y+.5)/h-.5, v=Math.sin(Math.PI*t), ring=Math.cos(Math.PI*t);
    const haze=Math.exp(-Math.abs(v)*5), half=Number(v>=0);
    weights[half]+=w*ring;
    for(let x=0;x<w;x++) {
      const i=4*(y*w+x), lon=Math.PI*2*((x+.5)/w-.5);
      dir[i]=ring*Math.cos(lon); dir[i+1]=v; dir[i+2]=ring*Math.sin(lon); dir[i+3]=ring;
      base[i]=half ? .32+1.12*haze:.46+1.7*haze;
      base[i+1]=half ? .54+.72*haze:base[i];
      base[i+2]=half ? .82+.21*haze:base[i];
      base[i+3]=.5*(1-THREE.MathUtils.smoothstep(Math.abs(t),0,.065));
      pixels[i+3]=0x3c00;
    }
  }
  function paint(keys) {
    let power=1; // equal radiance gives the same sky regardless of how color and intensity are factored
    for(const key of keys) power+=Math.max(key.radiance.r,key.radiance.g,key.radiance.b);
    for(let half=0;half<2;half++) {
      const first=half*length/2, end=first+length/2;
      let r=0,g=0,b=0;
      for(let i=first;i<end;i+=4) {
        let x=base[i],y=base[i+1],z=base[i+2];
        if(half) for(const key of keys) {
          const d=key.direction, c=key.radiance;
          const a=dir[i]*d.x+dir[i+1]*d.y+dir[i+2]*d.z;
          if(a<=0) continue;
          // The light already carries its chromaticity. Shape only its angular falloff.
          const q=a*a*a*a, glow=2.7*q*q*q/power;
          x+=glow*c.r; y+=glow*c.g; z+=glow*c.b;
        }
        field[i]=x; field[i+1]=y; field[i+2]=z;
        const solid=dir[i+3]; r+=x*solid; g+=y*solid; b+=z*solid;
      }
      const tint=half?upper:lower, k=strength*weights[half]/Math.PI;
      const kr=tint.r*k/r, kg=tint.g*k/g, kb=tint.b*k/b;
      for(let i=first;i<end;i+=4){field[i]*=kr;field[i+1]*=kg;field[i+2]*=kb;}
    }
    for(let i=0;i<length;i+=4) {
      const mix=base[i+3], j=length-4*w-4*w*Math.floor(i/(4*w))+i%(4*w);
      for(let ch=0;ch<3;ch++) pixels[i+ch]=THREE.DataUtils.toHalfFloat(field[i+ch]*(1-mix)+field[j+ch]*mix);
    }
    // Ordinary Three Fog has one color. Sample the same ring as the visible
    // background, averaged over azimuth, so turning does not re-tint the world.
    const row = Math.floor(h * (.5 + Math.atan(SKY_FLOOR) / Math.PI));
    let r = 0, g = 0, b = 0;
    for (let i = row * w * 4, end = i + w * 4; i < end; i += 4) {
      r += field[i]; g += field[i+1]; b += field[i+2];
    }
    horizon.setRGB(r / w, g / w, b / w);
    reflection.needsUpdate=true;
  }
  const slots=[], target=new THREE.Vector3();
  let painted=-1;
  function sync(sun,others) {
    let count=0, changed=false, moving=false, significant=false;
    function read(light) {
      if(!light.visible || light.intensity<=0) return;
      const slot=slots[count++] ??= {
        direction:new THREE.Vector3(), previous:new THREE.Color(),
        last:new THREE.Vector3(), radiance:new THREE.Color(), baked:new THREE.Vector3(), energy:new THREE.Color()
      };
      light.getWorldPosition(slot.direction).sub(light.target.getWorldPosition(target)).normalize();
      const rgb=slot.radiance.copy(light.color).multiplyScalar(light.intensity);
      moving ||= !slot.last.equals(slot.direction) || !slot.previous.equals(rgb);
      slot.last.copy(slot.direction);
      slot.previous.copy(rgb);
      const angle=slot.baked.distanceToSquared(slot.direction);
      const delta=Math.max(Math.abs(rgb.r-slot.energy.r),Math.abs(rgb.g-slot.energy.g),Math.abs(rgb.b-slot.energy.b));
      changed ||= angle>1e-12 || delta>1e-6;
      // Half a panorama texel, or a one percent change in source radiance.
      significant ||= angle>(Math.PI/w)**2 || delta>.01*(1+Math.max(rgb.r,rgb.g,rgb.b));
    }
    if(sun) read(sun);
    if(others) for(const key of others) read(key);
    slots.length=count;
    if(count===painted && (!changed || (moving && !significant))) return false;
    for(const s of slots){s.baked.copy(s.direction);s.energy.copy(s.radiance);}
    paint(slots); painted=count;
    return true;
  }
  return {reflection,sync,horizon};
}

/**
 * Bake the default ambient (the sky-ground map above) onto scene.environment when createEngine({ lights: false }) / ({ picture: false }) was NOT passed, no sky
 * module is installed, and the game has not set scene.environment / scene.environmentNode itself. Called in _start() after the renderer and modules initialized,
 * before shader compile, and again when a sky is removed. A managed daylight rig reuses its PMREM target when the sun moves.
 * environmentIntensity is left as it is: the energy is in the map, so areas and the game scale it like any environment.
 * @param {any} e
 */
export function ensureDefaultEnvironment(e) {
  // 'sky.environment' is the owned row Sky registers in install(): asking _owned keeps render/ free of module names
  if (e.phase === 'disposed' || !e._renderProfile.addEnvironment || e._owned?.has('sky.environment') || !e.renderer?.isWebGPURenderer || !e.renderer._initialized) return;
  const s = e.scene;
  if (s.environment || s.environmentNode || e._defaultEnv) return;
  const { sky: upper = SKY, ground: lower = GROUND, intensity = AMBIENT } = e._renderProfile?.ambient ?? {};
  const up = new THREE.Color(upper), down = new THREE.Color(lower);
  const sun = e.gfx.lights.sun;
  const daylight = e._renderProfile.skyBackground;
  const fallback = e.host?.daylightFallback;
  const field = daylight ? daylightField(up, down, intensity) : null;
  const synchronize = scene => field?.sync(sun.parent === scene ? sun : null, fallback?.sources);
  synchronize(s);
  const panorama = field?.reflection;
  const pmrem = new THREE.PMREMGenerator(e.renderer);
  let target;
  try {
    if (panorama) target = pmrem.fromEquirectangular(panorama);
    else {
      const sky = new THREE.Scene();
      sky.backgroundNode = mix(vec3(down.r, down.g, down.b), vec3(up.r, up.g, up.b), smoothstep(-0.1, 0.1, positionWorldDirection.y)).mul(intensity / Math.PI);
      try { target = pmrem.fromScene(sky, 0); } finally { sky.backgroundNode.dispose(); }
    }
  } catch (error) { panorama?.dispose(); throw error; }
  finally { if (!panorama || !target) pmrem.dispose(); }
  if (panorama) {
    markEngineMade(panorama);
    target.texture.userData.managedDaylight = true;
    publishHorizon(s, field.horizon);
  }
  markEngineMade(target.texture);
  // the map's mean radiance over all directions: what the fog's in-scatter and the native ray hits without GI take as this map's ambient (x environmentIntensity)
  target.texture.userData.meanRadiance = up.clone().add(down).multiplyScalar(0.5 * intensity / Math.PI);
  const env = e._defaultEnv = { scene: new WeakRef(s), target, panorama, texture: target.texture, ambient: { sky: up.getHex(), ground: down.getHex(), intensity } };
  if (panorama) {
    env.pmrem = pmrem;
    env.sync = () => {
      const scene = env.scene.deref();
      if (scene && env.skyNode && scene.backgroundNode === env.skyNode && scene.background !== target.texture)
        scene.backgroundNode = null;
      if (!scene || (scene.environment !== target.texture && scene.background !== target.texture)) return;
      const changed = synchronize(scene);
      publishHorizon(scene, field.horizon);
      if (!changed) return;
      pmrem.fromEquirectangular(panorama, target);
      target.texture.userData.daylightRevision = (target.texture.userData.daylightRevision ?? 0) + 1;
    };
  }
  const pic = e._picture, prevDraw = pic?.drawing;
  if (pic) pic.drawing = true;
  try {
    s.environment = target.texture;
    if (panorama && s.background?.isColor && !s.backgroundNode && s.background === e.baseBackground && s.background?.getHex?.() === e.baseBackgroundHex) {
      // The lower hemisphere represents ground irradiance for surface shading.
      // An uncovered pixel sees distant air instead. Continue the low sky
      // below the horizon, retaining the azimuth of the same daylight PMREM.
      const d = backgroundRotation.mul(normalWorldGeometry).normalize();
      const altitude = d.y.max(0);
      const skyY = altitude.mul(altitude).add(SKY_FLOOR * SKY_FLOOR).sqrt();
      const skyDir = vec3(d.x, skyY, d.z).normalize();
      s.background = target.texture;
      s.backgroundNode = env.skyNode = pmremTexture(target.texture, skyDir, backgroundBlurriness);
    }
  } finally { if (pic) pic.drawing = prevDraw; }
}

/**
 * Free the default ambient map (on engine.dispose() or when a sky module is installed after start()), taking it off scene.environment only if the game has
 * not replaced it.
 * @internal
 * @param {any} e
 */
export function dropDefaultEnvironment(e) {
  const env = e._defaultEnv;
  if (!env) return;
  e._defaultEnv = null;
  const s = env.scene.deref(), pic = e._picture, prevDraw = pic?.drawing;
  if (pic) pic.drawing = true;
  try {
    if (s?.environment === env.texture) s.environment = null;
    if (env.skyNode && s?.backgroundNode === env.skyNode) s.backgroundNode = null;
    if (env.panorama && s?.background === env.texture) s.background = e.baseBackground;
  } finally { if (pic) pic.drawing = prevDraw; }
  env.skyNode?.dispose();
  env.pmrem?.dispose();
  env.panorama?.dispose();
  env.target.dispose();
}
