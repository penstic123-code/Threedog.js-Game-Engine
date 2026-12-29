# @threedog/arch

Generate road networks, buildings, dungeons and WFC layouts, or check a planned edit before placing any meshes. Install with compatible `three` and `threedog` peers. Import a subpath for only the feature you need.

## Inspect placements

```js
import { inspectLayout } from '@threedog/arch/layout';

const report = inspectLayout({
  sites: [
    { id: 'bed', layer: 'crop', position: [4, 0, 4], size: [3, 2] },
    { id: 'plot', layer: 'soil', position: { x: 4, z: 4 }, size: [8, 6] },
    { id: 'shed', layer: 'building', position: [7, 0, -3], size: [2, 2], yaw: 0.15 },
  ],
  roads: [{ id: 'lane', from: 'home', to: 'work', a: [0, 0], b: [10, 0], width: 2 }],
  rules: {
    crop: { inside: ['soil'], avoid: ['building', 'road'], gap: 1, maxSlope: 15, groundTolerance: 0.1 },
    building: { avoid: ['road'] },
  },
  height: (x, z) => 0.01 * x,
  routes: [{ id: 'walk', from: 'home', to: 'work', radius: 0.35, avoid: ['building'] }],
});
console.log(report.ok, report.issues, report.routes);
const drawing = report.svg({ layers: ['road', 'building', 'crop'], labels: true });
// Save drawing as an SVG, or toggle its data-layer groups. +Z points down.
```

- Run after generating the layout or moving a site. The report is a snapshot. No engine, DOM, device or simulation tick is required. All distances use the same units.
- Give each site, road and route a different ID. Use the footprint centre and the **bottom** Y. A supplied Object3D gives a world position only. Provide world size and yaw explicitly. An omitted size gives a point, or use `radius` for a disk.
- Rules apply to layers you name. `inside` requires one containing footprint, e.g. ore within rock. `avoid` counts touching as overlap. A positive gap adds a setback.
- To require an exposed vein within a metre of rock, use `ore: { near: [{ layer: 'rock', within: 1 }] }`. Count other footprints by edge distance. Specify `min` (default 1) and `max` for resource density. To cap neighbours on the same layer, use `min: 0` and your chosen maximum.
- Ground checks sample centre and eight boundary points. Slope is the steepest sampled point pair in degrees. A narrow ridge can be missed. Use the same height function as the world and confirm collisions in the running game.
- Pass `generateRoadNetwork(...).edges` directly or supply straight road segments. Setbacks include sidewalks. Travel follows two-way centre lines between shared node IDs. A crossing alone does not create a junction. A route needs a wide enough carriageway and room for the actor's radius. `via` is one connecting sequence. `blocked` lists all rejected edges for that actor profile, including unrelated branches. The SVG circles unreachable endpoints and marks obstacles on one potential connection. A disconnected graph has no such connection. This check does not simulate doors, steering, slopes or off-road detours.
