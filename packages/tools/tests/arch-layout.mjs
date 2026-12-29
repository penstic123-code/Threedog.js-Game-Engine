import assert from 'node:assert/strict';
import { Group, Object3D } from 'three';
import * as arch from '@threedog/arch';

export const name = 'arch-layout: terrain, ground contact, road clearances, zoning, alternate paths and SVG layers';
export async function run({ check }) {
  const { inspectLayout, generateRoadNetwork } = arch;
  assert.equal(typeof inspectLayout, 'function');
  const site = (id, layer, x, z, size) => ({ id, layer, position: [x, 0, z], size });
  const square = site('cairn', 'rock', 0, 8, [4, 4]);
  const vein = { id: 'ore', layer: 'mineral', position: [1.5, 0, 8], radius: 1 };
  const plot = site('plot', 'field', 0, 2, [4, 1]);
  const road = (id, from, to, a, b) => ({ id, from, to, a, b, width: 2, sidewalkWidth: 0.25 });
  const lane = road('lane', 'home', 'work', [-5, 0], [5, 0]);
  const original = {
    sites: [square, vein, plot], roads: [lane],
    rules: { mineral: { inside: ['rock'] }, field: { avoid: ['road'], gap: 0.5 } },
  };
  const before = JSON.stringify(original);
  const report = inspectLayout(original);
  assert.equal(JSON.stringify(original), before);
  assert.deepEqual(report.issues.map(v => v.code).sort(), ['clearance', 'outside']);
  assert.equal(report.issues.find(i => i.id === 'plot').other, 'lane');
  assert.equal(report.issues.find(i => i.id === 'plot').value, 0.25);
  vein.position[0] = 1;
  plot.position[2] = 2.25;
  assert.ok(inspectLayout(original).ok);
  plot.yaw = Math.PI / 2;
  assert.equal(inspectLayout(original).issues[0].code, 'overlap');
  check('inside checks the full footprint, setback includes sidewalks, rotation and exact threshold', true);

  const ledge = site('cliff', 'rock', 3.4, 8, [2, 2]);
  const near = { sites: [square, ledge, vein], rules: { mineral: { near: [{ layer: 'rock', within: 0.5, min: 1, max: 1 }] } } };
  vein.radius = 0;
  vein.position[0] = 2.25;
  const crowded = inspectLayout(near).issues[0];
  assert.deepEqual([crowded.code, crowded.count, crowded.layer], ['density', 2, 'rock']);
  ledge.position[0] = 8;
  assert.ok(inspectLayout(near).ok);
  vein.position[0] = 2.51;
  assert.equal(inspectLayout(near).issues[0].count, 0);
  assert.ok(inspectLayout({ ...near, rules: { rock: { near: [{ layer: 'rock', within: 0.5, min: 0, max: 0 }] } } }).ok);
  check('resource counts use distance between footprint edges and exclude the subject itself', true);

  const tilted = site('shed', 'building', 0, 0, [2, 4]);
  const opts = { sites: [tilted], rules: { building: { maxSlope: 20, groundTolerance: 0.2 } }, height: x => x };
  const r = inspectLayout(opts);
  assert.deepEqual(r.issues.map(i => i.code).sort(), ['buried', 'floating', 'slope']);
  assert.ok(Math.abs(r.issues.find(i => i.code === 'slope').value - 45) < 1e-6);
  assert.ok(inspectLayout({ ...opts, height: () => 0.1 }).ok);
  const over = inspectLayout({ ...opts, height: (x, z) => x === 0 && z === 0 ? 1 : 0 });
  assert.ok(over.issues.some(i => i.code === 'buried'), 'sample the center too');
  check('terrain edits flag grade and both sides of ground contact, including interior samples', true);

  const route = { id: 'commute', from: 'home', to: 'work', radius: 0.3, avoid: ['building'] };
  const shed = site('shed', 'building', 0, 0, [1, 2]);
  const commute = { sites: [shed], roads: [lane], routes: [route] };
  const blocked = inspectLayout(commute);
  assert.equal(blocked.issues[0].code, 'unreachable');
  assert.deepEqual(blocked.routes[0].blocked, [{ road: 'lane', by: ['shed'] }]);
  commute.roads.push(road('north', 'home', 'pass', [-5, 0], [0, 6]), road('south', 'pass', 'work', [0, 6], [5, 0]));
  const detour = inspectLayout(commute);
  assert.equal(detour.ok, true);
  assert.deepEqual(detour.routes[0].via, ['north', 'south']);
  commute.roads[1].width = 0.4;
  assert.equal(inspectLayout(commute).ok, false);
  shed.position[0] = 9;
  assert.deepEqual(inspectLayout(commute).routes[0].via, ['lane']);
  check('a moved building reopens a route and a real alternative keeps it connected', true);

  const bridge = road('bridge', 'hill', 'valley', [0, -4], [0, 4]);
  const cross = inspectLayout({ roads: [lane, bridge], routes: [{ ...route, to: 'hill' }] });
  assert.equal(cross.routes[0].reachable, false);
  assert.equal(cross.routes[0].blocked.length, 0);
  check('a crossing with separate node IDs is not an intersection', true);

  const remote = road('remote', 'port', 'store', [20, 0], [30, 0]);
  const crate = site('crate', 'building', 25, 0, [1, 1]);
  const separate = inspectLayout({ sites: [crate], roads: [lane, bridge, remote], routes: [{ ...route, to: 'hill' }] });
  assert.deepEqual(separate.routes[0].blocked, [{ road: 'remote', by: ['crate'] }]);
  assert.doesNotMatch(separate.svg(), /data-id="(remote|crate)" data-issue="true"/);
  assert.match(separate.svg(), /data-node="home"/);
  assert.match(separate.svg(), /data-node="hill"/);
  assert.doesNotMatch(separate.svg({ layers: ['building'] }), /data-node=/);
  assert.doesNotMatch(detour.svg(), /data-node=|data-issue="true"/);
  const both = inspectLayout({ sites: [crate, tilted], roads: [lane, remote], routes: [route] });
  assert.match(both.svg(), /data-id="lane" data-issue="true"/);
  assert.match(both.svg(), /data-id="shed" data-issue="true"/);
  assert.doesNotMatch(both.svg(), /data-id="(remote|crate)" data-issue="true"/);
  check('the drawing does not blame unrelated obstructions for a route failure', true);

  // A different layer vocabulary, a live hierarchy and two clearance profiles.
  const gantry = new Group(), load = new Object3D();
  gantry.position.set(18, 1, -6);
  gantry.add(load);
  load.position.set(2, 0, 1);
  const aisle = {
    roads: [{ id: 'link', layer: 'belt', from: 'in', to: 'out', a: [16, -6], b: [24, -6], width: 2 }],
    sites: [{ id: 'cargo', layer: 'movable', position: load, size: [1, 1] }],
    routes: [0.3, 0.7].map((radius, i) => ({ id: 'robot' + i, from: 'in', to: 'out', radius, avoid: ['movable'] })),
  };
  const firstPass = inspectLayout(aisle);
  assert.deepEqual(firstPass.routes.map(r => r.reachable), [true, false]);
  assert.deepEqual(firstPass.routes[1].blocked, [{ road: 'link', by: ['cargo'] }]);
  gantry.position.z += 2;
  assert.ok(inspectLayout(aisle).ok);
  assert.equal(firstPass.ok, false);
  assert.equal(load.parent, gantry);
  check('custom layers follow a moved parent in world space and keep actor radii independent', true);

  const generated = generateRoadNetwork({ seed: 23, width: 80, depth: 80 });
  const first = generated.edges[0];
  assert.ok(inspectLayout({ roads: generated.edges, routes: [{ ...route, from: first.from, to: first.to }] }).ok);
  const w = { id: 'wolf<&"', layer: 'habitat', position: { x: 0, z: 0 }, radius: 1 };
  const audit = inspectLayout({ sites: [w], roads: [lane], rules: { habitat: { avoid: ['road'] } } });
  const svg = audit.svg({ labels: true });
  assert.match(svg, /wolf&lt;&amp;/);
  assert.ok(!svg.includes('wolf<&') && !/NaN|Infinity/.test(svg));
  assert.ok(audit.svg({ layers: ['habitat'] }).includes('data-layer="habitat"'));
  assert.ok(!audit.svg({ layers: ['habitat'] }).includes('data-layer="road"'));
  assert.ok(!/NaN|Infinity/.test(inspectLayout({}).svg()));
  check('native road output fits directly, report SVG filters layers and escapes IDs', true);

  assert.throws(() => inspectLayout({ sites: [{ id: 'tree', layer: 'tree', position: [0, 0, 0], raduis: 1 }] }), /raduis.*radius/);
  const bare = { ...lane };
  delete bare.sidewalkWidth;
  assert.throws(() => inspectLayout({ roads: [{ ...bare, sideWalkWidth: 1 }] }), /sideWalkWidth.*sidewalkWidth/);
  assert.ok(inspectLayout({ sites: [{ ...w, biome: 'snow' }], roads: [{ ...lane, lanes: 2 }] }).ok);
  check('footprint typos are diagnosed without rejecting project metadata', true);

  for (const invalid of [
    { sites: [plot, plot] }, { sites: [{ ...plot, yaw: NaN }] }, { sites: [{ ...plot, size: [1, -1] }] },
    { sites: [{ ...plot, size: [2, NaN, 2] }] }, { sites: [{ ...plot, position: [0, 0, 0, 0] }] },
    { sites: [{ ...w, radius: Infinity }] }, { ...opts, height: () => NaN }, { ...opts, height: undefined },
    { roads: [{ ...lane, b: lane.a }] }, { roads: [lane, road('bad', 'home', 'other', [-4, 0], [1, 1])] },
    { roads: [lane], routes: [{ ...route, from: 'missing' }] },
    { roads: [lane], routes: [{ ...route, raduis: 2 }] },
    { roads: [lane], routes: [{ ...route, radius: null }] },
    { sites: [w], rules: { habitat: { avoid: 'road' } } },
    { sites: [w], rules: { habitat: { avoid: null } } }, { plots: [w] }, { sites: [], height: 2 },
    { sites: [w], rules: { habitat: { near: [{ layer: 'road', within: 1, min: 2, max: 1 }] } } },
    { sites: [w], rules: { habitat: { near: [{ layer: 'road', within: -1 }] } } },
    { sites: [w], rules: { habitat: { near: [{ layer: 'road', within: 1, minimum: 2 }] } } },
  ]) assert.throws(() => inspectLayout(invalid), /layout/i);
  check('bad input fails before a misleading all-clear', true);
}
