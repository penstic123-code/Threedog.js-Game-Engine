import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Longitudinal grain. The ring phase wraps along a board and each cut starts at a different UV.
function timber(T) {
  const width = 256, height = 128, pixels = new Uint8Array(width * height * 4);
  let seed = 3917;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    const u = Math.PI * 2 * x / width, v = Math.PI * 2 * y / height;
    const ring = v * 12 + Math.sin(u + v * 2) + .48 * Math.sin(3 * u - v);
    const l = 238 + 7 * Math.sin(ring) + 4 * Math.sin(3 * ring) - 15 * Math.pow(Math.abs(Math.cos(ring)), 15)
      + 7 * Math.sin(v * 3 + .4 * Math.cos(u)) + 9 * (seed / 4294967296 - .5);
    pixels.set([l, l, l, 255], 4 * (y * width + x));
  }
  const map = new T.DataTexture(pixels, width, height);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.colorSpace = T.SRGBColorSpace;
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
}

export function house(T, scene) {
  // Static construction: batch by surface, keep glass and its shadow policy separate.
  const batches = new Map();
  function surface(name, roughness, options = {}) {
    const material = new T.MeshStandardMaterial({ name, vertexColors: true, roughness, ...options });
    batches.set(material, []);
    return material;
  }
  const wood = surface('Sawn oak', .62, { map: timber(T) });
  const stone = surface('Stone and plaster', .93);
  const iron = surface('Patinated metal', .39, { metalness: .63 });
  const cloth = surface('Woven fabric', .96);
  const glaze = surface('Stoneware', .26);
  const leaf = surface('Leaves', .66, { side: T.DoubleSide });
  const glass = surface('Window glass', .14, { transparent: true, opacity: .09, depthWrite: false, side: T.DoubleSide });
  const oak = 0xc48d59, cedar = 0x965e3a, walnut = 0x69422d, chalk = 0xe5d7bd;
  const zinc = 0x343a3b, brass = 0xb28a53, flax = 0xd8c9af, teal = 0x356365, clay = 0xb85936;
  const cube = new T.BoxGeometry();
  let offset = 0;
  function place(geo, mat, color, x, y, z, rotation = [0, 0, 0]) {
    const g = geo.index ? geo.toNonIndexed() : geo;
    if (geo !== g) geo.dispose();
    const tint = color.isColor ? color : new T.Color(color);
    const rgb = new Float32Array(g.attributes.position.count * 3);
    for (let i = 0; i < rgb.length; i += 3) tint.toArray(rgb, i);
    g.setAttribute('color', new T.BufferAttribute(rgb, 3));
    g.applyMatrix4(new T.Matrix4().makeRotationFromEuler(new T.Euler(...rotation)));
    g.translate(x, y, z);
    batches.get(mat).push(g);
  }
  function box(mat, color, x, y, z, w, h, d, rotation, radius = 0) {
    const geo = radius ? new RoundedBoxGeometry(w, h, d, 1, radius) : cube.clone().scale(w, h, d);
    if (mat === wood) {
      const { uv, position } = geo.attributes;
      const alongZ = d > w && d > h, upright = h > w && h > d;
      offset = (offset + .381966) % 1;
      for (let i = 0; i < uv.count; i++) {
        const a = position.getX(i), b = position.getY(i), c = position.getZ(i);
        const u = alongZ ? c : upright ? b : a;
        const v = alongZ ? a + b : upright ? a + c : b + c;
        uv.setXY(i, u / 2.4 + offset, v / .72 + offset * 5);
      }
    }
    place(geo, mat, color, x, y, z, rotation);
  }
  const round = (mat, color, x, y, z, top, bottom, height, sides = 24) =>
    place(new T.CylinderGeometry(top, bottom, height, sides), mat, color, x, y, z);
  function vessel(x, y, z, scale, color) {
    const points = [[0,0],[.118,0],[.164,.05],[.182,.19],[.153,.276],[.075,.32],[.07,.405],
      [.082,.42],[.081,.437],[.06,.437],[.05,.403],[.053,.334],[0,.305]];
    place(new T.LatheGeometry(points.map(([a,b]) => new T.Vector2(a * scale, b * scale)), 24), glaze, color, x, y, z);
  }

  // The subfloor closes the seams. The top of the planks is the walking datum.
  box(stone, 0x4d4237, 0, -.195, 0, 9.26, .31, 7.41);
  box(wood, walnut, 0, -.128, -5.05, 9.34, .17, 2.88);
  const planks = [0xc49261, 0xcd9b6b, 0xbb8859, 0xc6915b, 0xc38e60, 0xd09d6c, 0xc58e56];
  for (let i = 0; i < 45; i++) {
    const x = -4.4 + i * .2, joint = -3.08 + (i * 3 % 7) * .45;
    const ends = [-3.6, joint, joint + 3.5, 3.6];
    for (let j = 0; j < 3; j++) {
      const a = ends[j], b = ends[j + 1];
      box(wood, planks[(i * 5 + j * 3) % 7], x, -.02, (a + b) / 2, .197, .04, b - a - .004);
    }
  }
  for (let i = 0; i < 16; i++) {
    const z = -3.6 - (i + .5) * 2.9 / 16;
    for (const sign of [-1, 1]) box(wood, i % 3 ? 0xab7954 : 0x9f714f, sign * 2.33, -.022, z, 4.654, .044, .175);
  }
  box(wood, cedar, 0, -.109, -6.49, 9.36, .214, .078);
  box(wood, cedar, 0, -.253, -6.73, 3.35, .162, .44);
  box(wood, walnut, 0, -.295, -6.91, 3.32, .095, .052);
  for (const sign of [-1, 1]) {
    for (const z of [-5.95, -4.05]) box(stone, 0x746c61, sign * 4.19, -.29, z, .37, .25, .47);
    for (let i = 0; i < 10; i++) box(stone, i % 3 ? 0x82796d : 0x776958, sign * 4.65, -.19, -3.36 + i * .74, .21, .32, .729);
  }

  // Glazed gable and sliding panels park beside the 2.4 m clear opening.
  const front = -3.6;
  for (const sign of [-1, 1]) {
    box(wood, walnut, sign * 4.43, 1.75, front, .2, 3.5, .29);
    box(wood, cedar, sign * 1.27, 1.413, front, .14, 2.826, .23);
    box(iron, zinc, sign * 2.835, 1.422, front, .048, 2.83, .14);
    box(wood, cedar, sign * 2.83, .051, front, 3.03, .102, .24);
    box(glass, 0xaac8ca, sign * 2.835, 1.46, front, 3.015, 2.71, .012);
    box(iron, brass, sign * 1.225, 1.06, front + .147, .024, .32, .034);
    box(wood, cedar, sign * 2.82, 3.16, front, .072, .53, .18);
    box(wood, walnut, sign * 4.55, 1.657, -4.31, .165, 3.314, .165);
    box(iron, zinc, sign * 4.55, .08, -4.31, .185, .16, .185);
  }
  box(wood, cedar, 0, 2.86, front, 8.83, .12, .235);
  box(glass, 0xbdced1, 0, 3.16, front, 8.77, .48, .012);
  box(wood, walnut, 0, 3.46, front, 9.04, .14, .26);
  box(stone, chalk, 0, 1.75, 3.69, 9.26, 3.5, .18);
  box(wood, cedar, 0, .065, 3.578, 9, .13, .052);
  for (const sign of [-1, 1]) {
    const x = sign * 4.59;
    box(stone, chalk, x, .36, 0, .18, .72, 7.2);
    box(stone, chalk, x, 3.25, 0, .18, .5, 7.2);
    box(stone, chalk, x, 1.86, 2.26, .18, 2.28, 2.68);
    box(glass, 0xcad7d6, x, 1.86, -1.29, .012, 2.28, 4.42);
    for (const z of [-3.5, -1.29, .92]) box(wood, cedar, x, 1.86, z, .23, 2.28, .094);
    for (const y of [.74, 2.97]) box(wood, oak, x, y, -1.29, .32, .08, 4.52);
    for (let i = 0; i < 17; i++) box(wood, i % 4 ? cedar : walnut, sign * 4.721, 1.74, 1.02 + i * .159, .088, 3.48, .151);
    for (let i = 0; i < 5; i++) box(wood, cedar, sign * 4.716, .355, -3.53 + i * .907, .074, .71, .893);
  }

  // Standing-seam roof over a tongue-and-groove soffit. Both slopes meet at the same ridge.
  const pitch = .275, slope = Math.atan(pitch), hyp = Math.hypot(1, pitch);
  const ridge = 3.5 + 4.5 * pitch;
  const gable = new T.Shape();
  gable.moveTo(-4.5, 3.5);
  gable.lineTo(4.5, 3.5);
  gable.lineTo(0, ridge);
  gable.closePath();
  place(new T.ShapeGeometry(gable), glass, 0xbcd1d6, 0, 0, front);
  place(new T.ShapeGeometry(gable), stone, chalk, 0, 0, 3.6, [0, Math.PI, 0]);
  for (const sign of [-1, 1]) {
    const roll = [0, 0, -sign * slope];
    const top = (x, y) => ridge - x * pitch + y;
    box(wood, oak, sign * 2.65, top(2.65, .054), -.21, 5.3 * hyp, .105, 8.92, roll);
    box(iron, zinc, sign * 2.65, top(2.65, .176), -.21, 5.3 * hyp, .132, 8.97, roll);
    for (let i = 1; i <= 16; i++) {
      const x = i * .322;
      box(iron, zinc, sign * x, top(x, .258), -.21, .027, .044, 8.97, roll);
    }
    for (const z of [-4.66, -4.31, -3.6, -1.25, 1.25, 3.6, 4.19]) {
      box(wood, z === -4.66 ? walnut : cedar, sign * 2.65, top(2.65, -.099), z, 5.3 * hyp, .204, .139, roll);
    }
    box(iron, zinc, sign * 5.3, top(5.3, .087), -.21, .079, .309, 9.02);
    for (const x of [1.28, 2.82]) box(wood, cedar, sign * x, 3.46 + (4.5 - x) * pitch / 2, front, .07, (4.5 - x) * pitch, .16);
  }
  box(wood, walnut, 0, ridge - .152, -.21, .215, .306, 8.94);
  box(iron, zinc, 0, ridge + .25, -.21, .21, .065, 9.03);
  box(wood, cedar, 0, (ridge + 3.46) / 2, front, .105, ridge - 3.46, .18);

  // Reading corner: three separate linen seats, welt-like reveals, loose cushions and a low table.
  box(cloth, 0xab9274, -2.84, .013, .06, 3.18, .024, 3.67);
  for (const z of [-1.61, -1.56, 1.68, 1.73]) box(cloth, 0x735c49, -2.84, .027, z, 3.17, .004, .019);
  for (const x of [-3.95, -3.17]) for (const z of [-1.28, 1.29]) box(wood, walnut, x, .118, z, .092, .194, .092);
  box(wood, walnut, -3.55, .233, 0, 1.09, .13, 2.97, undefined, .028);
  for (const z of [-.88, 0, .88]) {
    box(cloth, flax, -3.47, .404, z, .94, .229, .868, undefined, .082);
    box(cloth, 0xd1bea2, -3.923, .704, z, .233, .705, .874, [0, 0, .136], .099);
  }
  for (const sign of [-1, 1]) {
    box(cloth, flax, -3.56, .496, sign * 1.403, 1.068, .505, .171, undefined, .067);
    box(cloth, sign < 0 ? clay : teal, -3.6, .731, sign * 1.034, .241, .53, .544, [.14 * sign, .19 * sign, .28], .113);
  }
  box(cloth, 0xb88943, -3.335, .491, .32, .64, .092, .456, [0, .16, 0], .04);
  box(wood, walnut, -2.024, .396, .07, .906, .076, 1.635, undefined, .037);
  for (const x of [-2.34, -1.71]) for (const z of [-.53, .67]) box(iron, zinc, x, .195, z, .043, .343, .043);
  for (const [i, color] of [teal, clay, chalk].entries()) {
    box(cloth, color, -2.04, .455 + i * .043, .405, .296, .041, .379, [0, -.24 + i * .14, 0]);
  }
  round(glaze, chalk, -1.895, .51, -.283, .085, .057, .151);
  round(glaze, walnut, -1.895, .587, -.283, .072, .072, .002);
  place(new T.TorusGeometry(.045, .012, 6, 16), glaze, chalk, -1.797, .523, -.283);

  // The far wall carries the only artwork: a simple cut-paper composition in a deep frame.
  box(wood, walnut, -2.13, 1.933, 3.546, 2.24, 1.443, .086);
  box(cloth, 0xf0debd, -2.13, 1.933, 3.496, 2.155, 1.356, .021);
  place(new T.CircleGeometry(.258, 32), cloth, 0xc46744, -1.77, 2.11, 3.48, [0, Math.PI, 0]);
  for (const [i, color] of [0xbd985d, 0x547879, 0x344748].entries()) {
    const hill = new T.Shape();
    hill.moveTo(-.933, 0);
    hill.lineTo(.933, 0);
    hill.lineTo(.933, .52 - i * .17);
    hill.lineTo(.48 - .28 * i, .714 - i * .178);
    hill.lineTo(-.23, .411 - i * .146);
    hill.lineTo(-.933, .588 - i * .16);
    hill.closePath();
    place(new T.ShapeGeometry(hill), cloth, color, -2.13, 1.408, 3.473 - i * .004, [0, Math.PI, 0]);
  }
  box(wood, walnut, -2.13, .405, 3.272, 3.34, .651, .564);
  for (let i = 0; i < 6; i++) {
    const x = -3.505 + i * .55;
    box(wood, i % 2 ? oak : 0xb58050, x, .412, 2.973, .543, .574, .047);
    box(iron, brass, x, .573, 2.937, .126, .021, .026);
  }
  vessel(-3.32, .732, 3.247, 1.26, teal);
  vessel(-2.97, .732, 3.144, .687, chalk);
  for (let i = 0; i < 18; i++) box(wood, i % 3 ? cedar : oak, 1.656 + i * .15, 1.75, 3.56, .119, 3.5, .068);
  for (const y of [.47, 1.01, 1.55, 2.09]) box(wood, walnut, 2.81, y, 3.344, 2.49, .054, .433);
  for (let i = 0; i < 27; i++) {
    const shelf = Math.floor(i / 9), h = .224 + (i * 11 % 7) * .027;
    const x = 1.76 + i % 9 * .082 + (shelf === 1 ? 1.35 : 0);
    box(cloth, [teal, flax, clay, walnut, 0xbda06c][i % 5], x, .497 + shelf * .54 + h / 2, 3.3, .078, h, .249);
  }
  vessel(3.54, 1.577, 3.315, .84, clay);

  // Dining nook and a spun shade. The fixture is geometry only.
  round(wood, oak, 2.806, .748, .15, .79, .79, .077, 48);
  round(iron, zinc, 2.806, .359, .15, .089, .153, .717);
  round(iron, zinc, 2.806, .03, .15, .415, .415, .06, 32);
  for (const sign of [-1, 1]) {
    const z = .15 + sign * .941;
    for (const dx of [-.204, .204]) {
      for (const dz of [-.19, .19]) box(wood, walnut, 2.806 + dx, .23, z + dz, .045, .46, .045, [.087 * Math.sign(dz), 0, -.094 * Math.sign(dx)]);
      box(wood, walnut, 2.806 + dx, .642, z + sign * .206, .042, .468, .043, [sign * .14, 0, 0]);
    }
    box(cloth, teal, 2.806, .478, z, .553, .088, .491, undefined, .042);
    box(wood, cedar, 2.806, .832, z + sign * .251, .571, .164, .065, undefined, .031);
    round(glaze, chalk, 2.806, .797, .15 + sign * .494, .157, .121, .021);
  }
  vessel(2.864, .788, .09, .882, clay);
  box(iron, zinc, 2.806, 2.947, .15, .015, 1.98, .015);
  round(iron, brass, 2.806, 2.012, .15, .051, .051, .165);
  round(iron, 0x7c5240, 2.806, 1.803, .15, .095, .402, .269, 40);
  round(iron, brass, 2.806, 1.662, .15, .409, .409, .017, 40);

  function plant(x, y, z, s) {
    round(glaze, 0xa05d3d, x, y + .16 * s, z, .189 * s, .129 * s, .32 * s);
    round(stone, 0x362a20, x, y + .323 * s, z, .169 * s, .169 * s, .01 * s);
    for (let i = 0; i < 19; i++) {
      const angle = i * 2.4, span = s * (.31 + .12 * Math.cos(i * 4.2));
      const rise = s * (.24 + .035 * i);
      const points = [];
      for (let j = 0; j <= 6; j++) {
        const t = j / 6, w = .076 * s * Math.sin(Math.PI * t);
        const h = y + .325 * s + rise * t + s * .135 * Math.sin(t * Math.PI);
        points.push(-w, h, -span * t, 0, h + .31 * w, -span * t, w, h, -span * t);
      }
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(points, 3));
      const indices = [];
      for (let j = 0; j < 6; j++) for (let p = 3 * j; p <= 3 * j + 1; p++) indices.push(p, p+1, p+3, p+1, p+4, p+3);
      geo.setIndex(indices);
      geo.computeVertexNormals();
      geo.setAttribute('uv', new T.Float32BufferAttribute(new Float32Array(points.length / 3 * 2), 2));
      place(geo, leaf, [0x406044, 0x607749, 0x849052][i % 3], x, 0, z, [0, angle, 0]);
    }
  }
  plant(3.895, 0, -2.407, 1.47);
  plant(-3.972, 0, -2.856, 1.02);
  plant(1.51, 0, -4.409, .854);

  // Keep the centre of the terrace open, even when viewed from the lake.
  for (const x of [-3.289, 3.289]) {
    for (const dx of [-.348, .348]) {
      for (const z of [-5.833, -5.103]) box(wood, cedar, x + dx, .253, z, .066, .506, .066);
      box(wood, cedar, x + dx, .506, -5.47, .084, .057, .938);
    }
    for (let j = 0; j < 6; j++) box(wood, oak, x, .312, -5.822 + j * .139, .76, .053, .121);
    box(cloth, flax, x, .384, -5.48, .702, .108, .749, undefined, .047);
    box(wood, cedar, x, .662, -5.049, .75, .701, .063, [.22, 0, 0]);
    box(cloth, 0xc5b394, x, .69, -5.14, .698, .588, .144, [.22, 0, 0], .064);
  }
  cube.dispose();
  for (const [material, parts] of batches) {
    const geometry = mergeGeometries(parts);
    for (const part of parts) part.dispose();
    const mesh = new T.Mesh(geometry, material);
    mesh.name = 'House / ' + material.name;
    mesh.castShadow = mesh.receiveShadow = material !== glass;
    scene.add(mesh);
  }
}
