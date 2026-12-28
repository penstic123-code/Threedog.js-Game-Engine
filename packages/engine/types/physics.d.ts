// Collision, real physics, camera.
import type { Object3D, Vector3, DirXZ, Vec3Like, Ease, Handle, PositionLike } from './common.js';
import type { Engine, ModuleDef } from './core.js';
import type { Input } from './generated/core/input/Input.js';
import type { Character } from './gameplay.js';

// ======================================================================
// The collider registry and its queries: colliders() → engine.colliders
// ======================================================================

export interface CollidersOptions {
  /** A camera above this height (meters) is not considered blocked by trees, default 5 */
  canopyHeight?: number;
  /** Margin between the camera and obstacles (meters), default 0.5 @experimental */
  cameraPad?: number;
  /** Nearest camera distance (meters), default 1.5 */
  cameraMin?: number;
  /** Height above the water surface (meters) at which it counts as walkable, default 0.2 @experimental */
  walkableWaterMargin?: number;
  /** What camera occlusion checks: 'both' (default) | 'colliders' | 'meshes' = static meshes registered with engine.rays.addStatic(mesh, { occluder: true }) */
  cameraOcclusion?: 'colliders' | 'meshes' | 'both';
}
/** Circle collider: center x/z, radius r, height h (meters), occ false when added with occluder: false */
export interface CircleCollider { x: number; z: number; r: number; h: number; occ: boolean; /** its layer option */ ly?: string }
/** Box collider: center x/z, half width hw, half depth hd, rotation around Y rot (radians), height h, bottom height y (meters), occ as in CircleCollider */
export interface BoxCollider { x: number; z: number; hw: number; hd: number; rot: number; h: number; y?: number; occ: boolean; [k: string]: any }

/** Options shared by every upright shape (meters, radians) */
interface UprightColliderOptions {
  /** false: walkers are still stopped but the follow camera's occlusion check ignores it (forest trunks the camera may pass through). Default true */
  occluder?: boolean;
  /** A name: movers whose passes list names it go through it (walking, paths, navmesh), every other mover is stopped, e.g. a gate only some characters use. Omitted: it stops every mover. Sight lines and the camera ignore it */
  layer?: string;
}
/** What engine.colliders.add takes: `shape` picks the form. Upright shapes and fields live in the grid (whole map); a tilted box and a ball are held by the physics module (rigid()) */
export type ColliderSpec =
  /** Upright cylinder (pillar, statue, campfire): radius default 0.5, height default 6 */
  | ({ shape: 'circle'; position: PositionLike; radius?: number; height?: number } & UprightColliderOptions)
  /** A box. rotation a number = about Y (upright: house, fence), size default [2, 6, 2], y = bottom height (omitted: sits on the ground). rotation [x, y, z] radians or a quaternion = tilted (needs rigid(); no layer) */
  | ({ shape: 'box'; position: PositionLike; size?: [number, number, number]; rotation?: number; y?: number; /** false: engine.rays does not hit this box through the colliders (its owner, like a tile grid, answers rays for it itself). Default true */ rays?: boolean } & UprightColliderOptions)
  | { shape: 'box'; position: PositionLike; size: [number, number, number]; rotation: [number, number, number] | { x: number; y: number; z: number; w: number }; friction?: number }
  /** A thin wall from `at` to `to` (fence): thickness default 0.3, height default 6. A gap between two segments is a gate */
  | ({ shape: 'segment'; position: PositionLike; to: PositionLike; thickness?: number; height?: number; y?: number } & UprightColliderOptions)
  /** A sphere, held by the physics module (needs rigid()) */
  | { shape: 'ball'; position: PositionLike; radius: number; friction?: number }
  /** Ground that stops walkers where fn(x, z) is true (river, lava); fn must be pure (same answer for the same (x, z)); reading engine.ground in it is fine. Paths cache the answers, so give bounds */
  | { shape: 'field'; fn: (x: number, z: number) => boolean; bounds?: { minX: number; maxX: number; minZ: number; maxZ: number } };

/** A hit of colliders.sweep */
export interface SweepHit {
  /** The ball's center at the hit */
  point: Vector3;
  /** World direction out of what it hit */
  normal: Vector3;
  /** How far the ball got (meters) */
  distance: number;
}

/** engine.colliders: the one registry of what stops things (walkers, the camera, paths, bodies) and its queries, which answer from the grid and from Rapier together. Real physics is a separate module, engine.rigid */
export interface Colliders {
  /** What camera occlusion checks (see CollidersOptions.cameraOcclusion) @experimental */
  cameraOcclusion: 'colliders' | 'meshes' | 'both';
  /** +1 each time a static collider is added or removed @experimental */
  version: number;
  /** Register a collider; the one verb for every shape (see ColliderSpec). Returns a handle { remove() }. @example engine.colliders.add({ shape: 'box', position: house, size: [6, 6, 4], rotation: 0.3 }) */
  add(spec: ColliderSpec): Handle;
  /** @internal Is a character of this radius touching field ground at (x, z) */
  blockedAt(x: number, z: number, radius?: number): boolean;
  /** @internal Iterate all upright colliders */
  forEachStatic(fn: (type: 'box' | 'circle', data: any) => void): void;
  /** @internal Keep an outside copy of the upright colliders in step (physics colliders, navmesh obstacles) */
  mirror<P>(fns: { add(type: 'box' | 'circle', data: any): P; remove(piece: P, data: any): void }): { sync(): boolean; clear(): void; readonly size: number };
  /** Whether someone can stand at this position (for pathfinding): not in water, not too steep, not inside an obstacle. radius is the character radius (meters, default engine.control.movement.radius), passes the collider layers it goes through */
  walkable(position: PositionLike, opts?: { radius?: number; passes?: string[] }): boolean;
  /** @internal walkable with plain numbers, allocating nothing (A* inner loops); radius defaults to engine.control.movement.radius; y picks the floor; passes as in walkable */
  walkableAt(x: number, z: number, radius?: number, y?: number, passes?: readonly string[]): boolean;
  /** Line of sight with height: is the 3D segment a -> b free of boxes, circles and terrain trees? radius fattens the line; field ground (water) is ignored. Give eye heights in a / b */
  lineClear(a: PositionLike, b: PositionLike, opts?: { radius?: number; /** who is looking (names the line in the event trace) */ who?: string }): boolean;
  /** Is a ball of radius (default 0.01) at this position inside something solid: upright colliders and terrain trunks anywhere, the physics world where it is built */
  overlap(position: PositionLike, opts?: { radius?: number; passes?: string[] }): boolean;
  /** Move a ball (radius default 0.01, a ray) from there to there: null when clear, else the first hit { point, normal, distance }. Sees upright colliders and trunks on the whole map and the physics world where it is built; the nearest wins */
  sweep(from: PositionLike, to: PositionLike, opts?: { radius?: number; passes?: string[] }): SweepHit | null;
}

// ======================================================================
// Real physics rigid() → engine.rigid
// ======================================================================

export interface RigidOptions {
  /** How many rings of chunks around each physics stream source get terrain colliders, integer 0 to 32, default 1. A body outside them freezes until the player comes near (entry.enabled false, describe().rigid.frozen), because it would fall through the ground: raise this for a car or ball that must keep moving far away */
  terrainRing?: number;
  /** Whether there is buoyancy, default true */
  buoyancy?: boolean;
  /** Density of the water (kg/m3) buoyancy pushes with. A body's density is its mass over the volume of its model's box: wood (600) floats about 60 % under, iron sinks; default 1000 @experimental */
  waterDensity?: number;
  /** Drag in water, default 2.5 @experimental */
  waterDrag?: number;
  /** The flat plane at y = 0 when the ground has no collision of its own, default true. false: only your own bodies and colliders are there (a sky of islands) */
  fallbackFloor?: boolean;
}
/** Parameters for adding a physics body */
export interface RigidBodyOptions {
  /** Stable id (e.g. the world record id): saves keep this body's pose, rotation, velocities and sleep under it, and a load hands them back to the body with this id, also one built after the load. Without an id the body is not saved. Unique among live bodies and vehicles */
  id?: string;
  /** Mass (kilograms), default 1 */
  mass?: number;
  /** Friction, default 0.7 */
  friction?: number;
  /** Restitution 0–1, default 0.1 */
  restitution?: number;
  /** Linear damping, default 0.05 */
  damping?: number;
  /** Angular damping, default 0.1 */
  angularDamping?: number;
  /** Fixed in place (only blocks other things) */
  fixed?: boolean;
}
/** Parameters of add(): the shape picks which of size / radius means something (a hull needs neither) */
export type RigidAddOptions =
  | (RigidBodyOptions & {
    /** 'box' (default), 'ball' or 'hull' (convex hull wrapped around the model's visible meshes: rocks, barrels) */
    shape?: 'box';
    /** Size [width, height, depth] (meters); if omitted, taken from the model's bounding box */
    size?: number[];
  })
  | (RigidBodyOptions & {
    shape: 'ball';
    /** Radius (meters); if omitted, taken from the model's bounding box */
    radius?: number;
  })
  | (RigidBodyOptions & { shape: 'hull' });
/** A physics body (the handle returned by add) */
export interface RigidEntry extends Handle {
  /** The id it was added with (saves name it by this), undefined without one */
  readonly id?: string;
  /** Rapier rigid body (translation(), mass(), setLinvel()…); newGame / a load rebuild the world, so read entry.body again instead of keeping it */
  body: any;
  /** Rapier collider */
  collider: any;
  /** The matching three.js model (position is written by physics every step) */
  mesh: Object3D;
  /** Same as mesh */
  object: Object3D;
  /** Whether it is being simulated: false while it is outside the terrain colliders (rigid({ terrainRing })), where it would fall through the ground */
  enabled: boolean;
  /** Volume (cubic meters, used for buoyancy) */
  volume: number;
  damping: number;
  angularDamping: number;
  wet?: boolean;
  /** Remove this rigid body (the model was passed in by you and is not deleted; call engine.remove(entry.object) when done). Casting / receiving shadows follows the model's own castShadow / receiveShadow */
  remove(): void;
}

/** Options of engine.rigid.ragdoll @experimental */
export interface RagdollOptions {
  /** A push (kg*m/s) on the part nearest position, else on the root part. A hit stronger than the part can take spreads to the whole body, total momentum unchanged */
  impulse?: Vec3Like;
  /** Where the push lands (world) */
  position?: PositionLike;
  /** Humanoid graph only: part -> bone name or bone, over the auto-detection. Parts: hips, chest, head, upperArmL, lowerArmL, upperArmR, lowerArmR, upperLegL, lowerLegL, upperLegR, lowerLegR */
  bones?: Record<string, string | Object3D>;
  /** Part or kind ('lowerLeg', 'upperArm', 'chest', 'head'...) -> [min, max] radians from the bind pose: bend forward (a knee: backward), side, twist along the bone */
  limits?: Record<string, { bend?: [number, number]; side?: [number, number]; twist?: [number, number] }>;
  /** Whole body, kg (default the graph's; humanoid 70). The graph's proportions stay */
  mass?: number;
}

/** One part of a ragdoll graph, the value of the rule 'ragdoll.graph': { body: { bone: 'Spine' }, tail: { bone: 'Tail1', parent: 'body', mass: 2 } } @experimental */
export interface RagdollPart {
  /** Bone name or bone */
  bone: string | Object3D;
  /** The part this one hangs from; its bone must be above this bone. Exactly one part has none: the root, which leads the body */
  parent?: string;
  /** Range of motion, [min, max] radians from the bind pose; default loose (45° bend and side, 30° twist) */
  limits?: { bend?: [number, number]; side?: [number, number]; twist?: [number, number] };
  /** kg; default 70 shared equally */
  mass?: number;
  /** The part this bone points at; default the middle of its child parts, then its first child bone. 'top' measures it from the mesh along up (a head) */
  end?: string;
  /** Which way a positive bend moves the tip, in bind space; default [0, 0, 1] */
  forward?: Vec3Like;
  /** Fallback for forward and the direction of end: 'top'; default [0, 1, 0] */
  up?: Vec3Like;
  /** Name shared by several parts, so one limits entry of rigid.ragdoll covers them ('leg') */
  kind?: string;
}

/** What engine.rigid.ragdoll returns. remove() gives the character back; safe to call twice @experimental */
export interface Ragdoll extends Handle {
  /** False once removed (remove(), a load, the character deleted) */
  readonly active: boolean;
  /** Every part is at rest (asleep or frozen). Nothing is written to the bones then, so a game's own bone write stays */
  readonly settled: boolean;
  /** Part name -> its rigid entry: entry.body for forces, entry.object is the bone; engine.rays.cast hits carry the same entry. The bones stay plain three.js */
  readonly parts: Record<string, RigidEntry>;
}

/** engine.rigid (real physics; bodies can only be added after start(), or in the engine:ready event) */
export interface RigidBodies {
  /** Is the physics engine ready (downloaded and initialized at start()) */
  readonly ready: boolean;
  /** The Rapier library itself: its shape follows the Rapier version @experimental */
  rapier: any;
  /** The Rapier world: its shape follows the Rapier version @experimental */
  world: any;
  /**
   * Add one dynamic body for a model: shape 'box' (default), 'ball' or 'hull'. Physics is ready after engine.start() (or on engine:ready): called before, it throws in development, a
   * release build warns once and returns null
   * @example engine.rigid.add(crate, { mass: 5 }); engine.rigid.add(ball, { shape: 'ball', radius: 0.4 });
   */
  add(mesh: Object3D, opts?: RigidAddOptions): RigidEntry | null;
  /**
   * Turn a skinned character limp in one call; rd.remove() returns it to animation. who: a Character, an NPC handle, a character id or a skinned Object3D.
   * Its mover, animator, capsule and camera yield until then; calling again on the same one pushes it again and returns the same ragdoll.
   * Not saved: any load ends it. A skeleton it cannot read throws, naming the missing parts. The rule 'ragdoll.graph' (per character id) gives the parts: 'humanoid' (default),
   * Record<string, RagdollPart> for any other body, a function (facts: { character, root, mesh }, engine) => one of those, or false for no ragdoll (returns null). @experimental
   */
  ragdoll(who: any, opts?: RagdollOptions): Ragdoll | null;
  /** Give it a push: impulse vector impulse (Vector3 / [x, y, z] / { x, y, z }), e.g. impulse(ball, [0, 3, 5]). Wakes a sleeping body first (an explosion: recipe 13 §5) */
  impulse(entry: RigidEntry, impulse: Vec3Like): void;
  /** Teleport to position (velocity is zeroed) */
  setPosition(entry: RigidEntry, position: PositionLike): void;
  /** All vehicles @experimental */
  vehicles: Vehicle[];
  /**
   * Turn a model into a wheeled vehicle (Rapier ray-cast vehicle controller: cars, karts, carts); remove it with vehicle.remove() (anyone inside gets out
   * first). Before physics is ready it throws in development (release: warns, null), like add. Boats, mounts and mechs are the game's own objects with the same seat interface
   */
  addWheeled(mesh: Object3D, opts: VehicleOptions): Vehicle | null;
  /** Statistics */
  readonly stats: { bodies: number; active: number; colliders: number };
}

// ---------- Vehicles ----------
/** A wheel: position relative to the body (meters), radius (meters), steer can steer, drive is powered, object is the wheel model that spins */
export interface VehicleWheel { position: Vec3Like; radius: number; steer?: boolean; drive?: boolean; object?: Object3D }
/** Parameters of rigid.addWheeled() */
export interface VehicleOptions {
  /** Stable id (default 'vehicle1', 'vehicle2'... in creation order): saves name the player's vehicle and the vehicle's body state by it; give one when the creation order varies */
  id?: string;
  /** Wheels (at least 3) */
  wheels: VehicleWheel[];
  /** Mass (kilograms) */
  mass?: number;
  /** Throttle force, default 800 */
  engineForce?: number;
  /** Brake force, default 20 */
  brakeForce?: number;
  /** Max steering angle (radians), default 0.5 */
  maxSteer?: number;
  /** Suspension: rest natural length (meters), stiffness, damping */
  suspension?: { rest?: number; stiffness?: number; damping?: number };
  /** Seat positions relative to the body (meters): the first drives, the rest ride; each gets out beside its own seat. Default one at the body center */
  seats?: Vec3Like[];
  /** Hide whoever sits in it, default true; false keeps riders visible on their seats, turning with the vehicle (bikes, open carts, karts) */
  hideDriver?: boolean;
  /** Camera distance and height while driving (meters) */
  camera?: { distance?: number; height?: number };
  /** Body collision box size [width, height, depth] (meters); if omitted, taken from the model's bounding box (wheels excluded) */
  size?: number[];
  /** Tire grip, default 1.5 */
  friction?: number;
  /** Distance from the side of the body when getting out (meters), default 0.8 */
  exitOffset?: number;
}
/** A vehicle (returned by rigid.addWheeled, faces the model's +Z). player.enter(vehicle) gets in; with interactions installed, press the interact key nearby to get in / out */
export interface Vehicle extends RigidEntry, Rideable {
  /** Stable id (rigid.addWheeled({ id })); saves name the player's vehicle by it */
  readonly id: string;
  /** Body model (the mesh you passed in) */
  object: Object3D;
  /** Rapier rigid body */
  body: any;
  /** Rapier vehicle controller (DynamicRayCastVehicleController) */
  controller: any;
  wheels: VehicleWheel[];
  seats: number;
  passengers: Character[];
  hideDriver: boolean;
  /** World position of a seat (default 0, the driver's) */
  seatPosition(seat?: number): Vector3;
  /** Where to get out of a seat (outside the door on that seat's side, world coordinates) */
  exitPosition(seat?: number, n?: number): Vector3;
}
/**
 * What character.enter(vehicle) needs from anything it rides (modules/characters/vehicle.contract.js): rigid.addWheeled's car passes it, and so does a
 * game's own boat, horse, mech or lift built on three.js or another physics library.
 */
export interface Rideable {
  /** Stable id when saves should put the player back in it (rigid vehicles have one) */
  readonly id?: string;
  /** What the camera follows while driving */
  object: Object3D;
  /** Current speed (m/s): the driver's moveAmount (animation, describe) */
  readonly speed: number;
  /** Who is driving (null if nobody); character.enter / exit set it */
  driver: Character | null;
  /** Number of seats, driver included (default 1); enter takes the driver seat, else the first free passenger seat */
  seats?: number;
  /** Who rides in the other seats (enter creates the list when missing) */
  passengers?: Character[];
  /** false keeps riders visible on their seats (bikes, open carts); default hidden */
  hideDriver?: boolean;
  /** Camera parameters while driving */
  camera?: { distance?: number; height?: number };
  /** Controls, called every fixed step while driven: throttle -1..1, steer -1..1 (right is positive), brake 0–1; exit calls drive(0, 0, 1) */
  drive(throttle: number, steer: number, brake?: number): void;
  /** World position of a seat (default 0, the driver's; a rider is kept there) */
  seatPosition(seat?: number): Vector3 | Vec3Like;
  /** Where to get out of a seat (world coordinates; rigid cars: outside the door on that seat's side) */
  exitPosition(seat?: number, n?: number): Vector3 | Vec3Like;
}

// ======================================================================
// Skeletal animation state machine Animator (returned by engine.assets.animate)
// ======================================================================

/** Root motion config: true (auto-detect root/hips bone, lock X/Z), bone name, or { bone?, y? } (y: true also locks and extracts vertical delta) */
export type RootMotionOption = boolean | string | { bone?: string; y?: boolean };
/** An animation state: clip is the clip name; or blend is a blend tree (blends several clips by the param parameter); loop: false is a one-shot clip */
export interface AnimatorState {
  /** Clip name (the clip name in the glTF) */
  clip?: string;
  /** Blend tree: at the parameter value at it is fully this clip, in between they blend proportionally, e.g. [{ clip: 'Walk', at: 1.5 }, { clip: 'Run', at: 6 }] */
  blend?: { clip: string; at: number }[];
  /** 2D directional blend space (polar Gradient Band Interpolation), e.g. 4-way or 8-way strafing across [moveX, moveZ] */
  blend2d?: { clip: string; at: readonly [number, number] | [number, number] }[];
  /** Which parameter the 1D blend tree reads (set by anim.set), default 'speed' */
  param?: string;
  /** Which [x, z] parameter pair blend2d reads, default ['moveX', 'moveZ'] (updated automatically on Character) */
  params?: readonly [string, string] | [string, string];
  /** Align the strides of blended clips, default true */
  sync?: boolean;
  /** Loop, default true; with false the anim:end event fires when it finishes */
  loop?: boolean;
  /** Which state a one-shot clip goes to when it finishes */
  then?: string;
  /** go() cannot interrupt it while playing */
  lock?: boolean;
  /**
   * For sync(): gameplay seconds -> clip seconds. A number = the gameplay length the whole clip is stretched over;
   * [[gameT, clipT], ...] = piecewise linear (land the swing on the hit phase). Without it clip seconds = t
   */
  timing?: number | [number, number][];
  /** Pin the root/hips bone local X/Z (and Y when { y: true }) after mixer.update so root motion stays in the capsule; overrides AnimatorOptions.rootMotion */
  rootMotion?: RootMotionOption;
}
/** What an Animator is showing (anim.describe(), describe().player.anim) */
export interface AnimatorInfo {
  state: string | null;
  /** Clip name as written in the state */
  clip: string | null;
  /** Clip seconds */
  time: number;
  /** 0-1 through the clip */
  progress: number;
  /** true while sync() drives it */
  driven: boolean;
  /** Last gameplay t passed to sync (only while driven) */
  t?: number;
  /** Share of each fading state (sums to 1) */
  weights: Record<string, number>;
  /** Active masked animation layers (anim.addLayer) */
  layers?: { name: string; state: string | null; weight: number; bones: number; blendMode?: 'override' | 'additive' }[];
  /** Active IK layers (anim.addAim / addFeet / addLimb / addChain / addSpring) */
  ik?: IkLayerInfo[];
  /** Active morph target weight overrides (anim.setMorph) */
  morphs?: Record<string, number>;
}
/** Animation state machine parameters */
export interface AnimatorOptions {
  /** Default transition seconds, default 0.25 (characters({ animation: { fade } }) for every character) */
  fade?: number;
  /** States: name → state */
  states?: Record<string, AnimatorState>;
  /** Transition seconds for specific pairs: { 'jump>fall': 0.1, '*>idle': 0.3 } */
  transitions?: Record<string, number>;
  /** Initial parameter values */
  params?: Record<string, number>;
  /** Default root motion setting for all states (overridable per state): true, bone name, or { bone?, y? } */
  rootMotion?: RootMotionOption;
  /** Update less often when far or off screen: { near: 30, far: 80 } metres from the camera on the default 50° lens (a narrower lens counts as nearer): every frame / 30 a second / 15 a second; off screen or hidden 7.5 a second, the same at any frame rate, with the summed dt so clip time stays exact. false = every frame; describe().animLod counts the models per tier and gives the seconds between updates (intervals) */
  lod?: false | { near?: number; far?: number };
  /** @internal What a Character lends its animation: rate (time channel scale), ground (feet height with platforms), standing (feet may stand now) */
  carrier?: { rate?: () => number; ground?: (x: number, z: number, y: number) => number; standing?: () => boolean };
}
/** Where a look-at or limb IK layer reaches: an object, a point, [x, y, z], or null to fade out */
export type AimTarget = Object3D | Vector3 | [number, number, number] | null;
/** Bone mask selector for anim.addLayer */
export type BoneMaskSpec = 'upper' | 'lower' | string | string[] | { include: string | string[]; exclude?: string | string[]; subtree?: boolean };
/** Options of anim.addLayer */
export interface MaskLayerOptions {
  name?: string;
  mask?: BoneMaskSpec;
  /** How the layer composes onto the base pose: 'override' (default) slerps/lerps to the clip pose; 'additive' adds rotation/position/scale deltas relative to the bind pose */
  blendMode?: 'override' | 'additive';
  states?: Record<string, AnimatorState>;
  transitions?: Record<string, number>;
  weight?: number;
  fade?: number;
}
/** Handle returned by anim.addLayer */
export interface MaskLayer extends Handle {
  readonly name: string;
  readonly state: string | null;
  go(state: string | null, opts?: { fade?: number }): any;
  action(name: string, opts?: { fade?: number }): any;
  sync(state: string | null, t?: number): any;
  set(opts: { weight?: number; fade?: number }): MaskLayer;
  describe(): { name: string; state: string | null; weight: number; bones: number; blendMode?: 'override' | 'additive' };
}
/** What an IK layer reports (anim.addAim / addFeet / addLimb / addChain / addSpring handles) */
export interface IkLayerInfo { kind: string; bones: string[]; weight: number }
/** A look-at layer (anim.addAim): set() takes what addAim took except bones, weights and forward, which are fixed when it is made; remove() puts the pose back at once */
export interface AimLayer {
  set(opts: { target?: AimTarget; limit?: number; speed?: number; weight?: number; fade?: number }): AimLayer;
  remove(): void;
  describe(): IkLayerInfo;
}
/** A feet layer (anim.addFeet): set() takes what addFeet took except legs and hips, which are fixed when it is made; remove() puts the pose back at once */
export interface FeetLayer {
  set(opts: { reach?: number; far?: number; speed?: number; weight?: number; fade?: number; alignSlope?: boolean; maxTilt?: number; footOffset?: number; ground?: (x: number, z: number, y: number) => number }): FeetLayer;
  remove(): void;
  describe(): IkLayerInfo;
}
/** A two-bone limb IK layer (anim.addLimb): reaches a hand or foot toward target */
export interface LimbLayer {
  set(opts: { target?: AimTarget; pole?: AimTarget; alignRotation?: boolean | import('three').Quaternion | [number, number, number, number]; weight?: number; fade?: number; speed?: number }): LimbLayer;
  remove(): void;
  describe(): IkLayerInfo;
}
/** A multi-bone FABRIK IK layer (anim.addChain): reaches an N-bone chain (bones.length >= 2) toward target */
export interface ChainLayer {
  set(opts: { target?: AimTarget; pole?: AimTarget; iterations?: number; tolerance?: number; weight?: number; fade?: number; speed?: number }): ChainLayer;
  remove(): void;
  describe(): IkLayerInfo;
}
/** A Verlet spring-bone secondary dynamics layer (anim.addSpring): trails parent bone motion for hair, capes, tails, and ribbons */
export interface SpringLayer {
  set(opts: { stiffness?: number; damping?: number; gravity?: Vec3Like; drag?: number; maxAngle?: number; weight?: number; fade?: number }): SpringLayer;
  /** Snap spring bone tips immediately back to the current animated pose (e.g. after a teleport) */
  reset(): SpringLayer;
  remove(): void;
  describe(): IkLayerInfo;
}
/** Skeletal animation state machine (returned by engine.assets.animate(model, config)) */
export declare class Animator {
  constructor(engine: Engine, root: Object3D, opts?: AnimatorOptions);
  /** The animated object */
  root: Object3D;
  /** three.js AnimationMixer */
  mixer: any;
  /** clip name → three.js AnimationAction */
  actions: Map<string, any>;
  /** Current state name */
  state: string | null;
  /** State configuration (states can be added directly) */
  states: Record<string, AnimatorState>;
  /** Parameters (used by blend trees) */
  params: Record<string, number>;
  /** Set a parameter, e.g. set('speed', 3) */
  set(param: string, value: number): this;
  /** Switch to a state ({ fade }: transition seconds); null (dev warning) if there is no such state / clip; ignored while sync() drives a state */
  go(state: string, opts?: { fade?: number }): any;
  /** One-shot clip: state name or clip name, returns to then or the previous state when done; go() cannot interrupt it while playing */
  action(name: string, opts?: { fade?: number }): any;
  /**
   * Gameplay drives the clock: show state at gameplay time t (fixed-step seconds) through its timing.
   * The clip never advances or ends by itself and go() leaves it alone; sync(null) hands control back
   */
  sync(state: string | null, t?: number): any;
  /**
   * Deterministic root motion delta over gameplay interval [fromT, toT], sampled directly from the clip's position VectorKeyframeTrack
   * (independent of render frames and mixer.update). Handles one-shot clamping, looping wrap-around and state timing; rotates by yaw ?? root.rotation.y unless local is true
   * @example const d = anim.rootDelta('roll', prevT, t, { yaw: ch.facing });
   */
  rootDelta(state: string, fromT: number, toT: number, opts?: { yaw?: number; local?: boolean; y?: boolean; out?: { x: number; y: number; z: number } }): { x: number; y: number; z: number };
  /** Whether something holds the animation off (hold()) */
  readonly held: boolean;
  /**
   * Keep the animation off the bones while physics or a game owns them (a ragdoll): the mixer, masks and IK write nothing, attachments still follow the pose.
   * Several holders may stack; the animation runs again when every one has called remove().
   * @example const h = anim.hold();   // physics drives the bones; h.remove() gives them back
   */
  hold(): { remove(): void };
  /** What is showing: state, clip, clip time, progress, driven, weights */
  describe(): AnimatorInfo;
  /**
   * Check the mapping against the action names the game plays: each problem as text with its fix ([] = all will play).
   * @example anim.check(['idle', 'walk', 'attack', 'hurt'])
   */
  check(actions?: string[]): string[];
  /**
   * Look-at IK, the last layer on the clips: a bone or a chain from the body out turns toward target, within limit degrees of the animated pose.
   * Weight 0 leaves the pose exactly; target null looks ahead; forward: the last bone's own front axis when the bind pose does not say (recipe 08 §7)
   * @example const look = npc.anim.addAim({ bones: ['Spine', 'Neck', 'Head'], weights: [0.2, 0.3, 0.5], target: engine.players.local.character.root, limit: 70 });
   */
  addAim(opts: { bones: string | string[]; weights?: number[]; target?: AimTarget; limit?: number; speed?: number; weight?: number; fade?: number; forward?: [number, number, number] }): AimLayer;
  /**
   * Feet on the ground: each [upper, lower, foot] leg bends onto the model's own ground (a Character's includes platforms; off while it jumps or swims,
   * beyond far from the camera, while hidden); the hips lower for the foot that reaches down and ankles tilt onto slopes (alignSlope, maxTilt).
   * @example const feet = engine.players.local.character.anim.addFeet();
   */
  addFeet(opts?: { legs?: string[][]; hips?: string; reach?: number; far?: number; speed?: number; weight?: number; fade?: number; alignSlope?: boolean; maxTilt?: number; footOffset?: number; ground?: (x: number, z: number, y: number) => number }): FeetLayer;
  /**
   * Two-bone limb IK (hands reaching for grips, levers or ledges, or custom legs): pass limb ('leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg') or bones ([upper, mid, end]).
   * @example const grip = anim.addLimb({ limb: 'leftArm', target: foregrip, alignRotation: true });
   */
  addLimb(opts: { bones?: (string | Object3D)[]; limb?: 'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg'; target?: AimTarget; pole?: AimTarget; alignRotation?: boolean | import('three').Quaternion | [number, number, number, number]; weight?: number; fade?: number; speed?: number }): LimbLayer;
  /**
   * Multi-bone FABRIK IK chain (tails, tentacles, spines, mechanical arms): solves bones (length >= 2) toward target with optional pole bias.
   * @example const tail = anim.addChain({ bones: ['Tail.001', 'Tail.002', 'Tail.003', 'Tail.004'], target: [0.5, 1.2, 0.5] });
   */
  addChain(opts: { bones: (string | Object3D)[]; target?: AimTarget; pole?: AimTarget; iterations?: number; tolerance?: number; weight?: number; fade?: number; speed?: number }): ChainLayer;
  /**
   * Verlet spring-bone secondary dynamics (hair, capes, tails, ribbons): trails parent motion with stiffness, damping, gravity and maxAngle clamp.
   * @example const hair = anim.addSpring({ bones: ['Hair.001', 'Hair.002', 'Hair.003'], stiffness: 20, damping: 0.35 });
   */
  addSpring(opts: { bones: (string | Object3D)[]; stiffness?: number; damping?: number; gravity?: Vec3Like; drag?: number; maxAngle?: number; weight?: number; fade?: number }): SpringLayer;
  /**
   * Set or smoothly fade a morph target weight (0..1) across every matching mesh under this model; pass null to release back to baseline/clip.
   * Returns false (with a dev warning) if the morph target name does not exist on the model.
   * @example anim.setMorph('smile', 0.8, { fade: 0.2 }); anim.setMorph('smile', null);
   */
  setMorph(name: string, weight: number | null, opts?: { fade?: number }): boolean;
  /** Read the current weight of a morph target by name (active override or live mesh influence, 0 when absent) */
  getMorph(name: string): number;
  /** Return sorted unique morph target names found on meshes under this model */
  morphNames(): string[];
  /**
   * Bone-mask animation layer (e.g. mask: 'upper' to swing a sword or aim while legs keep running/strafing; blendMode: 'additive' stacks bind-relative deltas).
   * @example const upper = anim.addLayer({ mask: 'upper', states: { slash: { clip: 'Sword_Slash', loop: false } } });
   */
  addLayer(opts?: MaskLayerOptions): MaskLayer;
  /** Stop the per-frame update when no longer needed */
  dispose(): void;
}

// ======================================================================
// Camera → engine.cameras (add a rig, the highest priority is live)
// ======================================================================

/** A camera rig: the plain object engine.cameras.add takes (the built-in followRig / firstPersonRig / fixedRig / topDownRig / shotRig return a factory that makes one) */
export interface CameraRigContract {
  /** The three.js camera this rig owns and moves; the engine copies its pose into engine.camera (an orthographic one becomes engine.camera itself) */
  camera: import('three/webgpu').PerspectiveCamera | import('three/webgpu').OrthographicCamera;
  /** The fov this rig asks for (perspective; null or left out: the scene's base view): the service puts it on the shared base fov while the rig is live */
  fov?: number | null;
  /** A held walking direction that overrides the camera's own (a fixed rig keeps it across a shot change until the key is released), else null */
  heading?(): DirXZ | null;
  /** Only while live or blending: move the camera. input is the player's input source */
  update(dt: number, ctx: { input: Input; player: string; engine: any }): void;
  /** The display centre (a ground point): where the world loads around; default the screen centre's ground point */
  focus?(out: Vector3): Vector3;
  /** Where positional sounds are heard from: fill out.position and out.quaternion (default: the rig's camera). The follow rig: the body's head; top-down: above the ground focus */
  listener?(out: { position: Vector3; quaternion: import('three/webgpu').Quaternion }): void;
  /** The view a switch carries to the next rig: { yaw } is set on the rig that becomes live (the view keeps facing the same way) */
  getView?(): { yaw?: number; [k: string]: any };
  setView?(v: { yaw?: number; [k: string]: any }): unknown;
  /** Became live / no longer live: the mouse lock, a hidden body */
  enter?(): void;
  exit?(): void;
  /** The view a save keeps (yaw, pitch...), by the handle's `name`; load gets it back */
  save?(): any;
  load?(d: any): void;
  /** What describe().camera shows of the live rig */
  describe?(): object;
}
/** What a rig factory returns: engine.cameras.add builds a rig from it, and again on every new playthrough */
export interface CameraRigFactory { make(engine: any): CameraRigContract }
/** A virtual camera: a rig on the stack with a priority */
export interface CameraHandle<R = any> {
  readonly id: string; readonly name: string | null; readonly player: string; readonly priority: number;
  /** The live rig instance (a new playthrough builds a fresh one; the handle stays) */
  readonly rig: R;
  /** Change the priority or blend seconds without removing the camera */
  set(o: { priority?: number; blend?: number | { seconds?: number; ease?: Ease } }): this;
  /** Take the camera out; the next one on the stack becomes live */
  remove(): void;
}
/** engine.cameras: virtual cameras with priority; the highest is live and the others blend in and out */
export interface Cameras {
  /** Default blend seconds of a camera that becomes live, default 0.5 */
  blend: number;
  /** Add a camera. rig: a rig factory such as followRig({ distance: 4 }), or a rig object. player default the local player; name puts its view in the save */
  add<R = any>(rig: CameraRigFactory | CameraRigContract, opts?: { priority?: number; player?: string; blend?: number | { seconds?: number; ease?: Ease }; name?: string }): CameraHandle<R>;
  /** The handle live for a player (the target while blending), or null; default the local player */
  live(player?: string): CameraHandle | null;
  /** The player's output camera, or null for a player without a screen of its own */
  output(player?: string): import('three/webgpu').PerspectiveCamera | import('three/webgpu').OrthographicCamera | null;
  /** Unit direction (x, z) the player's screen points up, from the output camera: walking and aiming read it */
  forward(player?: string): DirXZ;
  /** Unit direction (x, z) the player's screen points right */
  right(player?: string): DirXZ;
  /** The ground point under a screen point (ndc -1..1) of the player's output camera, null when nothing is hit */
  screenToGround(ndcX: number, ndcY: number, player?: string): Vector3 | null;
  /** Every camera: name, player, priority, live, blending */
  list(): { name: string; player: string; priority: number; live: boolean; blending: boolean }[];
  /** Is this rig the live camera of some player */
  isLive(rig: CameraRigContract): boolean;
}


export interface FollowRigOptions {
  /** World units of view height: given, the camera is orthographic (isometric / 2.5D; the wheel then changes size); left out: perspective */
  size?: number;
  /** Field of view (perspective); left out: the scene's base view */
  fov?: number;
  /** The object to follow (or a function returning it); left out: the body of the camera's player */
  target?: Object3D | (() => Object3D | null);
  /** Whose body to follow; left out: the handle's player */
  player?: string;
  /** Which side of the focus the camera sits on (radians), default 0.8: camera = focus + (sin yaw, cos yaw) × distance, it looks along forward() = -(sin yaw, cos yaw). Behind a character facing f: yaw = f + PI */
  yaw?: number;
  /** Pitch angle (radians), default 0.42. Positive = camera above the look point, looking down: the opposite of firstPersonRig's pitch */
  pitch?: number;
  /** Distance (meters), default 13 */
  distance?: number;
  /** Zoom range (meters) */
  minDistance?: number;
  maxDistance?: number;
  /** How high above the character to look at (meters), default 1.4 */
  height?: number;
  /** Follow smoothing, default 10 @experimental */
  smoothing?: number;
  /** Pitch range (radians), default 0.05 to 1.35. The camera never goes below the look point, so the view cannot look up (a tall building's roof stays out of sight); a negative minPitch looks up (recipe 07 section 4b) */
  minPitch?: number;
  /** Upper pitch limit (looking down), default 1.35 (about 77 degrees, not straight down) @experimental */ maxPitch?: number;
  /** Zoom ratio per wheel notch, default 0.1 @experimental */
  zoomStep?: number;
  /** Minimum camera height above the ground (meters), default 1.2 @experimental */
  groundClearance?: number;
  /** How far the camera stays below the walk surface of a floor above the player's own (a cellar's ceiling, the storey above, a bridge deck), meters, default 0.5. The arm is pulled in like by a wall. The ground knows walk surfaces, not how thick a floor is: this covers the floor's thickness plus the near plane, so raise it for thicker floors */
  ceilingClearance?: number;
  /** Lock the pitch angle (top-down games) */
  lockPitch?: boolean;
  /** Over-the-shoulder offset: meters to the right of the target the camera aims (negative = left shoulder), default 0 */
  shoulder?: number;
  /** Click locks the mouse; mouse motion turns the view without dragging (Esc releases), default false */
  pointerLock?: boolean;
  /** The press that locks the mouse is not delivered as Mouse0 / a click (default true); false delivers it too */
  swallowLockClick?: boolean;
  /**
   * What happens when the camera would go below the ground. 'raise': lift it (the view direction changes, so you cannot look up from flat ground);
   * 'shorten': pull it along the arm toward the look point (the view direction is kept, a negative minPitch really looks up); 'none': leave it;
   * a function gets the facts and returns the camera position (or null to keep it). Default: 'shorten' when minPitch < 0, else 'raise'
   */
  ground?: 'raise' | 'shorten' | 'none' | ((facts: FollowCameraGroundFacts) => Vec3Like | null | void);
  /** false: the built-in mouse / stick look and wheel zoom are off, the game drives the view with setView() (default true) */
  mouseLook?: boolean;
  /** Which axes of the followed body the camera follows (default all). A false axis stays where the body was when the rig took it, saved with the view: a side-scroller follows only x. The rig reads the body as drawn this frame, so it stays smooth above 60 fps */
  follow?: { x?: boolean; y?: boolean; z?: boolean };
  /** Hide the followed object from the camera when the camera is closer than this to the look point (meters, 0 = never; default 0.9). The shadow stays */
  hideTargetNear?: number;
  /** Layer used to hide the followed object (0-31), default 30 */
  hideLayer?: number;
  /** Art-pixel rounding, orthographic only: rounds the camera on screen axes, clamps to bounds there first, and decides the view height (buffer height / pixelsPerMeter), so no size with it. Recipe 21 section 4b */
  pixelSnap?: { pixelsPerMeter: number; bounds?: import('./pixel.js').PixelBounds | null };
}
/** What a followRig({ ground: fn }) function receives each frame */
export interface FollowCameraGroundFacts {
  /** Camera position after wall avoidance (a copy) */
  position: Vector3;
  /** The point the camera looks at (target + height + shoulder) */
  lookPoint: Vector3;
  /** Unit arm direction, look point -> camera */
  dir: Vec3Like;
  /** Arm length after walls (m); distance is the wanted one */
  arm: number;
  distance: number;
  /** Ground height under the camera, groundClearance, and a ground query (x, z) => height */
  groundY: number;
  clearance: number;
  surface(x: number, z: number): number;
  rig: FollowRig;
}
/** followRig getView() */
export interface FollowCameraView {
  yaw: number;
  /** Positive = camera above the look point looking down; negative = looking up */
  pitch: number;
  /** Wanted distance; arm is the actual one this frame (after walls and ground) */
  distance: number;
  arm: number;
  lookPoint: Vec3Like;
  /** Unit 3D direction the camera looks along */
  look: Vec3Like;
}
/** Third-person follow camera */
export interface FollowRig extends CameraRigContract, Required<Omit<FollowRigOptions, 'lockPitch' | 'pixelSnap' | 'fov'>> {
  lockPitch?: boolean;
  /** false: no occlusion handling */
  avoidOcclusion?: boolean;
  /** Lock-on framing set by frame() */
  framing: { target: Object3D | Vec3Like; strength: number } | null;
  /** Lock-on framing: turn yaw each frame toward "behind the followed object, looking at target"; mouse yaw is ignored meanwhile; null hands yaw back. strength default 6 (1/s) */
  frame(target: Object3D | Vec3Like | null, opts?: { strength?: number }): void;
  /** Set the view from game code: pitch is clamped to minPitch..maxPitch, distance to the zoom range. Negative pitch looks up. Pair with mouseLook: false to own it every frame */
  setView(view: { yaw?: number; pitch?: number; distance?: number }): this;
  /** The current view: angles, wanted / actual arm, look point and 3D look direction */
  getView(): FollowCameraView;
  /** Actual arm length last frame (after walls and ground), meters */
  readonly arm: number;
}

export interface FirstPersonRigOptions {
  /** The object to follow (or a function returning it); left out: the body of the camera's player */
  target?: Object3D | (() => Object3D | null);
  /** Whose body to follow; left out: the handle's player */
  player?: string;
  /** Eye height above the feet (meters), default 1.6 */
  height?: number;
  /** Field of view (degrees); unchanged if omitted */
  fov?: number | null;
  /** Walking bob amplitude (meters), default 0 (off) */
  headBob?: number;
  /** Bobs per meter, default 0.4 @experimental */
  bobFrequency?: number;
  /** Hide the character itself (its shadow remains), default true @experimental */
  hideTarget?: boolean;
  /** Layer number used for hiding 0–31 */
  hideLayer?: number;
  /** Click to lock the mouse, default true */
  pointerLock?: boolean;
  /** The press that locks the mouse is not delivered as Mouse0 / a click (default true); false delivers it too */
  swallowLockClick?: boolean;
  /** Initial heading (radians) */
  yaw?: number;
  /** Initial look angle (radians), default 0 = level. Positive looks up, negative down: the opposite of followRig's pitch */
  pitch?: number;
  /** Look down / up limit (radians), default -1.45 / 1.45 */
  minPitch?: number;
  /** @experimental */ maxPitch?: number;
  /** Turn range left / right [min, max] (radians), unlimited by default @experimental */
  yawLimits?: number[] | null;
  /** Smoothing of the camera following the body @experimental */
  smoothing?: number;
}
/** First-person camera */
export interface FirstPersonRig extends CameraRigContract, Required<Omit<FirstPersonRigOptions, 'fov'>> {
  /** Eye position */
  eye: Vector3;
  /** Turn toward a world position (Vector3 / object / [x, y, z] / { x, y, z }) */
  lookAt(position: PositionLike): void;
}

/** Fixed shot */
export interface CameraShot {
  /** Camera position */
  position: Vec3Like;
  /** Fixed point to look at (if omitted, it turns its head with the player) */
  lookAt?: Vec3Like;
  /** Turn its head with the player */
  track?: boolean;
  /** Field of view (degrees) */
  fov?: number;
  /** Position used to judge the "nearest shot", defaults to position */
  at?: Vec3Like;
  /** How high above the character to look at (meters) */
  trackHeight?: number;
}
/** fixedRig options; the shot fields (position, lookAt, projection, size...) at the top level are a one-shot form: shots = { main: them } */
export interface FixedRigOptions extends Partial<CameraShot> {
  /** World units of view height: given, every shot is orthographic; left out: perspective */
  size?: number;
  /** The object to track (or a function returning it); left out: the body of the camera's player */
  target?: Object3D | (() => Object3D | null);
  player?: string;
  /** Art-pixel rounding, orthographic only: rounds the camera on screen axes, clamps to bounds there first, and decides the view height (buffer height / pixelsPerMeter), so no size with it. Recipe 21 section 4b */
  pixelSnap?: { pixelsPerMeter: number; bounds?: import('./pixel.js').PixelBounds | null };
  /** Shots: name → shot */
  shots?: Record<string, CameraShot>;
  /** Initial shot name */
  start?: string | null;
  /** Automatic switching: false | 'nearest' (pick the one nearest to the player) */
  auto?: false | 'nearest';
  /** Check interval for automatic switching (seconds) @experimental */
  autoInterval?: number;
  /** How many meters closer a new shot must be to switch (prevents flipping back and forth) */
  hysteresis?: number;
  /** Transition seconds for trigger-zone switches (0 = hard cut) @experimental */
  triggerBlend?: number;
  /** How high above the character a track shot looks (meters) @experimental */
  trackHeight?: number;
  /** Head-follow smoothing @experimental */
  trackSmoothing?: number;
  /** Keep the direction when switching shots until the direction key is released @experimental */
  holdDirection?: boolean;
  /** Transition easing */
  ease?: Ease;
}
/** Fixed-shot camera */
export interface FixedRig extends CameraRigContract {
  /** All shots. A shot stays where it was placed: for a view that pans at a fixed angle use followRig({ mouseLook: false }) (recipe 07 section 6) */
  shots: Record<string, any>;
  /** Current shot name */
  current: string | null;
  auto: false | 'nearest';
  autoInterval: number;
  hysteresis: number;
  triggerBlend: number;
  trackHeight: number;
  trackSmoothing: number;
  holdDirection: boolean;
  ease: Ease;
  /** Add / replace a shot */
  add(name: string, shot: CameraShot): this;
  /** Cut to a shot immediately */
  cut(name: string): void;
  /** Transition smoothly to a shot ({ seconds = 1, ease }); the Promise resolves when done */
  blend(name: string, opts?: { seconds?: number; ease?: Ease }): Promise<void>;
  /** Name of the shot nearest to a point */
  nearest(p: Vector3): string | null;
}

export interface TopDownRigOptions {
  /** The object to follow (or a function returning it); left out: the body of the camera's player */
  target?: Object3D | (() => Object3D | null);
  /** Whose body to follow; left out: the handle's player */
  player?: string;
  /** Camera height above the focus (meters), default 30 */
  height?: number;
  /** Zoom range (meters) */
  minHeight?: number;
  maxHeight?: number;
  /** Pitch down angle (radians, π/2 = straight down), default 0.95 */
  pitch?: number;
  /** Initial horizontal heading (radians) */
  yaw?: number;
  /** Pan speed multiplier @experimental */
  panSpeed?: number;
  /** Drag with the mouse to pan, default true @experimental */
  dragPan?: boolean;
  /** Pan at the screen edge, default false @experimental */
  edgePan?: boolean;
  /** Edge width (fraction of the screen) @experimental */
  edgeSize?: number;
  /** Focus range (meters) */
  bounds?: { minX?: number; maxX?: number; minZ?: number; maxZ?: number } | null;
  /** false: no turning. Default true: declares the actions rotateLeft / rotateRight (no keys; presets.bindings.rtsRotate binds Q / R) */
  rotate?: boolean;
  /** Rotation speed (radians/second) @experimental */
  rotateSpeed?: number;
  /** Zoom ratio per wheel notch @experimental */
  zoomStep?: number;
  /** Smoothing @experimental */
  smoothing?: number;
  /** Field of view (degrees); unchanged if omitted */
  fov?: number | null;
  /** Manual panning is not allowed while following @experimental */
  followLock?: boolean;
  /** Initial focus (position) */
  start?: PositionLike | null;
}
/** Strategy top-down camera */
export interface TopDownRig extends CameraRigContract, Required<Omit<TopDownRigOptions, 'rotate' | 'fov' | 'start'>> {
  /** Is it following target */
  following: boolean;
  /** The point on the ground the view is moving to (focus(out) reads the smoothed one) */
  center: Vector3;
  /** Can it rotate */
  rotate: boolean;
  /** Move the view to position (instant: true skips smoothing) */
  moveTo(position: PositionLike, opts?: { instant?: boolean }): void;
}

/** Fixed-shot switch event */
export interface CameraShotEvent { name: string }

