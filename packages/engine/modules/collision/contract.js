// What any colliders module must provide (fields: see gameplay/inventory.contract.js; shared check: @threedog/tools/contract).
// engine.colliders is the one registry of what stops things and the one place to ask. Public: add({ shape, at, ... }) (one verb; handle.remove()), walkable, lineClear, sweep, overlap.
// Upright shapes (circle, box turned about Y, segment, field) are the grid half; tilted boxes and balls go to `solids`, the physics module (rigid attaches itself, so a game without rigid has no
// tilted shape), and every query answers from both. A game's own voxel grid or BVH that passes this contract takes the slot with engine.use(mine(), { replaces: 'colliders' }).
// `internal` is what the engine's own modules call and a game does not: walkableAt / blockedAt / resolve (characters, NPC avoidance), groundWalkable (the path worker's tiles),
// cameraDistance (the follow camera's arm), forEachStatic / mirror (rigid and nav copy the upright colliders). They may change without a CHANGELOG line. A replacement provider needs them too.
// `colliders.solids` is a hookup and not a method: rigid sets it to itself on start (RigidBodies.js, undone on dispose) and Collision reads it for the tilted half of sweep / overlap / lineClear
// (solidSweep, solidRay, solidBlocksLine, ...); null while there is no physics. Fields: version and blockedVersion go up when colliders change (cached paths resample),
// grid is what the path worker queries, solids is the tilted-shape holder.
//   sweep(from, to, { radius, passes })  move a ball from there to there: null when clear, else the first hit { point, normal, distance }; point is the ball's centre at the hit,
//                                        normal the world direction out of what it hit. Starting in contact and moving out is clear. Sweep from the middle of a body, not its feet
//   overlap(at, { radius, passes })      is a ball here inside something solid? true / false
// Not here: volumetric paths (rule characters.path).
export default {
  name: 'colliders',
  describe: true,
  api: ['add', 'walkable', 'lineClear', 'sweep', 'overlap'],
  internal: ['walkableAt', 'blockedAt', 'groundWalkable', 'resolve', 'cameraDistance', 'forEachStatic', 'mirror'],
  ops: [],
  events: [],
  fields: ['version', 'blockedVersion', 'grid', 'solids'],
  saves: {},
  options: {},
  // Who may write where a dynamic body is (design.md section 9). The solver holds it, so the record and the model follow the body and not the other way round
  position: {
    authority: 'solver',
    writers: {
      step: 'the solver, on a fixed step; the record follows through world views',
      setPosition: 'rigid.setPosition or body.setTranslation: a placement, by anyone; it reaches the record on the next fixed step, so a read while frozen is one step late',
      vehicle: 'a seat rides its body: it reads the body and never writes it',
      load: 'a save puts it back',
    },
  },
  probe: { setup: [], emits: [], state: null },
};
