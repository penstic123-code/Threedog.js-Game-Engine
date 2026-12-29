// XZ footprints. A road is a segment swept by half the carriageway plus
// sidewalks. A disk is a zero-length segment. Rectangle yaw follows Three's +Y.
import { Box2, Line3, Vector2, Vector3 } from 'three';

export const EPS = 1e-8;
export function requireLayout(ok, what) {
  if (!ok) throw new TypeError('inspectLayout: ' + what);
}
export function number(value, what, min = -Infinity) {
  requireLayout(Number.isFinite(value) && value >= min, what + ' must be finite' + (min >= 0 ? ' and >= ' + min : ''));
  return value;
}
const point = (x, z) => new Vector3(number(x, 'x'), 0, number(z, 'z'));
const xz = p => new Vector2(p.x, p.z);

// Sites and generated roads carry project metadata. Catch case errors and
// adjacent transpositions of optional geometry keys before applying defaults.
function checkSpelling(row, names) {
  for (const key of Object.keys(row)) {
    if (names.includes(key)) continue;
    for (const name of names) {
      if (key.length !== name.length || Object.hasOwn(row, name)) continue;
      const a = key.toLowerCase(), b = name.toLowerCase();
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      const swapped = i + 1 < a.length && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
      requireLayout(a !== b && !swapped, row.id + ': check ' + key + ', did you mean ' + name + '?');
    }
  }
}

function footprint(id, layer, points, radius, lines) {
  const bounds = new Box2().setFromPoints(points.map(xz)).expandByScalar(radius);
  return { id, layer, points, radius, lines, bounds };
}

export function siteShape(site) {
  checkSpelling(site, ['size', 'radius', 'yaw']);
  const { id, layer, position, size, radius, yaw = 0 } = site;
  const p = position?.isObject3D ? position.getWorldPosition(new Vector3()) : position;
  if (Array.isArray(p)) requireLayout(p.length === 3 && Number.isFinite(p[1]), id + '.position needs [x, y, z]');
  const [x, y, z] = Array.isArray(p) ? p : [p?.x, p?.y, p?.z];
  const center = point(x, z);
  if (y !== undefined) number(y, id + '.position.y');
  requireLayout(size === undefined || radius === undefined, id + ' needs size or radius, not both');
  number(yaw, id + '.yaw');
  if (size === undefined) {
    const r = number(radius === undefined ? 0 : radius, id + '.radius', 0);
    return { ...footprint(id, layer, [center], r, [new Line3(center, center)]), center, y };
  }
  requireLayout(Array.isArray(size) && [2, 3].includes(size.length), id + '.size needs [width, depth] or [width, height, depth]');
  if (size.length === 3) number(size[1], id + '.height', 0);
  const w = number(size[0], id + '.width', EPS) / 2, d = number(size.at(-1), id + '.depth', EPS) / 2;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const at = (u, v) => point(x + u * c + v * s, z - u * s + v * c);
  const corners = [at(-w, -d), at(w, -d), at(w, d), at(-w, d)];
  const lines = corners.map((a, i) => new Line3(a, corners[(i + 1) % 4]));
  return { ...footprint(id, layer, corners, 0, lines), center, y, rect: { w, d, c, s } };
}

export function roadShape(road, nodes) {
  checkSpelling(road, ['sidewalkWidth', 'layer']);
  const { id, layer = 'road', width, sidewalkWidth = 0 } = road;
  const ends = [road.a, road.b].map((pair, i) => {
    requireLayout(Array.isArray(pair) && pair.length === 2, id + ' road endpoints must be [x, z]');
    const p = point(...pair), key = i ? road.to : road.from;
    if (key !== undefined) {
      requireLayout(typeof key === 'string' && key && (!nodes.has(key) || nodes.get(key).distanceTo(p) <= EPS),
        id + ' needs consistent coordinates for node ' + key);
      nodes.set(key, p);
    }
    return p;
  });
  requireLayout(ends[0].distanceTo(ends[1]) > EPS, id + ' road endpoints must differ');
  requireLayout((road.from === undefined) === (road.to === undefined), id + ' needs both from and to node IDs');
  const r = number(width, id + '.width', EPS) / 2 + number(sidewalkWidth, id + '.sidewalkWidth', 0);
  return { ...footprint(id, layer, ends, r, [new Line3(...ends)]), from: road.from, to: road.to, width };
}

function containsPoint(s, p, margin) {
  if (s.rect) {
    const { w, d, c, s: sin } = s.rect, x = p.x - s.center.x, z = p.z - s.center.z;
    return Math.abs(x * c - z * sin) + margin <= w + EPS && Math.abs(x * sin + z * c) + margin <= d + EPS;
  }
  const r = s.radius - margin + EPS;
  return r >= 0 && s.lines[0].distanceSqToLine3(new Line3(p, p)) <= r * r;
}

export function contains(zone, obj) {
  return obj.points.every(p => containsPoint(zone, p, obj.radius));
}

export function distance(a, b) {
  if ((a.rect && containsPoint(a, b.points[0], 0)) || (b.rect && containsPoint(b, a.points[0], 0))) return 0;
  let best = Infinity;
  for (const x of a.lines) for (const y of b.lines) best = Math.min(best, x.distanceSqToLine3(y));
  return Math.max(0, Math.sqrt(best) - a.radius - b.radius);
}

// Sort each layer once. Bound X searches by the largest width on that layer,
// then reject unrelated Z ranges before doing any rotated-footprint math.
export function indexShapes(shapes) {
  const layers = new Map();
  for (const shape of shapes) {
    let list = layers.get(shape.layer);
    if (!list) layers.set(shape.layer, list = { rows: [], width: 0 });
    list.rows.push(shape);
    list.width = Math.max(list.width, shape.bounds.max.x - shape.bounds.min.x);
  }
  for (const { rows } of layers.values()) rows.sort((a, b) => a.bounds.min.x - b.bounds.min.x);
  return function* nearby(shape, names, gap = 0) {
    const box = shape.bounds.clone().expandByScalar(gap + EPS);
    for (const name of names) {
      const layer = layers.get(name);
      if (!layer) continue;
      const { rows, width } = layer;
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const i = Math.floor((lo + hi) / 2);
        if (rows[i].bounds.min.x < box.min.x - width) lo = i + 1;
        else hi = i;
      }
      for (let i = lo; i < rows.length && rows[i].bounds.min.x <= box.max.x; i++) {
        const row = rows[i];
        if (row !== shape && box.intersectsBox(row.bounds)) yield row;
      }
    }
  };
}

export function checkTerrain(site, rule, height, issues) {
  const { groundTolerance, maxSlope } = rule, { id, center, radius, y } = site;
  if (groundTolerance === undefined && maxSlope === undefined) return;
  requireLayout(typeof height === 'function', id + ' needs height(x, z) for terrain checks');
  if (groundTolerance !== undefined) requireLayout(y !== undefined, id + ' needs a base Y for ground contact');
  const samples = [center];
  if (site.rect) {
    samples.push(...site.points, ...site.lines.map(edge => edge.at(0.5, new Vector3())));
  } else if (radius) {
    for (let i = 0; i < 8; i++) {
      const angle = i * Math.PI / 4;
      samples.push(point(center.x + radius * Math.cos(angle), center.z + radius * Math.sin(angle)));
    }
  }
  const h = samples.map(p => number(height(p.x, p.z), id + ' sampled ground height'));
  if (groundTolerance !== undefined) {
    const above = y - Math.min(...h), below = Math.max(...h) - y;
    if (above > groundTolerance + EPS) issues.push({ code: 'floating', id, value: above, limit: groundTolerance });
    if (below > groundTolerance + EPS) issues.push({ code: 'buried', id, value: below, limit: groundTolerance });
  }
  if (maxSlope !== undefined) {
    requireLayout(samples.length > 1, id + ' needs a nonzero footprint to measure slope');
    let grade = 0;
    for (let i = 1; i < h.length; i++) for (let j = 0; j < i; j++) {
      grade = Math.max(grade, Math.abs(h[i] - h[j]) / samples[i].distanceTo(samples[j]));
    }
    const angle = Math.atan(grade) * 180 / Math.PI;
    if (angle > maxSlope + EPS) issues.push({ code: 'slope', id, value: angle, limit: maxSlope });
  }
}
