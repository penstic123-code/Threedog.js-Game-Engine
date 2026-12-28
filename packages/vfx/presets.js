// Pure TSL VFX presets built on existing engine.gfx.particles + addTrail and MeshBasicNodeMaterial.
// 100% WebGPURenderer + TSL (WebGPU & WebGL2) compatible: zero GLSL, zero inverted smoothstep, zero Math.random().
import * as THREE from 'three/webgpu';
import {
  abs,
  atan,
  clamp,
  cos,
  dot,
  float,
  length,
  max,
  mix,
  normalView,
  normalize,
  positionLocal,
  positionViewDirection,
  pow,
  sin,
  smoothstep,
  uniform,
  uv,
  vec3,
  vec4,
} from 'three/tsl';
import { createRng, disposeMaterial, normalizeOpts, randRange, toVec3Tuple, validateAndClampInt } from './common.js';

let _presetSeq = 0;
function nextTag(kind) {
  _presetSeq += 1;
  return `vfx:${kind}:${_presetSeq}`;
}

function getParticlesSystem(engine, required, who) {
  if (!engine?.scene) {
    throw new TypeError(`${who}: engine with a valid scene is required`);
  }
  let sys = null;
  try {
    sys = engine.gfx?.particles ?? null;
  } catch {
    sys = null;
  }
  if (required && (!sys || typeof sys.define !== 'function')) {
    throw new Error(`${who}: engine.gfx.particles is required. Call engine.use(particles()) first.`);
  }
  return sys && typeof sys.define === 'function' ? sys : null;
}

function toColorNode(hexOrColor, fallbackHex) {
  const c = new THREE.Color(hexOrColor ?? fallbackHex);
  return vec3(c.r, c.g, c.b);
}

/**
 * Create a layered fire VFX built on engine.gfx.particles (flame, smoke, embers) plus a pure-TSL animated core mesh.
 *
 * @param {any} engine
 * @param {{
 *   position?: [number, number, number] | THREE.Vector3,
 *   scale?: number,
 *   intensity?: number,
 *   smoke?: boolean,
 *   autoUpdate?: boolean,
 *   coreColor?: number,
 *   outerColor?: number,
 * }} [opts]
 */
export function createFireEffect(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const sys = getParticlesSystem(engine, true, 'createFireEffect()');
  const tag = nextTag('fire');
  const pos = toVec3Tuple(o.position, [0, 0, 0]);
  const scale = Number.isFinite(o.scale) && o.scale > 0 ? o.scale : 1.0;
  const intensity = Number.isFinite(o.intensity) && o.intensity > 0 ? Math.min(10, o.intensity) : 1.0;

  const group = new THREE.Group();
  group.name = tag;
  group.position.set(pos[0], pos[1], pos[2]);
  engine.scene.add(group);
  group.updateMatrixWorld(true);

  const fxHandles = [];
  const emitters = [];

  const flameName = `${tag}:flame`;
  fxHandles.push(sys.define(flameName, {
    max: Math.max(1, Math.round(90 * intensity)),
    lifetime: [0.45, 0.95],
    rate: 36 * intensity,
    speed: [1.1 * scale, 2.3 * scale],
    direction: [0, 1, 0],
    spread: 0.35,
    area: [0.22 * scale, 0.08 * scale, 0.22 * scale],
    gravity: 1.4 * scale,
    drag: 0.8,
    size: [0.45 * scale, 0.75 * scale, 0.12 * scale],
    color: [o.coreColor ?? 0xfff0a6, o.outerColor ?? 0xff5a12, 0x8f1a06],
    opacity: [0.0, 0.9, 0.0],
    blending: 'additive',
    fog: false,
  }));
  emitters.push(sys.attach(flameName, group, { offset: [0, 0.1 * scale, 0] }));

  const emberName = `${tag}:ember`;
  fxHandles.push(sys.define(emberName, {
    max: Math.max(1, Math.round(48 * intensity)),
    lifetime: [0.7, 1.5],
    rate: 12 * intensity,
    speed: [1.5 * scale, 3.0 * scale],
    direction: [0, 1, 0],
    spread: 0.65,
    area: 0.2 * scale,
    gravity: 0.6 * scale,
    drag: 0.5,
    wind: 0.4,
    size: [0.1 * scale, 0.04 * scale],
    color: [0xffe082, 0xff6d1c],
    opacity: [0.95, 0.0],
    blending: 'additive',
    fog: false,
  }));
  emitters.push(sys.attach(emberName, group, { offset: [0, 0.15 * scale, 0] }));

  if (o.smoke !== false) {
    const smokeName = `${tag}:smoke`;
    fxHandles.push(sys.define(smokeName, {
      max: Math.max(1, Math.round(40 * intensity)),
      lifetime: [1.0, 1.8],
      rate: 9 * intensity,
      speed: [0.8 * scale, 1.4 * scale],
      direction: [0, 1, 0],
      spread: 0.3,
      area: 0.18 * scale,
      gravity: 0.5 * scale,
      drag: 0.6,
      wind: 0.6,
      size: [0.35 * scale, 1.05 * scale],
      color: [0x3b3532, 0x1d1b1a],
      opacity: [0.0, 0.38, 0.0],
      blending: 'normal',
      fog: true,
    }));
    emitters.push(sys.attach(smokeName, group, { offset: [0, 0.55 * scale, 0] }));
  }

  // Pure TSL crossed flame core cards so fire reads richly from every angle on frame 1
  const uTime = uniform(0);
  const uIntensity = uniform(intensity);
  const vUv = uv();
  const sway = sin(vUv.y.mul(8.0).sub(uTime.mul(9.0))).mul(0.14).mul(vUv.y);
  const cx = abs(vUv.x.sub(0.5).add(sway)).mul(2.0);
  const taper = mix(float(0.95), float(0.18), vUv.y);
  const radialDist = clamp(cx.div(max(taper, float(0.05))), 0.0, 1.0);
  const radialMask = smoothstep(0.12, 0.92, radialDist).oneMinus();
  const topFade = smoothstep(0.32, 1.0, vUv.y).oneMinus();
  const botFade = smoothstep(0.0, 0.15, vUv.y);
  const flicker = float(0.84).add(sin(uTime.mul(13.0).add(vUv.y.mul(6.0))).mul(0.16));
  const alpha = clamp(radialMask.mul(topFade).mul(botFade).mul(flicker).mul(uIntensity), 0.0, 1.0);
  const coreCol = toColorNode(o.coreColor, 0xfff2a8);
  const outerCol = toColorNode(o.outerColor, 0xff4c0a);
  const flameColor = mix(outerCol, coreCol, smoothstep(0.25, 0.85, radialMask.mul(topFade)));

  const coreMat = new THREE.MeshBasicNodeMaterial();
  coreMat.transparent = true;
  coreMat.depthWrite = false;
  coreMat.side = THREE.DoubleSide;
  coreMat.blending = THREE.AdditiveBlending;
  coreMat.colorNode = vec4(flameColor.mul(1.6), alpha);

  const cardGeo = new THREE.PlaneGeometry(0.95 * scale, 1.45 * scale);
  cardGeo.translate(0, 0.72 * scale, 0);
  const cardA = new THREE.Mesh(cardGeo, coreMat);
  const cardB = new THREE.Mesh(cardGeo, coreMat);
  cardB.rotation.y = Math.PI * 0.5;
  group.add(cardA, cardB);

  // Seed an initial warm burst so particles are immediately visible on the first stepped frame
  sys.emit(flameName, group.position, { count: Math.max(6, Math.round(14 * intensity)) });
  sys.emit(emberName, group.position, { count: Math.max(3, Math.round(6 * intensity)) });

  let disposed = false;
  const update = dt => {
    if (disposed || !Number.isFinite(dt)) return;
    uTime.value += Math.max(0, dt);
  };

  const frameHook = o.autoUpdate !== false && typeof engine.onFrame === 'function'
    ? engine.onFrame(dt => update(dt))
    : null;

  const remove = () => {
    if (disposed) return;
    disposed = true;
    frameHook?.remove();
    for (const em of emitters) em.remove();
    emitters.length = 0;
    for (const fx of fxHandles) fx.remove();
    fxHandles.length = 0;
    group.removeFromParent();
    cardGeo.dispose();
    disposeMaterial(coreMat);
  };

  return {
    group,
    update,
    setIntensity(v) {
      if (!Number.isFinite(v) || v < 0) return;
      uIntensity.value = v;
      for (const em of emitters) em.active = v > 0;
    },
    remove,
    dispose: remove,
  };
}

/**
 * Create a triggerable explosion VFX using engine.gfx.particles burst effects,
 * addTrail radial spark streaks, and a pure-TSL expanding shockwave ring.
 *
 * @param {any} engine
 * @param {{
 *   position?: [number, number, number] | THREE.Vector3,
 *   scale?: number,
 *   seed?: number,
 *   streakCount?: number,
 *   autoUpdate?: boolean,
 *   color?: number,
 *   smokeColor?: number,
 * }} [opts]
 */
export function createExplosionEffect(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const sys = getParticlesSystem(engine, true, 'createExplosionEffect()');
  const tag = nextTag('explosion');
  const pos = toVec3Tuple(o.position, [0, 0, 0]);
  const scale = Number.isFinite(o.scale) && o.scale > 0 ? o.scale : 1.0;
  const streakCount = validateAndClampInt(o.streakCount ?? 4, 1, 12, 'createExplosionEffect() streakCount');
  const rng = createRng(o.seed ?? 1);

  const group = new THREE.Group();
  group.name = tag;
  group.position.set(pos[0], pos[1], pos[2]);
  engine.scene.add(group);
  group.updateMatrixWorld(true);

  const flashName = `${tag}:flash`;
  const burstName = `${tag}:burst`;
  const smokeName = `${tag}:smoke`;

  const fxHandles = [
    sys.define(flashName, {
      max: 40,
      lifetime: [0.22, 0.48],
      speed: [1.5 * scale, 4.2 * scale],
      direction: [0, 1, 0],
      spread: Math.PI,
      area: 0.15 * scale,
      gravity: -1.5,
      drag: 2.2,
      size: [0.9 * scale, 1.8 * scale, 0.1 * scale],
      color: [0xffffff, o.color ?? 0xff8c1a, 0xaa1d04],
      opacity: [1.0, 0.75, 0.0],
      blending: 'additive',
      fog: false,
    }),
    sys.define(burstName, {
      max: 80,
      lifetime: [0.45, 0.95],
      speed: [3.2 * scale, 7.5 * scale],
      direction: [0, 1, 0],
      spread: Math.PI * 0.85,
      area: 0.1 * scale,
      gravity: -8.5,
      drag: 1.1,
      size: [0.22 * scale, 0.06 * scale],
      color: [0xfff0a0, o.color ?? 0xff6200],
      opacity: [1.0, 0.0],
      blending: 'additive',
      fog: false,
    }),
    sys.define(smokeName, {
      max: 48,
      lifetime: [0.9, 1.7],
      speed: [0.8 * scale, 2.5 * scale],
      direction: [0, 1, 0],
      spread: Math.PI * 0.6,
      area: 0.25 * scale,
      gravity: 0.8,
      drag: 1.5,
      size: [0.55 * scale, 1.9 * scale],
      color: [o.smokeColor ?? 0x463d38, 0x1b1918],
      opacity: [0.0, 0.45, 0.0],
      blending: 'normal',
      fog: true,
    }),
  ];

  // Radial streak anchors attached to engine.gfx.particles.addTrail()
  const streakAnchors = [];
  const streakVel = new Float32Array(streakCount * 3);
  const trails = [];
  for (let i = 0; i < streakCount; i++) {
    const node = new THREE.Object3D();
    node.name = `${tag}:streak:${i}`;
    group.add(node);
    node.updateMatrixWorld(true);
    const tr = sys.addTrail(node, {
      maxPoints: 16,
      lifetime: 0.35,
      minDistance: 0.04,
      width: [0.16 * scale, 0.02 * scale],
      color: [0xfff4c2, o.color ?? 0xff5500],
      opacity: [0.95, 0.0],
      blending: 'additive',
      fog: false,
    });
    tr.active = false;
    streakAnchors.push(node);
    trails.push(tr);
  }

  // Pure TSL expanding shockwave ring
  const uProgress = uniform(1.0);
  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const ringRadius = uProgress.mul(0.92);
  const ringBand = smoothstep(0.0, 0.16, abs(r.sub(ringRadius))).oneMinus();
  const insideMask = smoothstep(0.88, 1.0, r).oneMinus();
  const lifeFade = smoothstep(0.15, 1.0, uProgress).oneMinus();
  const flashCore = smoothstep(0.0, 0.48, r).oneMinus().mul(smoothstep(0.0, 0.35, uProgress).oneMinus());
  const waveAlpha = clamp(ringBand.mul(insideMask).mul(lifeFade).add(flashCore), 0.0, 1.0);
  const waveCol = mix(toColorNode(o.color, 0xff7b1c), vec3(1.0, 0.96, 0.85), clamp(flashCore.mul(1.2), 0.0, 1.0));

  const ringMat = new THREE.MeshBasicNodeMaterial();
  ringMat.transparent = true;
  ringMat.depthWrite = false;
  ringMat.side = THREE.DoubleSide;
  ringMat.blending = THREE.AdditiveBlending;
  ringMat.colorNode = vec4(waveCol.mul(1.8), waveAlpha);

  const ringGeo = new THREE.PlaneGeometry(3.2 * scale, 3.2 * scale);
  const ringMesh = new THREE.Mesh(ringGeo, ringMat);
  ringMesh.rotation.x = -Math.PI * 0.5;
  ringMesh.visible = false;
  group.add(ringMesh);

  let active = false;
  let elapsed = 0;
  const duration = 0.65;
  let disposed = false;

  const origin = new THREE.Vector3();
  const trigger = targetPos => {
    if (disposed) return;
    if (targetPos !== undefined) {
      const tp = toVec3Tuple(targetPos);
      group.position.set(tp[0], tp[1], tp[2]);
      group.updateMatrixWorld(true);
    }
    active = true;
    elapsed = 0;
    uProgress.value = 0.02;
    ringMesh.visible = true;

    group.getWorldPosition(origin);
    sys.emit(flashName, origin, { count: 16 });
    sys.emit(burstName, origin, { count: 32 });
    sys.emit(smokeName, origin, { count: 14 });

    for (let i = 0; i < streakCount; i++) {
      const ang = (i / streakCount) * Math.PI * 2 + randRange(rng, -0.25, 0.25);
      const elev = randRange(rng, 0.35, 0.95);
      const spd = randRange(rng, 4.5, 7.5) * scale;
      const horiz = Math.cos(elev) * spd;
      const i3 = i * 3;
      streakVel[i3] = Math.cos(ang) * horiz;
      streakVel[i3 + 1] = Math.sin(elev) * spd;
      streakVel[i3 + 2] = Math.sin(ang) * horiz;

      const anchor = streakAnchors[i];
      anchor.position.set(0, 0, 0);
      anchor.updateMatrixWorld(true);
      trails[i].clear();
      trails[i].active = true;
    }
  };

  const update = dt => {
    if (disposed || !active || !Number.isFinite(dt) || dt <= 0) return;
    elapsed += dt;
    const t = Math.min(1, elapsed / duration);
    uProgress.value = t;

    for (let i = 0; i < streakCount; i++) {
      const i3 = i * 3;
      streakVel[i3 + 1] -= 9.81 * dt;
      const anchor = streakAnchors[i];
      anchor.position.x += streakVel[i3] * dt;
      anchor.position.y += streakVel[i3 + 1] * dt;
      anchor.position.z += streakVel[i3 + 2] * dt;
      anchor.updateMatrixWorld(true);
    }

    if (t >= 1) {
      active = false;
      ringMesh.visible = false;
      for (let i = 0; i < trails.length; i++) trails[i].active = false;
    }
  };

  const frameHook = o.autoUpdate !== false && typeof engine.onFrame === 'function'
    ? engine.onFrame(dt => update(dt))
    : null;

  const remove = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    frameHook?.remove();
    for (const tr of trails) tr.remove();
    trails.length = 0;
    for (const fx of fxHandles) fx.remove();
    fxHandles.length = 0;
    group.removeFromParent();
    ringGeo.dispose();
    disposeMaterial(ringMat);
  };

  return {
    group,
    trigger,
    update,
    remove,
    dispose: remove,
  };
}

/**
 * Create a jagged seeded procedural lightning bolt ribbon between two points with pure-TSL glow.
 * Preallocates all ribbon buffers so re-jagged pulses and endpoint updates are zero-GC.
 *
 * @param {any} engine
 * @param {{
 *   start?: [number, number, number] | THREE.Vector3,
 *   end?: [number, number, number] | THREE.Vector3,
 *   segments?: number,
 *   width?: number,
 *   jitter?: number,
 *   seed?: number,
 *   flickerRate?: number,
 *   color?: number,
 *   coreColor?: number,
 *   autoUpdate?: boolean,
 * }} [opts]
 */
export function createLightningChain(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const sys = getParticlesSystem(engine, false, 'createLightningChain()');
  const tag = nextTag('lightning');
  const segments = validateAndClampInt(o.segments ?? 16, 4, 64, 'createLightningChain() segments');
  const width = Number.isFinite(o.width) && o.width > 0 ? o.width : 0.18;
  const jitter = Number.isFinite(o.jitter) && o.jitter >= 0 ? o.jitter : 0.35;
  const flickerRate = Number.isFinite(o.flickerRate) && o.flickerRate >= 0 ? o.flickerRate : 14;
  const baseSeed = Number.isFinite(o.seed) ? Math.floor(o.seed) : 1;

  const startPos = new THREE.Vector3(...toVec3Tuple(o.start, [-1.5, 1.5, 0]));
  const endPos = new THREE.Vector3(...toVec3Tuple(o.end, [1.5, 1.5, 0]));

  const count = segments + 1;
  // Dual crossed ribbons (A and B orthogonal) so the bolt stays visible from any camera angle
  const vertsPerRibbon = count * 2;
  const totalVerts = vertsPerRibbon * 2;
  const posArr = new Float32Array(totalVerts * 3);
  const uvArr = new Float32Array(totalVerts * 2);
  const centerArr = new Float32Array(count * 3);

  for (let rib = 0; rib < 2; rib++) {
    const baseV = rib * vertsPerRibbon;
    for (let i = 0; i < count; i++) {
      const u = i / segments;
      const v0 = (baseV + i * 2) * 2;
      uvArr[v0] = u; uvArr[v0 + 1] = 0;
      uvArr[v0 + 2] = u; uvArr[v0 + 3] = 1;
    }
  }

  const indices = new Uint16Array(segments * 6 * 2);
  let ptr = 0;
  for (let rib = 0; rib < 2; rib++) {
    const baseV = rib * vertsPerRibbon;
    for (let i = 0; i < segments; i++) {
      const a = baseV + i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices[ptr++] = a; indices[ptr++] = b; indices[ptr++] = c;
      indices[ptr++] = c; indices[ptr++] = b; indices[ptr++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(posArr, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));

  // Pure TSL electric bolt material (strictly ascending smoothstep)
  const uIntensity = uniform(1.0);
  const vUv = uv();
  const edgeDist = abs(vUv.y.sub(0.5)).mul(2.0);
  const core = smoothstep(0.0, 0.35, edgeDist).oneMinus();
  const halo = smoothstep(0.0, 1.0, edgeDist).oneMinus();
  const endFade = smoothstep(0.0, 0.06, vUv.x).mul(smoothstep(0.94, 1.0, vUv.x).oneMinus());
  const boltAlpha = clamp(halo.mul(0.85).add(core.mul(0.6)).mul(endFade).mul(uIntensity), 0.0, 1.0);
  const boltColor = mix(toColorNode(o.color, 0x3da8ff), toColorNode(o.coreColor, 0xe8f9ff), core);

  const material = new THREE.MeshBasicNodeMaterial();
  material.transparent = true;
  material.depthWrite = false;
  material.side = THREE.DoubleSide;
  material.blending = THREE.AdditiveBlending;
  material.colorNode = vec4(boltColor.mul(1.8), boltAlpha);

  const group = new THREE.Group();
  group.name = tag;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `${tag}:bolt`;
  mesh.frustumCulled = false;
  group.add(mesh);
  engine.scene.add(group);

  // Optional endpoint spark bursts via engine.gfx.particles
  let sparkFx = null;
  const sparkName = `${tag}:spark`;
  if (sys) {
    sparkFx = sys.define(sparkName, {
      max: 32,
      lifetime: [0.15, 0.35],
      speed: [1.5, 4.0],
      direction: [0, 1, 0],
      spread: Math.PI,
      gravity: -6,
      drag: 1.5,
      size: [0.14, 0.03],
      color: [0xe6f8ff, o.color ?? 0x3da8ff],
      opacity: [1.0, 0.0],
      blending: 'additive',
      fog: false,
    });
  }

  let stepCounter = 0;
  let flickerAcc = 0;
  let pulseBoost = 0;
  let disposed = false;

  const rebuildBolt = () => {
    const rng = createRng(baseSeed + stepCounter * 7919);
    const dx = endPos.x - startPos.x;
    const dy = endPos.y - startPos.y;
    const dz = endPos.z - startPos.z;
    const len = Math.max(1e-4, Math.hypot(dx, dy, dz));
    const tx = dx / len;
    const ty = dy / len;
    const tz = dz / len;

    // Build orthonormal basis (sideA, sideB) perpendicular to bolt direction
    const refX = Math.abs(ty) < 0.9 ? 0 : 1;
    const refY = Math.abs(ty) < 0.9 ? 1 : 0;
    const refZ = 0;
    let ax = ty * refZ - tz * refY;
    let ay = tz * refX - tx * refZ;
    let az = tx * refY - ty * refX;
    const aLen = Math.max(1e-6, Math.hypot(ax, ay, az));
    ax /= aLen; ay /= aLen; az /= aLen;
    const bx = ty * az - tz * ay;
    const by = tz * ax - tx * az;
    const bz = tx * ay - ty * ax;

    for (let i = 0; i < count; i++) {
      const t = i / segments;
      const env = Math.sin(t * Math.PI);
      const disp = jitter * env * Math.min(1.5, len * 0.35);
      const offA = i === 0 || i === segments ? 0 : randRange(rng, -disp, disp);
      const offB = i === 0 || i === segments ? 0 : randRange(rng, -disp, disp);
      const i3 = i * 3;
      centerArr[i3] = startPos.x + dx * t + ax * offA + bx * offB;
      centerArr[i3 + 1] = startPos.y + dy * t + ay * offA + by * offB;
      centerArr[i3 + 2] = startPos.z + dz * t + az * offA + bz * offB;
    }

    const hw = width * 0.5;
    for (let rib = 0; rib < 2; rib++) {
      const sx = rib === 0 ? ax : bx;
      const sy = rib === 0 ? ay : by;
      const sz = rib === 0 ? az : bz;
      const baseV = rib * vertsPerRibbon;
      for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        const cx = centerArr[i3];
        const cy = centerArr[i3 + 1];
        const cz = centerArr[i3 + 2];
        const p0 = (baseV + i * 2) * 3;
        const p1 = p0 + 3;
        posArr[p0] = cx - sx * hw;
        posArr[p0 + 1] = cy - sy * hw;
        posArr[p0 + 2] = cz - sz * hw;
        posArr[p1] = cx + sx * hw;
        posArr[p1 + 1] = cy + sy * hw;
        posArr[p1 + 2] = cz + sz * hw;
      }
    }
    posAttr.needsUpdate = true;
  };

  rebuildBolt();

  const setEndpoints = (a, b) => {
    if (disposed) return;
    if (a !== undefined) startPos.set(...toVec3Tuple(a));
    if (b !== undefined) endPos.set(...toVec3Tuple(b));
    rebuildBolt();
  };

  const worldEnd = new THREE.Vector3();
  const pulse = (strength = 1.6) => {
    if (disposed) return;
    stepCounter += 1;
    pulseBoost = Math.max(0.2, Number.isFinite(strength) ? strength : 1.6);
    uIntensity.value = 1.0 + pulseBoost;
    rebuildBolt();
    if (sys && sparkFx) {
      sys.emit(sparkName, mesh.localToWorld(worldEnd.copy(endPos)), { count: 8 });
    }
  };

  const update = dt => {
    if (disposed || !Number.isFinite(dt) || dt <= 0) return;
    if (pulseBoost > 0) {
      pulseBoost = Math.max(0, pulseBoost - dt * 5.0);
    }
    uIntensity.value = 0.85 + pulseBoost;
    if (flickerRate > 0) {
      flickerAcc += dt;
      const stepDur = 1 / flickerRate;
      if (flickerAcc >= stepDur) {
        flickerAcc %= stepDur;
        stepCounter += 1;
        rebuildBolt();
      }
    }
  };

  const frameHook = o.autoUpdate !== false && typeof engine.onFrame === 'function'
    ? engine.onFrame(dt => update(dt))
    : null;

  const remove = () => {
    if (disposed) return;
    disposed = true;
    frameHook?.remove();
    sparkFx?.remove();
    sparkFx = null;
    group.removeFromParent();
    geometry.dispose();
    disposeMaterial(material);
  };

  return {
    group,
    mesh,
    setEndpoints,
    pulse,
    update,
    remove,
    dispose: remove,
  };
}

/**
 * Create a pure-TSL concentric rune ring and pulsing magic circle with optional rising magic motes.
 *
 * @param {any} engine
 * @param {{
 *   position?: [number, number, number] | THREE.Vector3,
 *   radius?: number,
 *   color?: number,
 *   accentColor?: number,
 *   speed?: number,
 *   intensity?: number,
 *   motes?: boolean,
 *   autoUpdate?: boolean,
 * }} [opts]
 */
export function createMagicCircle(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const sys = getParticlesSystem(engine, false, 'createMagicCircle()');
  const tag = nextTag('magic');
  const pos = toVec3Tuple(o.position, [0, 0.04, 0]);
  const radius = Number.isFinite(o.radius) && o.radius > 0 ? o.radius : 1.5;
  const speed = Number.isFinite(o.speed) ? o.speed : 1.2;
  const intensity = Number.isFinite(o.intensity) && o.intensity > 0 ? o.intensity : 1.0;

  const uTime = uniform(0);
  const uIntensity = uniform(intensity);
  const uPrimary = uniform(new THREE.Color(o.color ?? 0x4de6ff));
  const uAccent = uniform(new THREE.Color(o.accentColor ?? 0xb86bff));

  const p = uv().sub(0.5).mul(2.0);
  const r = length(p);
  const ang = atan(p.y, p.x);

  const outerRing = smoothstep(0.0, 0.055, abs(r.sub(0.86))).oneMinus();
  const midRing = smoothstep(0.0, 0.035, abs(r.sub(0.62))).oneMinus();
  const innerRing = smoothstep(0.0, 0.03, abs(r.sub(0.36))).oneMinus();

  const runeBand = smoothstep(0.64, 0.68, r).mul(smoothstep(0.80, 0.84, r).oneMinus());
  const runeWave = sin(ang.mul(16.0).add(uTime.mul(speed * 1.4)));
  const runeMarks = runeBand.mul(smoothstep(-0.1, 0.25, runeWave));

  // Inscribed 6-point hexagram-like harmonic ring
  const starWave = cos(ang.mul(6.0).sub(uTime.mul(speed * 0.7))).mul(0.11).add(0.49);
  const starLine = smoothstep(0.0, 0.04, abs(r.sub(starWave))).oneMinus();

  const radialGlow = smoothstep(0.0, 0.96, r).oneMinus().mul(0.28);
  const pulse = float(0.85).add(sin(uTime.mul(speed * 2.5)).mul(0.15));
  const mask = clamp(
    outerRing.add(midRing.mul(0.9)).add(innerRing.mul(0.85)).add(runeMarks.mul(0.9)).add(starLine.mul(0.8)).add(radialGlow),
    0.0,
    1.0,
  ).mul(smoothstep(0.95, 1.0, r).oneMinus());

  const col = mix(uPrimary, uAccent, smoothstep(0.3, 0.85, r));
  const alpha = clamp(mask.mul(pulse).mul(uIntensity), 0.0, 1.0);

  const material = new THREE.MeshBasicNodeMaterial();
  material.transparent = true;
  material.depthWrite = false;
  material.side = THREE.DoubleSide;
  material.blending = THREE.AdditiveBlending;
  material.colorNode = vec4(col.mul(1.6), alpha);

  const geometry = new THREE.PlaneGeometry(radius * 2, radius * 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.x = -Math.PI * 0.5;
  mesh.name = `${tag}:disc`;

  const group = new THREE.Group();
  group.name = tag;
  group.position.set(pos[0], pos[1], pos[2]);
  group.add(mesh);
  engine.scene.add(group);
  group.updateMatrixWorld(true);

  let moteFx = null;
  let moteEmitter = null;
  if (sys && o.motes !== false) {
    const moteName = `${tag}:motes`;
    moteFx = sys.define(moteName, {
      max: 36,
      lifetime: [0.8, 1.5],
      rate: 12,
      speed: [0.4, 0.9],
      direction: [0, 1, 0],
      spread: 0.25,
      area: [radius * 0.75, 0.05, radius * 0.75],
      gravity: 0.35,
      drag: 0.4,
      size: [0.12, 0.04],
      color: [o.color ?? 0x4de6ff, o.accentColor ?? 0xb86bff],
      opacity: [0.0, 0.9, 0.0],
      blending: 'additive',
      fog: false,
    });
    moteEmitter = sys.attach(moteName, group);
    sys.emit(moteName, group.position, { count: 8 });
  }

  let disposed = false;
  const update = dt => {
    if (disposed || !Number.isFinite(dt)) return;
    uTime.value += Math.max(0, dt);
  };

  const frameHook = o.autoUpdate !== false && typeof engine.onFrame === 'function'
    ? engine.onFrame(dt => update(dt))
    : null;

  const remove = () => {
    if (disposed) return;
    disposed = true;
    frameHook?.remove();
    moteEmitter?.remove();
    moteEmitter = null;
    moteFx?.remove();
    moteFx = null;
    group.removeFromParent();
    geometry.dispose();
    disposeMaterial(material);
  };

  return {
    group,
    mesh,
    update,
    setRadius(rVal) {
      if (Number.isFinite(rVal) && rVal > 0) {
        const s = rVal / radius;
        mesh.scale.set(s, s, s);
      }
    },
    setColor(hex) {
      uPrimary.value.set(hex);
    },
    setIntensity(v) {
      if (Number.isFinite(v) && v >= 0) uIntensity.value = v;
    },
    remove,
    dispose: remove,
  };
}

/**
 * Create a pure-TSL Fresnel energy shield dome with triggerable directional impact ripple waves.
 *
 * @param {any} engine
 * @param {{
 *   position?: [number, number, number] | THREE.Vector3,
 *   radius?: number,
 *   color?: number,
 *   hitColor?: number,
 *   rimPower?: number,
 *   baseOpacity?: number,
 *   autoUpdate?: boolean,
 * }} [opts]
 */
export function createShieldImpact(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const sys = getParticlesSystem(engine, false, 'createShieldImpact()');
  const tag = nextTag('shield');
  const pos = toVec3Tuple(o.position, [0, 1.0, 0]);
  const radius = Number.isFinite(o.radius) && o.radius > 0 ? o.radius : 1.25;
  const rimPower = Number.isFinite(o.rimPower) && o.rimPower > 0 ? o.rimPower : 2.4;
  const baseOpacity = Number.isFinite(o.baseOpacity) ? clampNum(o.baseOpacity, 0, 1) : 0.42;

  const uTime = uniform(0);
  const uHitDir = uniform(new THREE.Vector3(0, 0, 1));
  const uHitProgress = uniform(1.0);
  const uHitStrength = uniform(0.0);

  const ndotv = clamp(abs(dot(normalize(normalView), normalize(positionViewDirection))), 0.0, 1.0);
  const fresnel = pow(ndotv.oneMinus(), float(rimPower));

  const localDir = normalize(positionLocal);
  const lattice = sin(localDir.x.mul(18.0)).mul(sin(localDir.y.mul(18.0))).mul(sin(localDir.z.mul(18.0)));
  const gridAccent = smoothstep(0.2, 0.85, abs(lattice)).mul(0.22);

  // Expanding angular ripple from impact direction (strictly ascending smoothstep)
  const angularDist = clamp(float(1.0).sub(dot(localDir, normalize(uHitDir))), 0.0, 2.0);
  const waveCenter = uHitProgress.mul(1.85);
  const rippleRing = smoothstep(0.0, 0.24, abs(angularDist.sub(waveCenter))).oneMinus();
  const rippleFade = smoothstep(0.2, 1.0, uHitProgress).oneMinus();
  const impactSpot = smoothstep(0.0, 0.36, angularDist).oneMinus().mul(smoothstep(0.0, 0.42, uHitProgress).oneMinus());
  const hitGlow = clamp(rippleRing.mul(rippleFade).add(impactSpot).mul(uHitStrength), 0.0, 1.5);

  const basePulse = float(0.9).add(sin(uTime.mul(3.0)).mul(0.1));
  const shieldCol = mix(toColorNode(o.color, 0x2ec8ff), toColorNode(o.hitColor, 0xe8fbff), clamp(hitGlow, 0.0, 1.0));
  const alpha = clamp(
    fresnel.mul(0.75).add(gridAccent).add(float(baseOpacity * 0.35)).mul(basePulse).add(hitGlow.mul(0.85)),
    0.0,
    1.0,
  );

  const material = new THREE.MeshBasicNodeMaterial();
  material.transparent = true;
  material.depthWrite = false;
  material.side = THREE.DoubleSide;
  material.blending = THREE.AdditiveBlending;
  material.colorNode = vec4(shieldCol.mul(float(1.25).add(hitGlow.mul(0.9))), alpha);

  const geometry = new THREE.SphereGeometry(radius, 32, 24);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `${tag}:dome`;

  const group = new THREE.Group();
  group.name = tag;
  group.position.set(pos[0], pos[1], pos[2]);
  group.add(mesh);
  engine.scene.add(group);
  group.updateMatrixWorld(true);

  let hitSparkFx = null;
  const hitSparkName = `${tag}:hit`;
  if (sys) {
    hitSparkFx = sys.define(hitSparkName, {
      max: 32,
      lifetime: [0.2, 0.45],
      speed: [1.5, 4.0],
      direction: [0, 1, 0],
      spread: Math.PI * 0.7,
      gravity: -4,
      drag: 1.4,
      size: [0.16, 0.04],
      color: [o.hitColor ?? 0xe8fbff, o.color ?? 0x2ec8ff],
      opacity: [1.0, 0.0],
      blending: 'additive',
      fog: false,
    });
  }

  let hitActive = false;
  const hitDuration = 0.75;
  let disposed = false;
  const _worldHitPos = new THREE.Vector3();

  const triggerHit = (localDirInput = [0, 0, 1], strength = 1.0) => {
    if (disposed) return;
    const d = toVec3Tuple(localDirInput, [0, 0, 1]);
    uHitDir.value.set(d[0], d[1], d[2]);
    if (uHitDir.value.lengthSq() < 1e-6) uHitDir.value.set(0, 0, 1);
    uHitDir.value.normalize();
    uHitProgress.value = 0.02;
    uHitStrength.value = Math.max(0.1, Number.isFinite(strength) ? strength : 1.0);
    hitActive = true;

    if (sys && hitSparkFx) {
      mesh.localToWorld(_worldHitPos.copy(uHitDir.value).multiplyScalar(radius));
      sys.emit(hitSparkName, _worldHitPos, { count: 10 });
    }
  };

  const update = dt => {
    if (disposed || !Number.isFinite(dt) || dt <= 0) return;
    uTime.value += dt;
    if (hitActive) {
      uHitProgress.value = Math.min(1.0, uHitProgress.value + dt / hitDuration);
      if (uHitProgress.value >= 1.0) {
        hitActive = false;
        uHitStrength.value = 0.0;
      }
    }
  };

  const frameHook = o.autoUpdate !== false && typeof engine.onFrame === 'function'
    ? engine.onFrame(dt => update(dt))
    : null;

  const remove = () => {
    if (disposed) return;
    disposed = true;
    frameHook?.remove();
    hitSparkFx?.remove();
    hitSparkFx = null;
    group.removeFromParent();
    geometry.dispose();
    disposeMaterial(material);
  };

  return {
    group,
    mesh,
    triggerHit,
    update,
    remove,
    dispose: remove,
  };
}

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}
