// Type declarations for the engine L1 + L2 entry (hand-written).
//
// Why: when game code does import ... from 'threedog', TypeScript reads this file instead of index.js,
// so `npm run types` reports a wrong parameter name, a misspelled module name or a call to a missing method on the spot.
// No runtime effect (browsers and Vite use only .js).
//
// Optional L3 gameplay and open-world kit exports live in '@threedog/kits/*' (declared in types/kits-*-internal.d.ts).
// Optional module slots on the Engine interface remain typed so `engine.use(inventory())` + `engine.inventory` stays fully checked.
//
// File layout:
//   packages/engine/types/common.d.ts    shared small types (position, color, easing names)
//   packages/engine/types/core.d.ts      Engine class, event map EventMap, input, i18n, saves, assets, audio, module definition
//   packages/engine/types/world.d.ts     terrain, vegetation, calendar, sky, weather, water types
//   packages/engine/types/physics.d.ts   collision, Rapier physics, the four cameras
//   packages/engine/types/gameplay.d.ts  timeline, level, trigger zones, particles, settings, music, character/NPC, interactions, dialogue, inventory, quests, photo mode,
//                                        clock, story variables, content, flow, objective markers...
//   packages/engine/types/nav.d.ts       navmesh
//   packages/engine/types/generated/     generated from the JSDoc in the JS sources (npm run map, do not edit by hand)
// three.js types come from @types/three (a dependency of this package, version-locked to three), so THREE.* is fully checked.
//
// When the engine's public API changes (new export, changed parameter), update this file too; `npm run types` checks that every export of index.js is declared.

/// <reference path="./types/virtual.d.ts" />
import type { Engine, EngineOptions, ModuleDef, PictureSlot, GroundProvider } from './types/core.js';
import type { Ease, Vector3, PositionLike } from './types/common.js';
import type { Nav, NavOptions } from './types/nav.js';
import type {
  CollidersOptions, Colliders, RigidOptions, RigidBodies, CameraRigFactory, FollowRigOptions, FirstPersonRigOptions,
  FixedRigOptions, TopDownRigOptions,
} from './types/physics.js';
import type { Level, LevelOptions, Decals, DecalsOptions } from './types/gameplay.js';
import type { PostEffect } from './types/generated/render/PostFX.js';

// Types are exported too, so game code can write JSDoc: /** @type {import('threedog').DialogueScript} */
export type { ColorLike, Vec3Like, PositionLike, XZ, DirXZ, Range, EaseName, Ease, Loose, Handle } from './types/common.js';   // a list, not *: three.js's own types come from 'three'
export * from './types/core.js';
export * from './types/world.js';
export * from './types/physics.js';
export type {
  TweenPromise, TweenTo, CameraPose, TimelineStep, TimelinePlayOptions, TimelineOptions,
  LevelOptions, LevelMarker, LevelLoadedEvent, LevelLoadingEvent, LevelFailedEvent, LevelPlayableEvent, LevelUnloadedEvent, Level,
  TriggerPart, TriggerKindPart, TriggerEvent, TriggersOptions, Triggers,
  ParticleOptions, ParticleEmitter, ParticleEffect, TrailOptions, TrailHandle, ParticlesOptions,
  SwarmOptions, SwarmData, SwarmRowFn, SwarmMaker,
  QualityPreset, SettingsTools, SettingsSection, SettingsGraphicsOmitRow, SettingsOptions, Settings,
  MusicTrack, MusicGenerate, MusicStem, MusicCondition, MusicRule, MusicChangeEvent, MusicOptions,
  CharacterRig, CharacterWater, CharacterFacts, CharacterStates, CharacterOptions, FaceMode, MoveRequest, PlayerDrive, PlayerBodyOptions,
  CharacterState, Character, CharacterMotion, ScheduleStop, ScheduleEntry, NpcInteract, NPCOptions, NPC, NPCManager, CharactersApi,
  PathStatus, FindSpawnOptions, CharactersOptions, FindPathOptions,
  ItemChangeResult, InteractPart, InteractKindPart, Interactions, PromptView, InteractionCandidate, InteractionPick, InteractionsOptions,
  DialogueState, DialogueChoice, DialogueNode, DialogueScript, SayPromise, DialogueChannel, BubbleAt, BubbleOptions, BubbleView, Dialogue, DialogueOptions, DialogueView,
  ItemDef, ItemEvent, ItemUseEvent, ItemEntry, PickupEvent, PickupGiveContext, PickupPart, Pickups, PickupsOptions, Container, Inventory, InventoryOptions,
  QuestStep, QuestPart, QuestParallelStep, QuestDef, Quests, QuestLogView, QuestsOptions,
  PhotoShot, PhotoTakeOptions, PhotoOptions, Photo,
  AmbienceOptions, UIWindow, WindowOptions, FocusHandle, FocusNav, UIFocus,
  ModHandle, SharedLayer, ModOptions, ModHolder, SharedRow, Stack, Stacks, Time, Vars,
  ContentRef, ContentConditionDef, ContentLoadOptions, ContentPack, PropDef, Content, ContentTemplateStage, TemplateStageEvent, ContentField, ContentTemplate,
  FlowOptions, FlowStateDef, FlowTransitionOptions, Flow,
  HudOptions, HudMarkerOptions, HudTarget, HudAnchor, HudCounterSpec, HudBarSpec, HudButtonSpec, HudHintSpec, HudMarkerSpec, MarkerPart, Hud, HudHandle, ScreenPoint,
  DecalKindOptions, DecalAddOptions, DecalsOptions, DecalHandle, Decals,
} from './types/gameplay.js';
export * from './types/nav.js';

// ======================================================================
// Core
// ======================================================================

/** three.js itself (the same instance the engine uses; typed by @types/three) */
export * as THREE from 'three/webgpu';

/** Create an engine (core only). canvas is required */
export function createEngine(opts: EngineOptions): Engine;
/** The page's URL query before the engine exists, for createEngine options that depend on it (after createEngine: engine.host.params()) */
export function pageParams(): URLSearchParams;
/** The picture slots: what each one is and which describe('picture').picture.writers names it covers (a name ending in '.' covers everything under it) */
export const PICTURE_SLOTS: Readonly<Record<PictureSlot, { readonly what: string; readonly values: readonly string[] }>>;

// ======================================================================
// L2 Modules (each function returns a module for engine.use())
// ======================================================================

/** One ground slot over several providers: terrain({ part: true }) / level({ part: true }) answer inside their region, higher priority wins where regions overlap. region: (x, z) => boolean | { volume } (asked at y 0); omitted = everywhere */
export function compositeGround(opts: { parts: Array<{ of?: 'terrain' | 'level'; ground?: Partial<GroundProvider>; region?: ((x: number, z: number) => boolean) | { volume: { contains(p: { x: number; y: number; z: number }): boolean } }; priority?: number }> }): ModuleDef<void>;
// Migrated: world() is generated from the JSDoc in modules/world/index.js
export { world } from './types/generated/modules/world/index.js';
export type { World, WorldRecord } from './types/generated/modules/world/World.js';
// Migrated: net() and its transports are generated from the JSDoc in modules/net/
export { net, fakeNetwork, webSocket } from './types/generated/modules/net/index.js';
export type { Net } from './types/generated/modules/net/Net.js';
// grids() is generated from the JSDoc in modules/grid/index.js
export { grids } from './types/generated/modules/grid/index.js';
export type { Grids } from './types/generated/modules/grid/index.js';
export type { Grid, GridRule } from './types/generated/modules/grid/Grid.js';
export type { Layer } from './types/generated/modules/grid/Layer.js';
/** The collider registry and its queries -> engine.colliders */
export function colliders(opts?: CollidersOptions): ModuleDef<Colliders>;
/** Real physics (Rapier) -> engine.rigid (install colliders first) */
export function rigid(opts?: RigidOptions): ModuleDef<RigidBodies>;
/** Third-person follow rig: engine.cameras.add(followRig({ distance: 4 })) */
export function followRig(opts?: FollowRigOptions): CameraRigFactory;
/** First-person rig: engine.cameras.add(firstPersonRig({ fov: 70 }), { priority: 10 }) */
export function firstPersonRig(opts?: FirstPersonRigOptions): CameraRigFactory;
/** Fixed-shot rig: engine.cameras.add(fixedRig({ shots, start })) */
export function fixedRig(opts?: FixedRigOptions): CameraRigFactory;
/** Top-down rig (pan, zoom, rotate): engine.cameras.add(topDownRig({ height: 30 })) */
export function topDownRig(opts?: TopDownRigOptions): CameraRigFactory;
/** A still shot (cutscene, photo, dev pose): engine.cameras.add(shotRig({ position, lookAt, fov }), { priority: 100 }) */
export function shotRig(opts: { position: PositionLike; lookAt?: PositionLike; fov?: number; size?: number }): CameraRigFactory;
/** Hand-built level -> engine.level */
export function level(opts?: LevelOptions): ModuleDef<Level>;
// Migrated: particles() is generated from the JSDoc in modules/particles/Particles.js
export { particles } from './types/generated/modules/particles/Particles.js';
/** Conforming surface decals (bullet holes, footprints, ground rings, stains) -> engine.gfx.decals */
export function decals(opts?: DecalsOptions): ModuleDef<Decals>;
// swarm() and the Swarm class are generated from the JSDoc in modules/swarm/Swarm.js
export { swarm } from './types/generated/modules/swarm/Swarm.js';
// Migrated: music() is generated from the JSDoc in modules/music/Music.js
export { music } from './types/generated/modules/music/Music.js';
// Migrated: timeline() is generated from the JSDoc in modules/timeline/Timeline.js
export { timeline } from './types/generated/modules/timeline/Timeline.js';
/** Navmesh (Recast, for levels) -> engine.nav; once installed, characters.findPath uses it automatically */
export function nav(opts?: NavOptions): ModuleDef<Nav>;
// Migrated: hlod(), gen(), lightPool(), flow() are generated from JSDoc
export { hlod } from './types/generated/modules/hlod/index.js';
export { gen } from './types/generated/modules/gen/index.js';
// Migrated: lightPool() is generated from the JSDoc in modules/lights/index.js
export { lightPool } from './types/generated/modules/lights/index.js';
export { flow } from './types/generated/modules/flow/index.js';

// ======================================================================
// Utilities
// ======================================================================

/** Screen coordinates (-1..1) -> point on the ground; null if the ray misses the ground. maxDistance (meters) left out: the camera's far */
export function screenToGround(engine: Engine, ndcX: number, ndcY: number, opts?: { maxDistance?: number }): Vector3 | null;
/**
 * A grid of numbers (height, moisture, density, walkable...) as a function (x, z) -> value. data[j * width + i] sits at origin + (i, j) * cell.
 * interp 'nearest' = flat steps, 'linear' (default) = bilinear, 'cubic' = smooth (clamp: true avoids overshoot). Outside: edge value, or `outside`.
 */
export function sampleGrid(data: ArrayLike<number>, opts: { width: number; height: number;
  origin?: [number, number]; interp?: 'nearest' | 'linear' | 'cubic'; clamp?: boolean; outside?: number } &
  ({ cellSize: number | [number, number] } | { size: [number, number] })): (x: number, z: number) => number;
/** Name or function -> easing function */
export function ease(e: Ease): (t: number) => number;
/**
 * Warn once about unknown keys in extensible data (your item / record definitions where players or mods add their own fields), with a
 * "did you mean" hint. Options bags go through readParams instead (an unknown key throws in dev). loose only warns on near-misses.
 * @example checkOptions('crops.define()', def, ['grow', 'yield', 'season'], { loose: true });
 * @experimental
 */
export function checkOptions(where: string, opts: object | null | undefined, known: string[], flags?: { loose?: boolean }): void;
/** One field of a params / op args schema: 'int?' or the full form (default implies optional) */
export type ParamSpec = string | { type: string, default?: any, min?: number, max?: number, values?: any[], desc?: string, optional?: boolean };
/**
 * Module options read through a params schema: unknown keys and wrong types throw in dev with the fix, defaults are filled in.
 * Also put params / options on the module definition so engine.dev.catalog(name) shows them (recipes/28-dev-tools.md).
 * @example const o = readParams('magnet', { radius: { type: 'number', default: 2, min: 0 } }, opts);
 */
export function readParams<T extends object = any>(where: string, schema: Record<string, ParamSpec>, opts?: object): T;
/**
 * Every change the engine makes to three.js classes, the game's three.js objects or its renderer (also in describe().threePatches).
 * scope: what it reaches; lost: what stops when it is off (or why it cannot be). off(id) undoes an offable one for the whole page; others throw.
 * @example threePatches.off('shadow-accessors');   // still shadows for wind materials, three's own customDepthMaterial
 */
export const threePatches: {
  list(): { id: string, what: string, scope: string, on: boolean, offable: boolean, lost: string }[];
  off(id: string): void;
};

// ---------- Materials ----------
// Migrated: declarations are generated from the JSDoc in packages/engine/render/materials.js (npm run map), not written by hand here
export { terrainMaterial, mergeColored, applyEffects } from './types/generated/render/materials.js';
export { bakeVertexAO, loft } from './types/generated/render/modeling.js';
export { materialPatches, cloneMaterial } from './types/generated/render/patches.js';

// ---------- UI ----------
// Migrated: declarations are generated from the JSDoc in packages/engine/ui/UI.js, browserUI.js and Focus.js (npm run map), not written by hand here
export { toast, uiFocus, toggleOnKey } from './types/generated/ui/UI.js';
export { createWindow, fadeScreen } from './types/generated/ui/browserUI.js';
// Type PostFX (class in render/PostFX.js): used by engine.gfx.post in Engine, and exported publicly
export type { PostFX, PostEffect } from './types/generated/render/PostFX.js';

/** lightShaft options: shape and look are the game's; nothing here has a finished look */
export interface LightShaftOptions {
  /** Follow this light every frame: a SpotLight gives position, aim, cone width and colour; a DirectionalLight gives aim and colour (the game places the opening) */
  light?: import('three').SpotLight | import('three').DirectionalLight;
  /** metres from the opening to the far end (default: the spot light's distance, else 4) */
  length?: number;
  /** radius at the opening in m (0.3) */
  radiusTop?: number;
  /** radius at the far end in m (default: from the spot light's angle, else radiusTop) */
  radiusBottom?: number;
  /** beam colour (default: the light's colour, followed live; else white) */
  color?: import('three').ColorRepresentation;
  /** brightness added at the core (1) */
  intensity?: number;
  /** 0 hard sides .. 1 fades to the centre (0.6) */
  softness?: number;
  /** how much dimmer the far end is, 0..1 (0.5) */
  fallOff?: number;
  /** metres over which it fades into walls and floor (0.5); 0 = off and no depth read (fixed at creation) */
  fadeAtGeometry?: number;
  /** metres in front of the camera over which it fades out (1) */
  fadeNear?: number;
  /** drifting dust in the beam, 0..1 (0) */
  dust?: number;
  /** dust size: higher = finer (2) */
  dustScale?: number;
  /** dust drift down the beam, m/s (0.3) */
  dustSpeed?: number;
  /** sides of the cone (24) */
  segments?: number;
}
/** The returned beam: a plain Mesh; `shaft` holds its numbers as { value } objects to change live (shape is fixed: make a new one) */
export type LightShaft = import('three').Mesh & { shaft: { color: { value: import('three').Color }; intensity: { value: number }; softness: { value: number };
  fallOff: { value: number }; fadeAtGeometry: { value: number }; fadeNear: { value: number }; dust: { value: number }; dustScale: { value: number }; dustSpeed: { value: number } } };
/**
 * A cheap visible light beam (ceiling hole, window, stage light): an additive open cone, top at the mesh origin pointing down -Y, sides softened by view angle,
 * faded where it meets geometry and near the camera, dimmed (not tinted) by scene fog. Occluders do not cut it (for that: fog()).
 * Works on both WebGPURenderer backends (WebGPU and WebGL2). Add / move / remove it like any mesh; engine.remove frees it.
 * @example
 * const beam = lightShaft(engine, { radiusTop: 0.6, radiusBottom: 1.2, length: 5, color: 0xfff1d0, intensity: 0.4, dust: 0.5 });
 * beam.position.set(0, 5, 0); engine.scene.add(beam);
 * beam.shaft.intensity.value = 0.2;   // live
 * @experimental
 */
export function lightShaft(engine: Engine, opts?: LightShaftOptions): LightShaft;

/** Mark a decorative/scatter Object3D so DXR raytracing skips it from BLAS/TLAS (still drawn normally on screen). Returns `obj`. */
export function drawOnly<T extends object>(obj: T): T;
/** Whether `obj` was marked with `drawOnly(obj)`. */
export function isDrawOnly(obj: any): boolean;
/** Live GPU TSL `vec3` color scaled to the active physical `sky()` radiance so unlit clouds/particles/emissives stay exposed under auto-exposure. */
export function skyRadianceColor(engineOrUniforms: any, tint?: any, opts?: { mode?: 'sunlit' | 'sky' | 'emissive'; boost?: number; tintBySky?: number }): any;
/** Current CPU radiance scale factor matching the active physical `sky()`. Falls back to `1.0` without `sky()`. */
export function skyRadianceScale(engineOrUniforms: any, mode?: 'sunlit' | 'sky' | 'emissive', boost?: number): number;

/** Exposure that adapts like an eye (hdr, order 800, before tone mapping): log-average brightness measured on the GPU, eased toward key inside min..max; params change in place. Already in every engine's post chain by default (createEngine({ autoExposure: false }) starts without it; engine.gfx.post.get('autoExposure').enabled = false) @experimental */
export function autoExposure(o?: { key?: number; speedUp?: number; speedDown?: number; min?: number; max?: number; enabled?: boolean; order?: number; name?: string }): PostEffect;
/** Ambient occlusion (soft contact shadows in corners), the engine's own effect, on by default in every post chain as 'ao' (createEngine({ ao: false }) starts without it). GTAO on a depth / normal prepass, darkening only the indirect light; radius in world units, intensity 0..1; the low tier runs it at resolutionScale 0.5. Change it with engine.gfx.post.get('ao').set({ radius }) */
export function ao(o?: { radius?: number; intensity?: number; resolutionScale?: number; enabled?: boolean; order?: number }): PostEffect;
export type { UIPart, UIPartFactory, UIPartValue, UIPartDef, UIParts, UITitleItem, UIOptions, UITheme, UITemplate } from './types/core.js';

// ---------- Clock ----------
/** Clock time -> fraction of the day: parseClock('18:30') = 0.77; a number or numeric string ('0.25') is converted as is. hoursPerDay is hours per day, default 24 */
export function parseClock(clock: string | number, hoursPerDay?: number): number;
/** Fraction of the day -> 'HH:MM': formatClock(0.75) = '18:00' */
export function formatClock(t: number, hoursPerDay?: number): string;
/** Is time t (0-1, e.g. calendar.timeOfDay) inside the range [from, to)? from and to are 'HH:MM' or 0-1; from > to wraps past midnight. Used by calendar.add({ between }) and the audio rule condition { time: [from, to] } @experimental */
export function inRange(t: number, from: string | number, to: string | number, hoursPerDay?: number): boolean;

// ---------- Target selection (core/scene/targeting.js, pure functions) ----------
/**
 * Options of pickTarget / switchTarget: radius meters (15); cone half-angle in radians (1.4); close meters inside which angle is ignored (2.5);
 * angleWeight meters per radian off the view (6); blocked(c) true skips c (occlusion); at(c) reads a candidate's position (default c.position ?? c)
 */
export interface TargetOptions<T> { radius?: number; cone?: number; close?: number; angleWeight?: number; blocked?: (c: T) => boolean; at?: (c: T) => PositionLike }
/**
 * Best target in front: lowest "distance + angle off view × angleWeight" inside radius and cone.
 * view is a direction { x, z } (engine.cameras.forward()) or a facing angle. Returns the candidate or null
 */
export function pickTarget<T>(from: PositionLike, view: { x: number; z: number } | number, candidates: Iterable<T>, opts?: TargetOptions<T>): T | null;
/** Next target to the right (side 1) or left (-1) of current as seen along view, wrapping; current missing → the leftmost. Returns a candidate or null */
export function switchTarget<T>(from: PositionLike, view: { x: number; z: number } | number, current: T | null, candidates: Iterable<T>, side: 1 | -1,
  opts?: Pick<TargetOptions<T>, 'radius' | 'blocked' | 'at'>): T | null;

// ======================================================================
// Globals
// ======================================================================
declare global {
  interface Window {
    /** Convention in the examples: window.engine = engine, for debugging in the browser console */
    engine?: any;
  }
}
