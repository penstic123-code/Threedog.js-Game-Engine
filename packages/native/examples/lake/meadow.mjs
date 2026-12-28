// All distances are metres. The same bank profile anchors the shore, plants and stones.
export function meadow(T, scene) {
  let seed = 81473;
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const between = (a, b) => a + rand() * (b - a);
  const { sin, cos, abs, max, min, exp, PI } = Math;
  const tau = PI * 2;
  const smooth = x => { const t = min(1, max(0, x)); return t * t * (3 - 2 * t); };
  const colors = new Map();
  function color(code) {
    if (!colors.has(code)) colors.set(code, new T.Color(code));
    return colors.get(code);
  }
  const mix = (a, b, k) => color(a).clone().lerp(color(b), k);
  const shore = x => {
    const d = max(0, abs(x) - 4);
    return -16.2 - 1.86 * d * d / (12 + d) + 0.27 * sin(x * 0.82) + 0.17 * sin(x * 1.76);
  };
  const path = z => 0.72 * sin((-z - 6.5) * 0.53) + 0.19 * max(0, -z - 7);
  const patch = (x, z) => 0.48 + 0.22 * sin(0.54 * x + 0.31 * z) + 0.17 * cos(0.92 * z - 0.44 * x)
    + 0.09 * sin(2.1 * x + 1.65 * z) + 0.036 * cos(5.7 * z - 3.5 * x);
  function elevation(x, z) {
    const d = z - shore(x);
    const open = smooth(max(abs(x) - 5.1, -z - 6.5, z - 3.8) / 3.6);
    const ridge = smooth((abs(x) - 11) / 12) * (0.8 + 0.18 * sin(x * 0.21 + z * 0.19));
    const rise = ridge * min(max(d, 0) * 0.33, 9 + 3 * cos(x * 0.1));
    return -1 + 0.65 * smooth(d / 3.7) + min(0, d) * 0.48 + rise
      + open * smooth(d / 1.8) * (0.34 * (patch(x * 0.43, z * 0.51) - 0.5) + 0.052 * sin(x * 1.8 + z * 0.7));
  }

  // One draw per surface family. Spatially coherent wind uses a per-vertex distance from the root.
  function batch(name, moving = false) {
    const pos = [], rgb = [], faces = [], weights = [];
    function vertex(x, y, z, c, weight = 0) {
      pos.push(x, y, z);
      rgb.push(c.r, c.g, c.b);
      if (moving) weights.push(weight);
      return pos.length / 3 - 1;
    }
    function join(first, second, n) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        faces.push(first + i, second + i, first + j, first + j, second + i, second + j);
      }
    }
    function place(material, cast = true) {
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new T.Float32BufferAttribute(rgb, 3));
      if (moving) g.setAttribute('sway', new T.Float32BufferAttribute(weights, 1));
      g.setIndex(faces);
      g.computeVertexNormals();
      const object = new T.Mesh(g, material);
      object.name = name;
      object.receiveShadow = true;
      object.castShadow = cast;
      scene.add(object);
      return g;
    }
    return { vertex, join, faces, place };
  }
  const earth = batch('Lake | grassland and beaches'), stone = batch('Lake | granite and path');
  const wood = batch('Lake | bark'), leaves = batch('Lake | spruce and autumn crowns', true);
  const herbs = batch('Lake | grasses and wildflowers', true);
  const groundTint = (x, z) => {
    const distance = z - shore(x);
    const trail = (1 - smooth((abs(x - path(z)) - 0.43) / 0.55)) * smooth(-z - 5.9);
    const c = mix(0x536540, 0x9c9c58, patch(x, z));
    c.lerp(color(0xb29b76), trail * 0.85).lerp(color(0x948370), 1 - smooth((distance - 0.28) / 1.85));
    return c.multiplyScalar(0.68 + 0.32 * smooth((distance + 0.13) / 0.7));
  };
  // Keep the full grid near the house. Beyond the cove, spend rows on the waterline and the ridge.
  const xs = [];
  for (let i = -117; i <= 117; i++) xs.push(Math.sign(i) * (abs(i) <= 54 ? abs(i) / 3 : 18 + (abs(i) - 54) * 1.58));
  const depths = [-4, -2, -1, -0.58, -0.26, 0, 0.24, 0.56, 0.94, 1.4, 1.9, 2.5, 3.2];
  for (let i = 1; i <= 57; i++) depths.push(3.2 + 0.43 * i);
  for (let i = 1; i <= 13; i++) depths.push(27.71 + 3 * i + 0.25 * i * i);
  for (const [i, d] of depths.entries()) for (const [j, x] of xs.entries()) {
    const z = shore(x) + d;
    const k = earth.vertex(x, elevation(x, z), z, groundTint(x, z));
    if (i && j) earth.faces.push(k - xs.length - 1, k - 1, k, k - xs.length - 1, k, k - xs.length);
  }

  // Tileable mineral grain, also used at a coarser scale for the turf. Linear values modulate albedo.
  function grain(scale) {
    const size = 192, data = new Uint8Array(size * size * 4);
    const fields = [5, 13, 29, 63, 132].map(n => {
      const dots = Float32Array.from({ length: n * n }, rand);
      return (u, v) => {
        const x = Math.floor(u * n), y = Math.floor(v * n);
        const dx = smooth(u * n - x), dy = smooth(v * n - y);
        const row = j => dots[j * n + x] * (1 - dx) + dots[j * n + (x + 1) % n] * dx;
        return row(y) * (1 - dy) + row((y + 1) % n) * dy;
      };
    });
    for (let i = 0; i < size * size; i++) {
      const u = (i % size) / size, v = Math.floor(i / size) / size;
      const value = fields.reduce((s, field, j) => s + (field(u, v) - 0.5) * (0.88 ** j), 0);
      const gray = Math.round(min(255, max(90, 207 + value * 72)));
      data.set([gray, gray, gray, 255], i * 4);
    }
    const texture = new T.DataTexture(data, size, size);
    texture.wrapS = texture.wrapT = T.RepeatWrapping;
    texture.generateMipmaps = true;
    texture.minFilter = T.LinearMipmapLinearFilter;
    texture.magFilter = T.LinearFilter;
    texture.repeat.set(scale, scale);
    texture.needsUpdate = true;
    return texture;
  }
  function surface(b, scale, cast) {
    const g = b.place(new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, map: grain(scale) }), cast);
    const p = g.attributes.position, uv = [];
    for (let i = 0; i < p.count; i++) uv.push(p.getX(i) + p.getY(i) * 0.43, p.getZ(i) + p.getY(i) * 0.79);
    g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  }
  surface(earth, 0.23, false);

  function boulder(x, y, z, rx, h, rz, slab = false) {
    const sides = slab ? 9 : rx > 0.42 ? 8 : 5;
    const theta = between(0, tau), lean = between(-0.16, 0.16), tilt = slab ? 0.027 : between(-0.2, 0.21);
    const base = mix(slab ? 0x897961 : 0x676562, slab ? 0xb9ac92 : 0xa29c8c, rand());
    const corners = Array.from({ length: sides }, (_, j) => {
      const a = theta + tau * (j + between(-0.14, 0.14)) / sides;
      return [cos(a) * between(0.8, 1.12), sin(a) * between(0.78, 1.13)];
    });
    const rings = slab ? [[-1, 0.98], [-0.03, 1], [0, 0.84]] : [[-0.9, 0.9], [0.36, 1], [0.86, 0.62]];
    let last;
    for (const [t, radius] of rings) {
      let first;
      for (const [u, v] of corners) {
        const top = t * h + (slab ? 1 : h) * (tilt * u + (slab ? 0.006 : between(-0.09, 0.09)) * v);
        const c = base.clone().multiplyScalar((0.82 + 0.22 * t) * between(0.89, 1.1));
        if (!slab && y + top < -0.86) c.multiplyScalar(0.52);
        const id = stone.vertex(x + rx * (u * radius + t * lean), y + top, z + rz * v * radius, c);
        first ??= id;
      }
      if (last !== undefined) stone.join(last, first, sides);
      last = first;
    }
    const center = stone.vertex(x + rx * lean, y + (slab ? 0 : h), z, base);
    for (let j = 0; j < sides; j++) stone.faces.push(center, last + (j + 1) % sides, last + j);
  }
  for (let i = 0; i < 11; i++) {
    const z = -6.98 - i * 0.71, x = path(z) + between(-0.13, 0.13);
    boulder(x, elevation(x, z) + 0.067, z, between(0.54, 0.78), 0.23, between(0.32, 0.44), true);
  }
  for (const [x, z, r] of [[-4.7, -15.8, 1.46], [-5.9, -15.3, 0.81], [6.7, -16.1, 1.03],
    [7.6, -17.2, 0.88], [-10.6, -9.1, 0.87], [5.5, -7.62, 0.58], [-3.4, -10.6, 0.47]]) {
    boulder(x, max(-1.19, elevation(x, z)) - 0.08, z, r, r * 0.68, r * 0.82);
  }
  for (let i = 0; i < 340; i++) {
    const x = between(-1, 1) * (i < 210 ? 19 : 66);
    const z = shore(x) + between(-0.63, 1.7);
    const radius = 0.055 + rand() ** 2 * (abs(x) < 3.8 ? 0.22 : 0.68);
    boulder(x, max(-1.2, elevation(x, z)) - 0.04, z, radius, radius * between(0.39, 0.84), radius * between(0.52, 1.23));
  }
  surface(stone, 0.84, true);

  function limb(x, y, z, dx, h, dz, radius, bark, sides = 6) {
    let last;
    for (const t of [0, 0.38, 1]) {
      let first;
      for (let j = 0; j < sides; j++) {
        const a = tau * j / sides;
        const r = radius * (1.21 - t * 1.1);
        const k = wood.vertex(x + dx * t + r * cos(a), y + h * t, z + dz * t + r * sin(a),
          bark.clone().multiplyScalar(0.77 + 0.33 * rand()));
        first ??= k;
      }
      if (last !== undefined) wood.join(last, first, sides);
      last = first;
    }
  }
  function pine(x, z, h, detail) {
    const y = elevation(x, z) - 0.12, seed = rand() * tau;
    const trunk = h * between(0.13, 0.29), radius = h * between(0.129, 0.187);
    const tilt = h * between(-0.048, 0.048);
    const bark = color(0x695545);
    limb(x, y, z, tilt, h * 0.95, 0, h * 0.021, bark, detail === 2 ? 9 : 5);
    const tiers = [4, 7, 14][detail], n = [8, 13, 29][detail];
    const needles = mix(0x31584a, 0x577150, rand());
    for (let i = 0; i < tiers; i++) {
      const t = i / tiers, base = trunk + t * (h - trunk), cx = x + tilt * base / h;
      const reach = radius * (1 - t) ** 0.77 * between(0.84, 1.17);
      const rise = min(h - base, (h - trunk) / tiers * between(1.8, 2.9));
      const angle = seed + i * 2.4;
      const shade = needles.clone().lerp(color(0x94aa62), t * t * 0.31);
      const tip = leaves.vertex(cx, y + base + rise, z, shade, (base + rise) * 0.009);
      const heart = leaves.vertex(cx, y + base - rise * 0.18, z, shade.clone().multiplyScalar(0.66), base * 0.009);
      const rim = [];
      for (let j = 0; j < n; j++) {
        const a = angle + j * tau / n;
        const r = reach * (j % 2 ? between(0.56, 0.86) : between(0.89, 1.13));
        const dy = (rand() - 0.46) * rise * 0.32;
        const c = shade.clone().multiplyScalar(between(0.79, 1.08));
        rim.push(leaves.vertex(cx + r * cos(a), y + base + dy, z + r * sin(a), c, base * 0.009 + 0.02 * r));
      }
      for (let j = 0; j < n; j++) {
        const a = rim[j], b = rim[(j + 1) % n];
        leaves.faces.push(tip, b, a, heart, a, b);
      }
    }
  }
  for (const [x, z, h] of [[-11.4, -4, 9.8], [-12.4, -8.4, 8.6], [-8.1, 3.7, 12.4],
    [9.8, -5.2, 10.2], [11.4, -2.3, 7.7], [7.25, 4.5, 11.8], [-6.9, 6.2, 7.8],
    [-12.7, -16.3, 9.4], [11.7, -13.7, 7.9], [-8.8, -15.2, 5.4]]) pine(x, z, h, 2);
  for (let i = 0; i < 42; i++) pine(between(-27, 27), between(8, 26), between(5, 14), 1);
  for (const side of [-1, 1]) {
    for (let i = 0; i < 210; i++) {
      const x = side * between(14, 91), z = shore(x) + between(0.98, 23);
      pine(x, z, between(3.8, 12.4), abs(x) < 28 ? 1 : 0);
    }
  }

  const clusters = [0, 1].map(level => new T.IcosahedronGeometry(1, level));
  const clusterNormals = [];
  let clusterOffset;
  function cluster(x, y, z, radius, height, hue, sway, fine) {
    const p = clusters[Number(fine)].attributes.position;
    const phase = rand() * tau;
    for (let i = 0; i < p.count; i++) {
      const a = p.getX(i), b = p.getY(i), d = p.getZ(i);
      const r = 1 + 0.18 * sin(a * 4.43 + phase + b) * cos(5 * d + b * 2.31);
      const c = hue.clone().multiplyScalar(0.85 + 0.32 * b + 0.11 * cos(d * 2 + phase));
      const id = leaves.vertex(x + a * r * radius, y + b * height * r, z + d * radius * r, c, sway * (1 + 0.22 * b));
      clusterOffset ??= id;
      clusterNormals.push(a, b, d);
      if (i % 3 === 2) leaves.faces.push(id - 2, id - 1, id);
    }
  }
  function aspen(x, z, h) {
    const y = elevation(x, z) - 0.07;
    const bark = color(0xbba589);
    limb(x, y, z, 0.22, h * 0.93, 0, h * 0.024, bark, 8);
    for (let i = 0; i < 14; i++) {
      const a = i * 2.4, t = i / 14, r = h * (0.25 - t * 0.19);
      const dx = cos(a) * r, dz = sin(a) * r, py = y + h * (0.47 + 0.49 * t);
      limb(x + 0.12 * t, py - h * 0.22, z, dx, h * 0.22, dz, h * 0.009, bark, 4);
      const hue = mix(0xc67825, 0xffca42, 0.25 + 0.57 * t + 0.17 * rand());
      const size = h * between(0.096, 0.17);
      cluster(x + dx + 0.12 * t, py, z + dz, size, size * 1.18, hue, 0.039 + t * 0.048, true);
      for (let j = 0; j < 4; j++) {
        const b = j * 1.57 + a;
        cluster(x + dx + cos(b) * size * 0.83, py + between(-0.67, 0.69) * size,
          z + dz + sin(b) * size * 0.88, size * 0.45, size * 0.51, hue, 0.04 + t * 0.048, false);
      }
    }
  }
  aspen(7.25, -9.2, 5.6);
  aspen(-11.2, -11.93, 4.25);
  aspen(-15.8, -18.4, 6.1);
  aspen(17.3, -24.9, 7.2);
  for (let i = 0; i < 104; i++) {
    const x = between(-16, 16), z = between(-16.5, 9);
    if ((abs(x) < 5 && z > -6.9 && z < 4.4) || abs(x - path(z)) < 1.85 || z < shore(x) + 0.68) continue;
    if (abs(x) < 3.8 && z < -10) continue;
    const r = between(0.22, 0.74), c = mix(0x486239, 0x939342, rand());
    for (let j = 0; j < 4; j++) {
      const sx = x + cos(j * 2.4) * r * 0.65, sz = z + sin(j * 2.4) * r * 0.65;
      cluster(sx, elevation(sx, sz) + r * 0.31, sz, r * 0.69, r * between(0.49, 0.84), c, r * 0.048, j === 0);
    }
  }
  for (const g of clusters) g.dispose();
  wood.place(new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }));
  const canopy = new T.MeshLambertMaterial({ vertexColors: true });
  const leafGeometry = leaves.place(canopy);
  const normal = new T.Vector3(), outward = new T.Vector3();
  const ns = leafGeometry.attributes.normal;
  for (let i = clusterOffset; i < ns.count; i++) {
    normal.fromBufferAttribute(ns, i).lerp(outward.fromArray(clusterNormals, (i - clusterOffset) * 3), 0.79).normalize();
    ns.setXYZ(i, normal.x, normal.y, normal.z);
  }

  // Two windings with independent, sky-facing normals keep a blade's back softly lit.
  const normals = [];
  function ribbon(x, y, z, h, width, angle, lean, c, head = false) {
    const dx = cos(angle), dz = sin(angle);
    const tipX = x - dz * lean + 0.18 * h, tipZ = z + dx * lean;
    const low = c.clone().multiplyScalar(0.62), high = c.clone().lerp(color(0xd4c779), 0.25);
    for (const s of [-1, 1]) {
      const start = herbs.vertex(x - dx * width * s, y, z - dz * width * s, low);
      herbs.vertex(x + dx * width * s, y, z + dz * width * s, low);
      herbs.vertex(tipX, y + h, tipZ, high, h * 0.23);
      herbs.faces.push(start, start + 1, start + 2);
      for (let j = 0; j < 3; j++) normals.push(-dz * s * 0.6, 0.8, dx * s * 0.6);
    }
    if (!head) return;
    const petal = color(rand() < 0.66 ? 0xffe6a0 : 0xffb033);
    const center = herbs.vertex(tipX, y + h, tipZ, color(0xc48234), h * 0.23);
    normals.push(0, 1, 0);
    for (let j = 0; j < 8; j++) {
      const a = j * PI / 4, r = j % 2 ? 0.024 : 0.06;
      herbs.vertex(tipX + cos(a) * r, y + h + r * 0.58, tipZ + sin(a) * r, petal, h * 0.23);
      normals.push(0, 1, 0);
      herbs.faces.push(center, center + 1 + (j + 1) % 8, center + 1 + j);
    }
  }
  for (let i = 0; i < 9110; i++) {
    const x = i < 7200 ? between(-15, 15) : between(-6.4, 6.4);
    const z = i < 7200 ? between(-17, 6) : between(-15.2, -6.7);
    if ((abs(x) < 4.96 && z > -6.65 && z < 3.85) || z < shore(x) + 0.56) continue;
    const margin = abs(x - path(z));
    if (margin < between(0.64, 0.94) && z < -6.2) continue;
    const k = patch(x, z), c = mix(0x758541, 0xb4ac57, k);
    const h = (0.08 + k * 0.25) * between(0.66, 1.18) * (margin < 1.3 ? 0.57 : 1);
    for (let j = 0; j < 4; j++) {
      const px = x + between(-0.09, 0.09), pz = z + between(-0.09, 0.09);
      ribbon(px, elevation(px, pz) - 0.024, pz, h * between(0.67, 1.2), between(0.012, 0.028),
        between(0, tau), h * between(0.13, 0.62), c);
    }
  }
  for (const [x, z] of [[-1.2, -8.7], [2.4, -9.3], [-2.6, -11.5], [4.47, -12.6], [-6.4, -8.7], [1.2, -12.8]]) {
    for (let i = 0; i < 22; i++) {
      const px = x + between(-0.86, 0.86), pz = z + between(-0.45, 0.45);
      if (abs(px - path(pz)) < 0.73) continue;
      ribbon(px, elevation(px, pz) - 0.018, pz, between(0.23, 0.48), 0.012, rand() * tau, 0.08, color(0x6d8140), true);
    }
  }
  const field = new T.MeshLambertMaterial({ vertexColors: true });
  const fieldGeometry = herbs.place(field, false);
  fieldGeometry.setAttribute('normal', new T.Float32BufferAttribute(normals, 3));
  return {
    before(e) {
      function wind(c) {
        const t = c.tsl, p = t.positionGeometry;
        const phase = c.fx.uniform('uWindPhase');
        const wave = phase.x.add(p.x.mul(0.54)).add(p.z.mul(0.37)).sin().mul(0.72)
          .add(phase.y.add(p.z.mul(0.83)).sin().mul(0.28));
        const offset = t.attribute('sway', 'float').mul(wave).mul(c.fx.uniform('uWindAmp')).mul(c.fx.uniform('uWind'));
        return c.position.add(t.vec3(offset, 0, offset.mul(0.43)));
      }
      e.gfx.applyEffects(canopy, { clouds: false, wind: { amplitude: 1, tsl: wind },
        lighting: { wrap: 0.2, translucency: { color: 0xffeda0, strength: 0.31, power: 2.1 } } });
      e.gfx.applyEffects(field, { clouds: false, wind: { amplitude: 1, tsl: wind },
        lighting: { wrap: 0.23, translucency: { color: 0xffebad, strength: 0.28, power: 1.6 } } });
      return wind;
    },
  };
}
