// R73 top-level names of the engine stay few (error). `engine.<name>` is the first thing an AI's editor shows; every name added there is one more
// thing to choose between, and the redesign (docs/plans/done/2026-12-03-api-surface-redesign.md) brought them from 100+ down to what is below.
//   1. The kernel (members that are always there, not optional `?` in the types) is at most KERNEL_MAX; all members with every module installed at most ALL_MAX.
//   2. Every top-level name is in TOP below with one line saying what it is for. A new name must be added there, and the line has to say why it does not
//      fit into an existing namespace (engine.dev, engine.gfx, engine.view, engine.time, engine.ground ...). A listed name that is gone is an error too,
//      so the list cannot rot.
// Numbers are the state of the batch 7 lock: the kernel has 49 names, one more than the design's 48 (an estimate made before the moves of batches 1 to 6
// were done); all members are 76, as designed. Lower them when a name goes; never raise them without a line in TOP.
// Read from the type declarations (api-count's checker pass, shared with R55 and R69). Engine repository only.
import { publicItems } from '../api-count.mjs';

export const KERNEL_MAX = 50, ALL_MAX = 77;   // host (shared-runtime step 1) is the one name added since the lock: what the engine runs on is passed in createEngine, so it is no part of a service

/** name -> what it is for (kernel and optional module members; the kernel is whatever the types do not mark optional) */
export const TOP = {
  // kernel
  add: 'three.js scene.add with the engine record (id, save); the one way an object enters the scene',
  assets: 'the loaded models / textures by name; every game reads it',
  audio: 'the sound buses and listener; modules mount music and ambience under it',
  camera: 'the three.js camera that renders; engine.view owns who may move it',
  control: 'who drives which character (player, NPC, seat); a kernel service several modules write through',
  describe: 'the one state snapshot for AI and tests (rule 1: name everything)',
  dev: 'tools for tests and debugging live here, so the top level stays free of them',
  dispose: 'ends the engine; three.js renderer.dispose is the same word',
  events: 'the event bus every module talks over',
  explain: 'answers why a thing is blocked (rule 1); pairs with describe',
  gfx: 'the picture services: post, lights, uniforms, probes, mounted draw modules',
  ground: 'the one height / surface lookup under a point',
  has: 'is this module installed; the cheap test before using an optional member',
  i18n: 'language tables and t(); used by every module that shows text',
  input: 'keys, gamepad, rebinding; one owner of what the player pressed',
  jobs: 'work that spans frames (budgeted); not a module because the kernel itself queues on it',
  loading: 'the loading gate (assets, tracks); the kernel waits on it before running',
  mod: 'shared values with one owner (rule 3); the contract between modules',
  nextFixed: 'promise form of onFixed, the one way to await a physics step',
  onFixed: 'fixed-step hook with a handle; the simulation clock entry',
  onFrame: 'per-frame hook with a handle; the render clock entry',
  onRender: 'hook around the render call, for passes that draw by hand',
  ops: 'named actions a player or AI can do, with can(); the op registry',
  page: 'the browser page (canvas, fullscreen, pointer lock, visibility): the kernel owns the DOM it needs',
  phase: 'the engine lifecycle state (constructed ... disposed)',
  picture: 'the game folder picture/ entry point; a plain slot, not a service',
  players: 'the people playing: input, body and bag of each (players.add / possess / local); kernel because control, inventory, interactions and saves read who acts',
  random: 'the seeded random; one stream so a save replays',
  rays: 'cast / pick against the scene; one implementation of ray work',
  host: 'what the engine runs on (browser by default, a test fake or a native window otherwise): renderer, frames, window, page, devices, audio, storage; handed in at createEngine, so it cannot live under a service built from it',
  ready: 'true once start() finished; a flag, not a service',
  remove: 'takes a scene object out (the pair of add)',
  renderer: 'the three.js WebGPURenderer, exposed because three.js owns drawing',
  saves: 'save slots and records; every module that persists defines through it',
  scene: 'the three.js scene',
  session: 'what survives one run (title, settings, last slot); not save data',
  signal: 'AbortSignal that fires on dispose, the platform way to stop listeners',
  start: 'starts the engine; the one entry after use()',
  stream: 'the streaming grid of cells around the player, used by terrain, vegetation, level',
  thing: 'one lookup from id or object to its record (rule 1)',
  threads: '@experimental worker pool; kernel because jobs and modules share it',
  time: 'clock, freeze, skip; one owner of game time',
  ui: 'the UI part registry (windows, menus); modules add parts to it',
  unuse: 'removes a module (the pair of use)',
  use: 'adds modules; the one way a module gets in',
  vars: 'story flags and counters; saved, one owner',
  cameras: 'the virtual cameras: add a rig with a priority, the highest is live (core service, not a module: a pure three.js game never touches engine.camera)',
  view: 'where the world loads around and the render size',
  wrap: 'wraps one method with an owner (the hook for plugins), the one monkey-patch door',
  // optional: each is the api of one module (engine.<module name>); a module is reached at its own name unless it mounts under gfx / audio
  calendar: 'api of the calendar module',
  characters: 'api of the characters module',
  colliders: 'api of the colliders module',
  content: 'api of the content module (placed entities as data)',
  dialogue: 'api of the dialogue module',
  flow: 'api of the flow module',
  grids: 'api of the grids module (@experimental)',
  hud: 'api of the hud module',
  interactions: 'api of the interactions module',
  inventory: 'api of the inventory module',
  level: 'api of the level module',
  net: 'api of the net module (@experimental)',
  nav: 'api of the nav module',
  photo: 'api of the photo module',
  pickups: 'api of the pickups module',
  quests: 'api of the quests module',
  rigid: 'api of the rigid module',
  settings: 'api of the settings module',
  swarm: 'api of the swarm module (@experimental)',
  terrain: 'api of the terrain data module',
  gen: 'api of the procedural generation module (gen()): generator kinds per cell, outputs keyed by the hashes of their inputs',
  timeline: 'api of the timeline module',
  triggers: 'api of the triggers module',
  vegetation: 'api of the vegetation data module',
  weather: 'api of the weather module',
  world: 'api of the world (saved records) module',
};

/** @param {{ group: string, name: string, sig?: string }[]} items */
export function topProblems(items, table = TOP, kernelMax = KERNEL_MAX, allMax = ALL_MAX) {
  const out = [], mem = items.filter(i => i.group === 'engine members'), names = new Set(mem.map(i => i.name));
  const kernel = mem.filter(i => !(i.sig ?? '').startsWith('?'));
  const at = { file: 'packages/tools/rules/R73-top-level-names.mjs', line: 1 };
  for (const i of mem) if (!(i.name in table)) out.push({ level: 'error', ...at, msg: `new top-level name engine.${i.name} has no line in TOP`, fix: `put it into an existing namespace (engine.dev, gfx, view, time, ground ...); if it truly cannot go there, add a TOP line that says why` });
  for (const k of Object.keys(table)) if (!names.has(k)) out.push({ level: 'error', ...at, msg: `TOP lists '${k}', which is no longer a top-level name`, fix: 'delete the line' });
  if (kernel.length > kernelMax) out.push({ level: 'error', ...at, msg: `${kernel.length} kernel top-level names, the limit is ${kernelMax}`, fix: 'move the new name into a namespace; raise the limit only with the owner' });
  if (mem.length > allMax) out.push({ level: 'error', ...at, msg: `${mem.length} top-level names with every module installed, the limit is ${allMax}`, fix: 'mount the new module under gfx / audio, or add the member to an existing api' });
  return out;
}

export default {
  id: 'R73', title: 'Top-level engine names stay within the limit and are listed', game: false,
  async run() { return topProblems(publicItems()); },
};
