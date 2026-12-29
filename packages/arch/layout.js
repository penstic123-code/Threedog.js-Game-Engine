// Offline or on-demand authoring check. No engine, DOM, renderer or game state.
import { EPS, requireLayout, number, siteShape, roadShape, indexShapes, contains, distance, checkTerrain } from './layoutGeometry.js';
import { layoutSvg } from './layoutSvg.js';

function fields(value, allowed, where) {
  requireLayout(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k)),
    'use ' + allowed.join(', ') + ' for ' + where);
}

function layers(value = [], name) {
  requireLayout(Array.isArray(value) && value.every(s => typeof s === 'string' && s.length), name + ' must be an array of layer names');
  return [...new Set(value)];
}

function population(spec) {
  fields(spec, ['layer', 'within', 'min', 'max'], 'near');
  const { layer, within, min = 1, max = Number.MAX_SAFE_INTEGER } = spec;
  requireLayout(typeof layer === 'string' && layer, 'near needs a target layer');
  number(within, 'near.within', 0);
  requireLayout(Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= 0 && max >= min,
    'near needs integer counts with 0 <= min <= max');
  return { layer, within, min, max };
}

function ruleFor(name, rule) {
  fields(rule, ['inside', 'avoid', 'gap', 'groundTolerance', 'maxSlope', 'near'], 'layer ' + name);
  const { inside, avoid, gap = 0, near = [] } = rule;
  requireLayout(Array.isArray(near), 'near must be an array of layer count rules');
  if (rule.maxSlope !== undefined) requireLayout(number(rule.maxSlope, 'maxSlope', 0) <= 90, 'maxSlope must be <= 90 degrees');
  if (rule.groundTolerance !== undefined) number(rule.groundTolerance, 'groundTolerance', 0);
  return { ...rule, inside: layers(inside, 'inside'), avoid: layers(avoid, 'avoid'), gap: number(gap, 'gap', 0), near: near.map(population) };
}

// Graph nodes are explicit. Crossing segments at different heights do not imply
// a junction. A path is a connectivity witness, not a shortest-distance claim.
function roadGraph(roads, nearby, avoid, radius) {
  const adjacency = new Map(), blocked = [];
  const link = (a, b, id, block) => {
    if (!adjacency.has(a)) adjacency.set(a, []);
    adjacency.get(a).push({ parent: a, node: b, edge: id, block });
  };
  for (const road of roads) {
    if (!road.from) continue;
    const by = [], tooNarrow = road.width + EPS < 2 * radius;
    const corridor = { ...road, radius };
    if (!tooNarrow) for (const other of nearby(road, avoid)) {
      if (other.width === undefined && distance(corridor, other) <= EPS) by.push(other.id);
    }
    const block = by.length || tooNarrow ? { road: road.id, by, ...(tooNarrow && { tooNarrow }) } : null;
    if (block) blocked.push(block);
    link(road.from, road.to, road.id, block);
    link(road.to, road.from, road.id, block);
  }
  return { adjacency, blocked };
}

function connect({ from, to }, adjacency, allowBlocked = false) {
  const prev = new Map([[from, null]]), queue = [from];
  for (let i = 0; i < queue.length && !prev.has(to); i++) {
    for (const hop of adjacency.get(queue[i]) ?? []) {
      if (prev.has(hop.node) || (hop.block && !allowBlocked)) continue;
      prev.set(hop.node, hop);
      queue.push(hop.node);
    }
  }
  if (!prev.has(to)) return null;
  const via = [];
  for (let hop = prev.get(to); hop; hop = prev.get(hop.parent)) via.push(hop);
  return via.reverse();
}

/**
 * Check authored ground footprints and two-way road connections. Re-run after
 * edits. Road edges from generateRoadNetwork can be used without conversion.
 * @example inspectLayout({ sites: lots, roads: town.edges, rules: { farm: { avoid: ['road'], gap: 2 } } })
 */
export function inspectLayout(input = {}) {
  fields(input, ['sites', 'roads', 'rules', 'routes', 'height'], 'the layout');
  const { sites = [], roads = [], rules = {}, routes = [], height } = input;
  requireLayout([sites, roads, routes].every(Array.isArray), 'sites, roads and routes must be arrays');
  requireLayout(height === undefined || typeof height === 'function', 'height must be a function of x and z');
  requireLayout(rules && typeof rules === 'object' && !Array.isArray(rules), 'rules must map layer names to checks');
  const ids = new Set(), nodes = new Map();
  for (const row of [...sites, ...roads, ...routes]) {
    requireLayout(typeof row?.id === 'string' && row.id && !ids.has(row.id), 'give every site, road and route a unique ID. Check ' + row?.id);
    ids.add(row.id);
  }
  const checks = new Map(Object.entries(rules).map(([k, v]) => [k, ruleFor(k, v)]));
  const edges = roads.map(r => roadShape(r, nodes));
  const shapes = [...edges, ...sites.map(siteShape)];
  for (const row of shapes) requireLayout(typeof row.layer === 'string' && row.layer, row.id + ' needs a layer');
  const nearby = indexShapes(shapes), issues = [];
  for (const shape of shapes) {
    const rule = checks.get(shape.layer);
    if (!rule) continue;
    const { id } = shape;
    if (rule.inside.length && ![...nearby(shape, rule.inside)].some(zone => contains(zone, shape)))
      issues.push({ code: 'outside', id, layers: rule.inside });
    for (const { layer, within, min, max } of rule.near) {
      let count = 0;
      for (const other of nearby(shape, [layer], within)) if (distance(shape, other) <= within + EPS) count++;
      if (count < min || count > max) issues.push({ code: 'density', id, layer, count, within, min, max });
    }
    for (const other of nearby(shape, rule.avoid, rule.gap)) {
      if (other.layer === shape.layer && id > other.id) continue;
      const value = distance(shape, other);
      if (value <= EPS || value < rule.gap - EPS)
        issues.push({ code: value <= EPS ? 'overlap' : 'clearance', id, other: other.id, value, limit: rule.gap });
    }
    if (shape.width === undefined) checkTerrain(shape, rule, height, issues);
    else requireLayout(rule.maxSlope === undefined && rule.groundTolerance === undefined, 'use terrain rules on sites, not road edges');
  }
  const graphs = new Map(), obstructions = new Set();
  const paths = routes.map(route => {
    const { id, from, to, radius = 0 } = route;
    fields(route, ['id', 'from', 'to', 'avoid', 'radius'], 'route ' + id);
    requireLayout(nodes.has(from) && nodes.has(to), id + ' needs known from and to road node IDs');
    const avoid = layers(route.avoid, id + '.avoid').sort();
    number(radius, id + '.radius', 0);
    const key = JSON.stringify([avoid, radius]);
    if (!graphs.has(key)) graphs.set(key, roadGraph(edges, nearby, avoid, radius));
    const { adjacency, blocked } = graphs.get(key);
    const path = connect(route, adjacency);
    if (!path) {
      issues.push({ code: 'unreachable', id, from, to });
      // Highlight obstacles on one potential connection, never an unrelated branch.
      if (blocked.length) for (const { block } of connect(route, adjacency, true) ?? []) if (block) obstructions.add(block);
    }
    return { id, reachable: !!path, via: path?.map(hop => hop.edge) ?? [], blocked };
  });
  return { ok: !issues.length, issues, routes: paths, svg: opts => layoutSvg(shapes, issues, obstructions, opts) };
}
