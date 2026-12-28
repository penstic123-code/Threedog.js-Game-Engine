#!/usr/bin/env node
// 森林山谷：程序生成的河谷（河、两侧山坡、草坡、阔叶林），可走动。
//   WASD 走，Shift 跑，Space 跳，按住鼠标拖动转头，F 切换飞行（Space 升 / C 降），Esc 退出
//   node examples/forest/main.js [--quality low|medium|high] [--headless --frames 30 --shot out/forest.png] [--cam x,y,z,yawDeg,pitchDeg] [--startup]
import '../../src/register.js';

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const headless = args.includes('--headless');
const frames = opt('--frames') !== null ? Number(opt('--frames')) : null;
const shot = opt('--shot');
const quality = opt('--quality');
const camOpt = opt('--cam')?.split(',').map(Number);

const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');
const { runFrames, untilDisposed } = await import('../../src/scripted.js');
const { sky } = await import('@threedog/kits/open-world');

// ---------- 确定性噪声 ----------
const hash = (x, y) => { let h = (x * 374761393 + y * 668265263) | 0; h = (h ^ (h >>> 13)) * 1274126177 | 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
const sm = t => t * t * (3 - 2 * t);
const vnoise = (x, y) => {
  const xi = Math.floor(x), yi = Math.floor(y), fx = sm(x - xi), fy = sm(y - yi);
  const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
};
const fbm = (x, y, o = 5) => { let s = 0, a = 0.5, f = 1; for (let i = 0; i < o; i++) { s += a * vnoise(x * f, y * f); a *= 0.5; f *= 2.03; } return s; };
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

// ---------- 地形：沿 z 的河谷，河在中线，东坡（x>河）是草坡 ----------
const SIZE = 900, HALF = SIZE / 2, N = 512;
const riverX = z => 38 * Math.sin(z / 170) + 16 * Math.sin(z / 61 + 1.3);
const meadowMask = (x, z) => { const m = fbm(x / 140 + 7, z / 140 - 3, 3); return sm(Math.min(1, Math.max(0, (m - 0.46) / 0.14))); };
function height(x, z) {
  const dx = x - riverX(z), d = Math.abs(dx);
  const side = dx > 0 ? 1.15 : 0.9;
  const slope = Math.pow(Math.min(1, d / 330), 1.35) * 150 * side;
  const rough = (fbm(x / 90, z / 90, 5) - 0.5) * 26 * Math.min(1, d / 60 + 0.12) + (fbm(x / 12, z / 12, 3) - 0.5) * 1.6;
  let h = 1.6 + slope + rough;
  const bank = 1 - sm(Math.min(1, Math.max(0, (d - 5) / 11)));
  h = h * (1 - bank) + (-1.5 + d * 0.12) * bank + (h > 0 ? 0 : 0);
  return h;
}
const normalAt = (x, z) => { const e = 1.2; return new THREE.Vector3(height(x - e, z) - height(x + e, z), 2 * e, height(x, z - e) - height(x, z + e)).normalize(); };

// --nosky brings its own sun and fill light; the sky path uses the engine's placeholder sun, which the sky module aims
const nosky = args.includes('--nosky');
const engine = createEngine({ title: '森林山谷', name: 'forest', width: 1600, height: 900, headless, lights: !nosky, ...(quality ? { quality } : {}) });
engine.renderer.shadowMap.enabled = true;
engine.scene.background = null;

// ---------- 地面网格 + 顶点色 ----------
{
  const g = new THREE.PlaneGeometry(SIZE, SIZE, N, N); g.rotateX(-Math.PI / 2);
  const p = g.attributes.position, col = new Float32Array(p.count * 3), c = new THREE.Color();
  const grass = new THREE.Color(0x6fae2c), grass2 = new THREE.Color(0x8cc63a), floor = new THREE.Color(0x3a4a22), rock = new THREE.Color(0x8a8576), gravel = new THREE.Color(0x7d7260), soil = new THREE.Color(0x6b4f33);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i), h = height(x, z); p.setY(i, h);
    const n = normalAt(x, z), steep = 1 - n.y, d = Math.abs(x - riverX(z)), mm = meadowMask(x, z) * (x > riverX(z) ? 1 : 0.15) * (d > 20 ? 1 : 0);
    c.copy(floor).lerp(grass, 0.35 + 0.4 * fbm(x / 5, z / 5, 2));
    c.lerp(grass2, mm * (0.6 + 0.4 * vnoise(x / 3, z / 3)));
    if (mm > 0.5) c.lerp(grass, 0); else c.multiplyScalar(0.75);
    c.lerp(rock, Math.min(1, Math.max(0, (steep - 0.28) / 0.2)) * (0.5 + fbm(x / 7, z / 7, 2)));
    c.lerp(gravel, 1 - sm(Math.min(1, Math.max(0, (d - 6) / 10))));
    if (h < 0.1) c.lerp(soil, 0.6);
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.computeVertexNormals();
  // 细节贴图：草地 / 落叶的高频明暗（平铺）
  const T = 256, tex = new Uint8Array(T * T * 4);
  for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
    const v = 0.6 + 0.55 * (fbm(x / 6, y / 6, 3) - 0.5) + 0.25 * (hash(x, y) - 0.5);
    const k = Math.max(0, Math.min(255, Math.round(v * 255))); tex.set([k, k, k, 255], (y * T + x) * 4);
  }
  const dt = new THREE.DataTexture(tex, T, T); dt.wrapS = dt.wrapT = THREE.RepeatWrapping; dt.colorSpace = THREE.NoColorSpace;
  dt.magFilter = THREE.LinearFilter; dt.minFilter = THREE.LinearMipmapLinearFilter; dt.generateMipmaps = true; dt.anisotropy = 8; dt.needsUpdate = true;
  const uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 420, uv.getY(i) * 420);
  const ground = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, map: dt, roughness: 0.95, metalness: 0 }));
  ground.receiveShadow = true; ground.castShadow = true; ground.name = 'ground';
  engine.scene.add(ground);
}

// ---------- 河 ----------
{
  const w = new THREE.Mesh(new THREE.PlaneGeometry(SIZE, SIZE, 1, 1).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0x1d3a4a, roughness: 0.04, metalness: 0.0, transparent: true, opacity: 0.88 }));
  w.position.y = -0.15; w.name = 'river'; engine.scene.add(w);
}

const { mergeGeometries, mergeVertices } = await import('three/examples/jsm/utils/BufferGeometryUtils.js');
// ---------- 树：阔叶（球团树冠）和针叶（锥）两种，各 3 个变体，实例化 ----------
function noisy(geo, amp, scale, seedOff) {
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i), n = (fbm(x * scale + seedOff, y * scale + z * scale * 0.7, 3) - 0.5) * 2 * amp;
    const l = Math.hypot(x, y, z) || 1; p.setXYZ(i, x + x / l * n, y + y / l * n * 0.7, z + z / l * n);
  }
  geo.deleteAttribute('normal'); geo.deleteAttribute('uv'); geo = mergeVertices(geo, 1e-3); geo.computeVertexNormals(); return geo;
}
function paint(geo, color, jitter) {
  const p = geo.attributes.position, a = new Float32Array(p.count * 3), c = new THREE.Color();
  let ymin = 1e9, ymax = -1e9; for (let i = 0; i < p.count; i++) { ymin = Math.min(ymin, p.getY(i)); ymax = Math.max(ymax, p.getY(i)); }
  for (let i = 0; i < p.count; i++) {
    const t = (p.getY(i) - ymin) / (ymax - ymin + 1e-6), v = 0.75 + 0.5 * t + (hash(Math.round(p.getX(i) * 50), Math.round(p.getZ(i) * 50 + p.getY(i) * 31)) - 0.5) * jitter;
    c.copy(color).multiplyScalar(v); a.set([c.r, c.g, c.b], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3)); return geo;
}
function broadleaf(v) {
  const parts = [];
  const trunkH = 4 + v * 1.5;
  parts.push(paint(new THREE.CylinderGeometry(0.22, 0.4, trunkH, 7, 3).translate(0, trunkH / 2, 0), new THREE.Color(0x4a3a2a), 0.2));
  const blobs = 6 + v;
  for (let i = 0; i < blobs; i++) {
    const a = rnd() * 6.283, r = Math.sqrt(rnd()) * 2.6, y = trunkH + 0.5 + rnd() * 6.5 * (1 - r / 4);
    const s = 1.7 + rnd() * 1.5 - r * 0.15;
    const b = new THREE.IcosahedronGeometry(1, 3); b.scale(s * 1.1, s * 0.85, s * 1.1); b.translate(Math.cos(a) * r, y, Math.sin(a) * r);
    parts.push(paint(noisy(b, 0.35, 1.4, i * 3.1 + v * 17), new THREE.Color().setHSL(0.26 + rnd() * 0.05, 0.6, 0.11 + rnd() * 0.05), 0.5));
  }
  return mergeGeometries(parts.map(g => { const h = g.index ? g.toNonIndexed() : g; h.deleteAttribute("uv"); return h; }));
}
function conifer(v) {
  const parts = [], H = 11 + v * 3;
  parts.push(paint(new THREE.CylinderGeometry(0.15, 0.35, H * 0.4, 6, 2).translate(0, H * 0.2, 0), new THREE.Color(0x4a3a2a), 0.2));
  for (let i = 0; i < 6; i++) {
    const t = i / 6, r = (1 - t) * 3.2 + 0.4, h = 3.4, y = H * 0.18 + t * H * 0.78;
    const c = new THREE.ConeGeometry(r, h, 8, 1, true); c.translate(0, y + h / 2, 0);
    parts.push(paint(noisy(c, 0.3, 1.1, i * 5.3 + v * 11), new THREE.Color(0x1f4a24), 0.5));
  }
  return mergeGeometries(parts.map(g => { const h = g.index ? g.toNonIndexed() : g; h.deleteAttribute("uv"); return h; }));
}
const leafMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
const kinds = [...[0, 1, 2].map(v => ({ geo: broadleaf(v), w: 1 })), ...[0, 1].map(v => ({ geo: conifer(v), w: 0.18 }))];
const lists = kinds.map(() => []);
const colliders = new Map(), CELL = 8;
const addCol = (x, z, r) => { const k = Math.floor(x / CELL) + ',' + Math.floor(z / CELL); (colliders.get(k) ?? colliders.set(k, []).get(k)).push([x, z, r]); };
{
  const wsum = kinds.reduce((s, k) => s + k.w, 0);
  const forestDensity = (x, z) => {
    const d = Math.abs(x - riverX(z)), n = fbm(x / 60 + 40, z / 60, 3);
    const mm = x > riverX(z) ? meadowMask(x, z) : 0.1 * meadowMask(x, z);
    const steep = 1 - normalAt(x, z).y;
    return (d < 10 ? 0 : 1) * (1 - mm) * (steep > 0.6 ? 0 : 1) * (0.55 + n * 0.6);
  };
  let count = 0;
  for (let tries = 0; tries < 90000 && count < 9000; tries++) {
    const x = (rnd() - 0.5) * SIZE * 0.97, z = (rnd() - 0.5) * SIZE * 0.97;
    if (rnd() > forestDensity(x, z) * 0.9) continue;
    const h = height(x, z); if (h < 0.3) continue;
    let pick = rnd() * wsum, ki = 0; for (; ki < kinds.length - 1; ki++) { pick -= kinds[ki].w; if (pick < 0) break; }
    const hi = h > 90 ? 0.5 : 1; if (ki >= 3 && h < 25) ki = Math.floor(rnd() * 3);
    const s = (0.75 + rnd() * 0.7) * hi, m = new THREE.Matrix4().compose(new THREE.Vector3(x, h - 0.3, z),
      new THREE.Quaternion().setFromEuler(new THREE.Euler((rnd() - 0.5) * 0.08, rnd() * 6.283, (rnd() - 0.5) * 0.08)), new THREE.Vector3(s, s * (0.9 + rnd() * 0.3), s));
    lists[ki].push(m); addCol(x, z, 0.5 * s); count++;
  }
  // 草坡上零星孤树
  for (let i = 0; i < 70; i++) {
    const x = riverX(0) + 40 + rnd() * 300, z = (rnd() - 0.5) * SIZE * 0.9; if (meadowMask(x, z) < 0.6 || Math.abs(x - riverX(z)) < 25) continue;
    const h = height(x, z), s = 0.5 + rnd() * 0.5, m = new THREE.Matrix4().compose(new THREE.Vector3(x, h - 0.2, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rnd() * 6.283, 0)), new THREE.Vector3(s, s, s));
    lists[Math.floor(rnd() * 3)].push(m); addCol(x, z, 0.4 * s);
  }
  kinds.forEach((k, i) => {
    const mesh = new THREE.InstancedMesh(k.geo, leafMat, Math.max(1, lists[i].length)); mesh.count = lists[i].length;
    lists[i].forEach((m, j) => mesh.setMatrixAt(j, m)); mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false; mesh.name = 'trees' + i;
    engine.scene.add(mesh);
  });
  console.log('[forest] trees', lists.map(l => l.length));
}

// ---------- 河岸石头（实例化） ----------
{
  const rg = noisy(new THREE.IcosahedronGeometry(1, 1), 0.25, 1.5, 3); const ms = [];
  for (let i = 0; i < 1800; i++) {
    const z = (rnd() - 0.5) * SIZE * 0.95, x = riverX(z) + (rnd() - 0.5) * 30, h = height(x, z); if (h < -1.2) continue;
    const s = 0.2 + Math.pow(rnd(), 3) * 1.6;
    ms.push(new THREE.Matrix4().compose(new THREE.Vector3(x, h + s * 0.15, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rnd() * 3, rnd() * 3, rnd() * 3)), new THREE.Vector3(s * 1.3, s * 0.7, s)));
  }
  const rm = new THREE.InstancedMesh(rg, new THREE.MeshStandardMaterial({ color: 0x8a867a, roughness: 0.9 }), ms.length);
  ms.forEach((m, i) => rm.setMatrixAt(i, m)); rm.castShadow = rm.receiveShadow = true; rm.frustumCulled = false; engine.scene.add(rm);
}

// ---------- 草丛（玩家周围一圈实例化的十字片，随玩家平移重排） ----------
const GR_N = 25000, GR_R = 48;
const grassGeo = (() => {
  const blade = (rot) => { const g = new THREE.PlaneGeometry(0.5, 0.7, 1, 2); g.translate(0, 0.35, 0); g.rotateY(rot);
    const p = g.attributes.position; for (let i = 0; i < p.count; i++) { const t = p.getY(i) / 0.7; p.setX(i, p.getX(i) * (1 - t * 0.85)); } return g; };
  const g = mergeGeometries([blade(0), blade(1.05), blade(2.1)]);
  const p = g.attributes.position, a = new Float32Array(p.count * 3); for (let i = 0; i < p.count; i++) { const t = p.getY(i) / 0.7; a.set([0.2 + 0.2 * t, 0.38 + 0.25 * t, 0.07 + 0.08 * t], i * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3)); g.computeVertexNormals(); return g;
})();
const grass = new THREE.InstancedMesh(grassGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide }), GR_N);
grass.frustumCulled = false; grass.receiveShadow = true; grass.name = 'grass'; engine.scene.add(grass);
let grassKey = '';
function refreshGrass(px, pz) {
  const gx = Math.round(px / 8), gz = Math.round(pz / 8), key = gx + ',' + gz; if (key === grassKey) return; grassKey = key;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), v = new THREE.Vector3(), s = new THREE.Vector3(); let n = 0;
  for (let i = 0; i < GR_N * 2 && n < GR_N; i++) {
    const a = hash(i, 91 + 0) * 6.283, r = Math.sqrt(hash(i, 17)) * GR_R, x = gx * 8 + Math.cos(a) * r, z = gz * 8 + Math.sin(a) * r;
    const d = Math.abs(x - riverX(z)); if (d < 6) continue;
    const mm = x > riverX(z) ? meadowMask(x, z) : 0.2; const dens = 0.25 + 0.75 * mm; if (hash(i, 5) > dens) continue;
    const h = height(x, z); if (h < 0.2 || normalAt(x, z).y < 0.75) continue;
    const sc = (0.7 + hash(i, 3) * 1.1) * (mm > 0.4 ? 1.2 : 0.8); e.set(0, hash(i, 8) * 6.28, 0); q.setFromEuler(e);
    m.compose(v.set(x, h - 0.03, z), q, s.set(sc, sc * (0.8 + hash(i, 9) * 0.6), sc)); grass.setMatrixAt(n++, m);
  }
  grass.count = n; grass.instanceMatrix.needsUpdate = true;
}

// ---------- 天空、光、雾 ----------
if (nosky) {
  engine.scene.background = new THREE.Color(0x7fb2e8);
  const sun = new THREE.DirectionalLight(0xfff0d8, 3.2); sun.position.set(200, 300, 120); sun.castShadow = true;
  engine.scene.add(sun, new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1.2));
} else {
  engine.use(sky({ time: 0.42 }));
}

// ---------- 玩家 ----------
engine.input.bind({ jump: ['Space'], run: ['ShiftLeft'], fly: ['KeyF'], down: ['KeyC'] });
const P = { x: riverX(-200) + 14, z: -200, y: 0, vy: 0, yaw: Math.PI * 0.9, pitch: -0.1, fly: false };
P.y = height(P.x, P.z);
if (camOpt) { P.x = camOpt[0]; P.y = camOpt[1]; P.z = camOpt[2]; P.yaw = camOpt[3] * Math.PI / 180; P.pitch = camOpt[4] * Math.PI / 180; P.fly = true; }
const EYE = 1.7;
function blocked(x, z) {
  const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const [tx, tz, r] of colliders.get((cx + i) + ',' + (cz + j)) ?? []) if ((x - tx) ** 2 + (z - tz) ** 2 < (r + 0.35) ** 2) return true;
  return false;
}
engine.camera.near = 0.1; engine.camera.far = 2500; engine.camera.fov = 70; engine.camera.updateProjectionMatrix();
const clampXZ = v => Math.max(-HALF + 5, Math.min(HALF - 5, v));
const place = () => { const c = engine.camera; c.position.set(P.x, P.y + (P.fly ? 0 : EYE), P.z); c.rotation.order = 'YXZ'; c.rotation.set(P.pitch, P.yaw, 0); c.updateMatrixWorld(true); engine.view.focus.set(P.x, P.y, P.z); };
place();
engine.onFrame(() => {
  const now = performance.now(), dt = Math.min(0.05, (now - (globalThis.__t ?? now - 16)) / 1000); globalThis.__t = now; const inp = engine.input, L = inp.look;
  if (L && Number.isFinite(L.dx) && Number.isFinite(L.dy)) { P.yaw -= L.dx * 0.0025; P.pitch = Math.max(-1.45, Math.min(1.45, P.pitch - L.dy * 0.0025)); L.dx = 0; L.dy = 0; }
  if (inp.justPressed?.has('KeyF')) P.fly = !P.fly;
  const ax = { x: inp.axis?.x || 0, y: inp.axis?.y || 0 }, sp = (P.fly ? 40 : 1) * (inp.pressedRaw?.('run') || inp.down?.('run') ? 8 : 3.6);
  const fx = -Math.sin(P.yaw), fz = -Math.cos(P.yaw), rx = Math.cos(P.yaw), rz = -Math.sin(P.yaw);
  let mx = (fx * ax.y + rx * ax.x) * sp * dt, mz = (fz * ax.y + rz * ax.x) * sp * dt;
  if (P.fly) {
    P.x = clampXZ(P.x + mx * Math.cos(P.pitch)); P.z = clampXZ(P.z + mz * Math.cos(P.pitch)); P.y += ax.y * Math.sin(P.pitch) * sp * dt;
    if (inp.down?.('jump')) P.y += sp * dt * 0.5; if (inp.down?.('down')) P.y -= sp * dt * 0.5;
    P.y = Math.max(P.y, height(P.x, P.z) + 1);
  } else {
    const nx = clampXZ(P.x + mx), nz = clampXZ(P.z + mz);
    if (!blocked(nx, P.z)) P.x = nx; if (!blocked(P.x, nz)) P.z = nz;
    const g = Math.max(height(P.x, P.z), -0.6);   // 河底太深就当在河里蹚
    if (P.y <= g + 0.01 && P.vy <= 0) { P.y = g; P.vy = 0; if (inp.pressed?.('jump')) P.vy = 5; } else { P.vy -= 14 * dt; P.y = Math.max(g, P.y + P.vy * dt); }
  }
  const c = engine.camera; c.position.set(P.x, P.y + (P.fly ? 0 : EYE), P.z); c.rotation.order = 'YXZ'; c.rotation.set(P.pitch, P.yaw, 0); engine.view.focus.set(P.x, P.y, P.z);
  refreshGrass(P.x, P.z);
});

engine.onFrame(() => { if (engine.input.pressedRaw?.('cancel')) engine.dispose?.(); });
await engine.start();
refreshGrass(P.x, P.z);
// --startup: the startup timing as one JSON line (engine.dev.startup: phases, initParts, compile), for cold-start measurements
if (args.includes('--startup')) console.log('[startup]', JSON.stringify(engine.dev.startup));
if (args.includes('--debug')) { const c=engine.camera; console.log('[dbg] cam',c.position.toArray().map(v=>+v.toFixed(1)),'far',c.far,'scene children',engine.scene.children.map(o=>o.name||o.type).join(','),'camInScene',engine.camera===engine.scene.camera); try{console.log('[dbg] info',JSON.stringify(engine.renderer.info.render));}catch(e){} try{console.log('[dbg] quality',JSON.stringify(engine.describe().quality?.tier??engine.describe().quality).slice(0,300));}catch(e){console.log(e.message)} }
if (args.includes('--debug')) { const L=engine.gfx.lights.sun; console.log('[dbg] sun',L.castShadow,L.intensity,L.position.toArray().map(v=>+v.toFixed(1)),'target',L.target.position.toArray().map(v=>+v.toFixed(1)),'parent',!!L.parent); console.log('[dbg] owned',JSON.stringify(engine.describe().owned)?.slice(0,500)); console.log('[dbg] shadows',JSON.stringify(engine.describe().shadows)?.slice(0,600)); }
if (frames !== null) await runFrames(engine, frames, { shot });
else await untilDisposed(engine);
if (engine.phase !== "disposed") await engine.dispose();
process.exit(0);
