// Type definitions for the unified threedog-native facade (self-registering native entry).
import type Node from 'three/src/nodes/core/Node.js';
import type { Engine as CoreEngine, EngineOptions as CoreOptions } from 'threedog';

export type RaytraceMode = boolean | 'shadow' | 'opaque' | 'alpha';
export type PostSlot = 'hdr' | 'tone' | 'ldr' | 'final';
export type PostBuffer = 'normal' | 'diffuse' | 'velocity' | 'metalRough';
export interface NativePostContext<B extends PostBuffer = PostBuffer> {
  engine: NativeEngine;
  scene: NativeEngine['scene'];
  camera: NativeEngine['camera'];
  width: number;
  height: number;
  params: Record<string, any>;
  p: Record<string, any>;
  time: any;
  tsl: typeof TSL;
  borrowRenderer: Parameters<NonNullable<import('threedog').PostEffect['node']>>[1]['borrowRenderer'];
  /** Normalized screen coordinates and one pixel in the current pass. */
  uv: Node<"vec2">;
  pixelSize: Node<"vec2">;
  /** First sample may allocate a managed target. Repeated samples share it. */
  sample(uv: Node<"vec2">): Node<"vec4">;
  /** Scene camera projection, top-left UV, positive forward distance. No occlusion test. */
  projectWorld(point: Node<"vec3">): { uv: Node<"vec2">; depth: Node<"float">; onScreen: Node<"bool"> };
  sampleOffset(x: number | Node<"float">, y: number | Node<"float">): Node<"vec4">;
  fx: Record<string, Function>;
  display: Record<string, Function> & {
    /** Sample the preceding color at other UVs. May allocate a managed render target. */
    texture(input: Node<"vec4">): import('three/webgpu').TextureNode;
  };
  scenePass: import('three/webgpu').PassNode;
  /** Declare the corresponding needsBuffers entry. Depth is available directly on scenePass. */
  buffer<K extends B>(name: K): K extends 'metalRough' ? Node<"vec2"> : import('three/webgpu').TextureNode;
}
export interface NativePostHandle {
  readonly name: string;
  readonly slot: PostSlot | 'resolve';
  readonly params: Record<string, any>;
  enabled: boolean;
  set(values: Record<string, any>): void;
  remove(): void;
}
export type NativeRenderPath = 'rays' | 'pathtrace' | 'raster' | 'game-owned' | 'pending' | 'unknown';

import type { BuiltinRpcParams } from './control.generated.js';
export type { BuiltinRpcParams };
/** Built-in devBridge RPC names and parameter shapes share the runtime registry. */
export type BuiltinRpcMethod = keyof BuiltinRpcParams;

export interface NativeCapabilityDiagnostic {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  materials?: string[];
  triangleCount?: number;
  meshCount?: number;
}

export type NativeExposure =
  | { mode: 'pending'; trim?: number }
  | { mode: 'off'; value: number; trim: number; ev100: null }
  | { mode: 'auto'; trim: number; metering?: null; range?: null; key?: number; compensation?: number }
  | { mode: 'fixed'; ev100: number; value: number; trim: number }
  | { mode: 'auto' | 'off (exposure 1)'; key?: number; compensation?: number; trim: number;
      range: [number, number] | null;
      metering: { key: number; min: number; max: number; pinned: boolean } | null };

type ProfileName = Extract<CoreOptions['renderProfile'], string>;
type ProfileFields = Extract<CoreOptions['renderProfile'], object>;
type RayUse = 'none' | 'ddgi-probes' | 'rays' | 'pathtrace' | 'per-pixel' | 'unknown';
type FrameGenState = { supported: boolean | 'unknown'; probed: boolean; requiresRestart: boolean; enabled: boolean };
type ExposureConflict = { source: string; winner: string; fix: string };
type QualityDecision = {
  requested: string; projectRequested: string; cliRequested: string | null; effective: string | null;
  controller: string; reason: string; step: number; evidenceSource: 'direct';
};
type ExposureDecision = {
  requested: string | { mode: 'fixed'; ev100: number }; effective: NativeExposure | 'unknown' | 'pending';
  controller: string; configuredBy?: string; writer?: string; held?: string; reason: string;
  step: number; evidenceSource: 'direct' | 'unknown'; conflicts: ExposureConflict[];
};

export interface NativeCapabilities {
  entry: string;
  active: {
    owner?: 'native';
    limitations?: string[];
    path: NativeRenderPath;
    rayUse: RayUse;
    exposure: NativeExposure | null;
    /** Completed pipeline builds per Quality instance, not GPU shader compilations. */
    pipeline: { builds: number; sceneColor: 'custom' | 'default'; projection: 'perspective' | 'orthographic'; postBuffers: PostBuffer[]; displayPasses?: number; previousColor?: boolean; surfaceGraphs?: number } | null;
    gi: string;
    upscaler: string | null;
    frameGen: FrameGenState | null;
    batching: Record<string, unknown> | 'unknown';
    modules: string[];
    modulesRegistered: string[];
    modulesPending: string[];
    modulesFailed: string[];
    modulesState: 'tracked' | 'unknown';
    post: string[];
    postRegistered: string[];
    postHeld: Array<{ name: string; reason: string }>;
    postExecuted: 'unknown';
  };
  workflow: {
    launch: string;
    hotReload: {
      loadedModules: number;
      loadedMaterials: number;
      watchers: number;
      api: string[];
    };
    devBridge: {
      active: boolean;
      sessionFile: string;
      client: string;
      rpcSource: 'registry' | 'static-subset';
      rpc: string[];
    };
  };
  chain: {
    'world.add': string;
    'inventory.of': string;
    'gfx.prepare': string;
    'engine.ground.set': string;
    grid: Record<'soil' | 'place' | 'move' | 'remove', string>;
    services: Record<'loop' | 'gameplay' | 'cameras' | 'state' | 'audio' | 'batching' | 'rays' | 'stream' | 'jobs' | 'threads' | 'data' | 'assets' | 'lighting', string>;
    dev: { step: string; checkSave: string; checkSkip: string };
    handoff: { source: string; observe: string; compare: string; pixel: string; bench: string; photo: string };
    ui: string;
    start: string;
    input: { action: string; test: string; sequence: string; timing: string };
    size: string;
    quality: { preset: string[]; rt: { default: boolean; type: string }; ddgi: string; upscaler: string[]; exposure: string; usage: string; inspect: string };
    renderProfile: {
      profiles: Record<ProfileName, ProfileFields>;
      custom: { keys: (keyof ProfileFields)[]; toneMapping: NonNullable<ProfileFields['toneMapping']>[]; exposure: NonNullable<ProfileFields['exposure']>[]; lighting: NonNullable<ProfileFields['lighting']>[] };
      placement: string; world: string; usage: string; inspect: string;
    };
    lighting: { local: string; inspect: string; exposure: string; read: string };
    material: { reflection: string; finish: string; albedo: string; bands: string; shade: string; wind: string; surface: string; vertexColors: string; standard: string; unlit: string; effects: string; lighting: string; projectLighting: string; scope: string; stages: string; coordinates: string; color: string };
    effects: string;
    post: { owner: string; sceneColor: string; add: string; slots: PostSlot[]; depth: string; projectWorld: string; sampling: string; buffers: PostBuffer[]; usage: string; example: string; ownership: string };
    gfxFx: string[];
    gfxHelpers: string[];
    ground: string[];
    geometry: Record<'terrain' | 'layout' | 'generators' | 'reuse' | 'shape' | 'mergeColored' | 'bakeVertexAO' | 'loft' | 'TSL', string>;
    ray: string[];
  };
  ecosystem: {
    kits: Record<string, string>;
    packages: Record<string, string>;
    optionalArtStarters: Record<string, any>;
  };
  rayDiagnostics: Record<string, any> | null;
  attribution?: {
    quality: QualityDecision;
    exposure: ExposureDecision;
    services: ReadonlyArray<Readonly<{ feature: string; requested?: unknown; effective: boolean; controller: string;
      reason: string; step: number; evidenceSource: 'direct' }>>;
  };
  diagnostics: NativeCapabilityDiagnostic[];
  hints: string[];
  help?: string[];
}

/** Return shape of in-process `engine.describe('capabilities')`. */
export interface DescribeCapabilitiesResult {
  capabilities: NativeCapabilities;
}

/** Return shape of devBridge RPC `client.call('engine.capabilities')`. */
export interface EngineCapabilitiesRpcResult {
  protocolVersion: number;
  count: number;
  methods: Array<{
    name: string;
    summary: string;
    /** Prerequisite check at discovery time. Omitted when no guard is declared. */
    available?: boolean;
    reason?: string;
    mutates?: boolean;
    advances?: boolean;
    params?: Record<string, any>;
    /** With detail:true, at least one listed combination must match the supplied parameters. */
    anyOf?: Array<{ required?: string[]; properties?: Record<string, { enum?: string[]; minLength?: number }> }>;
  }>;
  engine: NativeCapabilities;
}

export interface RayMaterialSyncOptions {
  albedo?: any;
  color?: any;
  roughness?: number;
  metalness?: number;
  emissive?: any;
  emissiveIntensity?: number;
  raytrace?: RaytraceMode;
}

export interface SkyRadianceOptions {
  mode?: 'sunlit' | 'sky' | 'emissive';
  boost?: number;
  tintBySky?: number;
}

export interface NativeHotHandle {
  /** Load a system module exporting `install(engine)` (returning cleanup handles) for live hot-swap without restarting D3D12. */
  loadModule(filePath: string): Promise<any[]>;
  /** Load a TSL/material module exporting `createMaterial(engine)` for live shader/material hot-swap without leaking pipelines. */
  loadMaterial(filePath: string): Promise<any>;
  /** Load an image file into a DataTexture tracked for live hot reload. */
  loadTexture(filePath: string): Promise<any>;
  /** Watch a directory (or array of directories) recursively for live JS/material/texture/model hot reload. */
  watch(dirOrDirs: string | string[]): { remove(): void };
  /** Watch procedural generator modules (`picture/gen`) for live hot reload. Returns null when no generator kinds exist. */
  watchGen(dir?: string): { remove(): void } | null;
  /** Register a custom hot-reload handler for a file extension (e.g. '.json'). */
  register(ext: string, handler: (absPath: string) => any): void;
  /** Subscribe to completed hot-swap events. */
  onSwap(fn: (ev: Record<string, any>) => void): { remove(): void };
  waitForSwap(kind?: string | null, timeoutMs?: number): Promise<Record<string, any>>;
  close(): void;
}

export interface NativeFrameGen {
  readonly active: boolean;
  readonly enabled: boolean;
  enable(opts?: { frames?: number; scenePass?: NativePostContext['scenePass'] | null }): ReturnType<NativeFrameGen['describe']>;
  disable(): ReturnType<NativeFrameGen['describe']>;
  describe(opts: { probe: true }): FrameGenState & { supported: boolean; probed: true; [k: string]: any };
  describe(opts?: { probe?: boolean }): FrameGenState & { [k: string]: any };
}

export interface GroundAPI {
  /** Ground height at (x, z) or Object3D/Vector3; optional refY selects layer on multi-layer ground (bridges/caves). */
  height(x: number | any, z?: number, refY?: number): number;
  /** Ground slope (0 = flat) at (x, z) or Object3D/Vector3. */
  slope(x: number | any, z?: number, refY?: number): number;
  /** Surface type name (e.g. 'grass', 'stone', 'sand', 'water') for footsteps/particles/decals. */
  type(x: number | any, z?: number, refY?: number): string;
  /** False only outside bounded terrain shapes. */
  has(x: number, z: number): boolean;
  voidY(): number;
  readonly waterLevel: number;
  water(at: any): number;
  addWater(body: Record<string, any>): { remove(): void };
  set(provider: Record<string, any>): void;
  snap(obj: any, offset?: number): void;
}

/**
 * Custom post-processing effect passed to `engine.gfx.post.add(effect)`.
 * - `slot`: `'hdr' | 'tone' | 'ldr' | 'final'`. Quality owns the scene pass.
 * - `node(input, ctx)`: must return `TSL.vec4(rgb, input.a)`
 * - `params`: live uniform values exposed as `ctx.p.<key>`. Pass `new THREE.Color(hex)` for color uniforms (plain numbers like `0xffb86c` become scalar float uniforms).
 */
export interface PostEffectDef<B extends PostBuffer = never> {
  name?: string;
  slot?: PostSlot;
  order?: number;
  enabled?: boolean;
  params?: Record<string, any>;
  needsBuffers?: readonly B[] | ((params: Record<string, any>) => readonly B[] | undefined);
  node: (input: Node<"vec4">, ctx: NativePostContext<NoInfer<B>>) => Node<"vec4">;
  update?: (impl: any, params: Record<string, any>) => void;
  levels?: Record<string, any>;
  about?: Record<string, any>;
}

type MeshSurface = NonNullable<ConstructorParameters<typeof import('three/webgpu').MeshStandardNodeMaterial>[0]> & {
  /** Optional local effects. Project light responses are inherited per channel. Clouds default to off here. */
  effects?: Omit<NonNullable<Parameters<CoreEngine['gfx']['applyEffects']>[1]>, 'engine'>;
};
type VertexData = readonly number[] | Float32Array;
type VertexPaint = { colors?: VertexData | Uint8Array | Uint8ClampedArray; hexColors?: never } | { hexColors: readonly number[] | Uint32Array; colors?: never };
type MeshData = VertexPaint & { positions: VertexData; indices?: readonly number[] | Uint8Array | Uint16Array | Uint32Array; normals?: VertexData; uvs?: VertexData;
  attributes?: Record<string, import('three/webgpu').BufferAttribute | import('three/webgpu').InterleavedBufferAttribute> };
export interface NativeGfx extends Pick<CoreEngine['gfx'], 'sky' | 'water' | 'terrain' | 'particles' | 'decals' | 'lightPool'> {
  readonly lights: CoreEngine['gfx']['lights'];
  /** Pass an existing material by identity. Enable vertexColors on it yourself. No project effects or writes to borrowed geometry. */
  mesh<M extends import('three/webgpu').Material, G extends import('three/webgpu').BufferGeometry>(geometry: G, material: M): import('three/webgpu').Mesh<G, M>;
  mesh<M extends import('three/webgpu').Material>(data: MeshData, material: M): import('three/webgpu').Mesh<import('three/webgpu').BufferGeometry, M>;
  /** Flat triangles. Byte colors are sRGB(A), alpha linear. Float32 and unsigned index buffers are shared. Use hexColors for one sRGB 0xRRGGBB per vertex (converted once) or colors for linear RGB(A). */
  mesh(data: MeshData, surface?: MeshSurface): import('three/webgpu').Mesh<import('three/webgpu').BufferGeometry, import('three/webgpu').MeshStandardNodeMaterial>;
  /** Build a lit mesh from triangles. Adds missing normals in place. Linear vertex colors, project lighting and both shadow flags are enabled when applicable. The result is unattached. */
  mesh<G extends import('three/webgpu').BufferGeometry>(geometry: G, surface?: MeshSurface): import('three/webgpu').Mesh<G, import('three/webgpu').MeshStandardNodeMaterial>;
  readonly fx: CoreEngine['gfx']['fx'];
  readonly post: {
    add<B extends PostBuffer = never>(effect: PostEffectDef<B> | PostEffectDef<never>['node'], opts?: { name?: string; slot?: PostSlot; order?: number }): NativePostHandle;
    add<Rest extends PostBuffer[], A extends PostBuffer = never, B extends PostBuffer = never>(
      first: PostEffectDef<A>, second: PostEffectDef<B>, ...more: { [I in keyof Rest]: PostEffectDef<Rest[I]> }
    ): NativePostHandle[];
    get(name: string): NativePostHandle | undefined;
    status(): { owner: 'game-draw' | 'quality' | 'native'; effects: Array<{ name: string; enabled: boolean; held: string | null; managed: boolean }> };
    list(): Array<{ name: string; slot: PostSlot | 'resolve'; order: number; enabled: boolean }>;
    antialias: 'off' | 'fxaa' | 'msaa' | 'taa';
    readonly active: boolean;
    take(): { remove(): void };
    object(): { pipeline: any; scenePass: NativePostContext['scenePass'] } | null;
    byRole(role: string, fallbackName?: string): NativePostHandle[];
  };
  readonly uniforms: CoreEngine['gfx']['uniforms'];
  readonly quality: CoreEngine['gfx']['quality'];
  readonly shadows: CoreEngine['gfx']['shadows'];
  readonly batching: CoreEngine['gfx']['batching'];
  readonly areas: CoreEngine['gfx']['areas'];
  /** Chain RT-synced TSL effects (`wind`, `clouds`, `season`) onto any custom or procedural material. */
  applyEffects: CoreEngine['gfx']['applyEffects'];
  readonly terms: CoreEngine['gfx']['terms'];
  /** Permanently mark decoration as draw-only. Save and restore userData.raytrace instead for a temporary comparison. */
  excludeFromRays<T extends object>(obj: T): T;
  prepare(obj?: any): Promise<void>;
  renderOnce(): void;
  [k: string]: any;
}

type NativePart = boolean | (Record<string, unknown> & { module?: string; export?: string });
/** Published edits for the Native resident scene contract. */
export interface RenderWorldEdit {
  setTransform(pose: { position?: import('three/webgpu').Vector3; quaternion?: import('three/webgpu').Quaternion; scale?: import('three/webgpu').Vector3 }): this;
  setVisible(visible: boolean): this;
  setLayers(mask: number): this;
  setMaterial(material: import('three/webgpu').Material | import('three/webgpu').Material[]): this;
  setGeometry(geometry: import('three/webgpu').BufferGeometry): this;
  setTexture(key: string, texture: import('three/webgpu').Texture | null): this;
  setInstances(first: number, matrices: Float32Array): this;
  touch(): this;
  add(child: import('three/webgpu').Object3D): this;
  setParent(parent: import('three/webgpu').Object3D): this;
  remove(): this;
}

/** A selection replaces the previous one. Omitted effects are off. */
export type NativeRaySelection = boolean | 'pathtrace' | {
  sunShadows?: boolean;
  localShadows?: boolean;
  reflections?: boolean;
};

export interface NativeEngineOptions {
  /** Both spellings select the same C++ game frame. Omit this field in new games. */
  sceneContract?: 'three' | 'resident';
  ui?: Pick<NonNullable<CoreOptions['ui']>, 'theme'|'css'|'fonts'> & {
    templates?: Record<string, NativePart>;
    [name:string]: NativePart | string | string[] | undefined | NonNullable<CoreOptions['ui']>['theme'];
  };
  gameplay?: boolean;
  actions?: boolean;
  cameras?: boolean;
  rules?: boolean;
  tools?: boolean;
  rays?: boolean;
  /** Adds jobs and a worker pool without world streaming. 0 runs handlers locally. Streaming also provides both. */
  threads?: 'auto' | number | boolean;
  streaming?: boolean;
  batching?: CoreOptions['batching'];
  state?: boolean | { restart?: boolean; files?: boolean };
  data?: boolean;
  capacity?: number;
  /** With data enabled, an omitted target keeps CPU ownership and may trial equivalent native kernels. 'js' pins JS. Explicit 'auto' or 'gpu' may leave columns on the GPU. Await engine.data.sync() before CPU reads. */
  target?: 'js' | 'native' | 'gpu' | 'auto';
  lights?: boolean;
  autoExposure?: boolean;
  /** Use the supplied tree in place. Its lighting, fog and background are the project's. */
  scene?: NativeEngine['scene'];
  /** Reuse the camera. The aspect follows the surface unless explicitly held. */
  camera?: NativeEngine['camera'];
  title?: string;
  name?: string;
  width?: number;
  height?: number;
  headless?: boolean;
  warp?: boolean;
  /** Enable live hot reload (`engine.hot`) and `.threedog/dev.json` RPC bridge (`capture.frame`, `capture.diagnose`, `capture.debugViews`, `profiler.capture`, `profiler.gpu`, `profiler.passes`, `scene.statistics`, `entity.set`). */
  dev?: boolean;
  devRoot?: string;
  /** Bare Native installs no lights. Use picture:false to take over the picture defaults. */
  picture?: boolean;
  renderProfile?: CoreOptions['renderProfile'];
  /** FXAA on the native-resolution display image. Set false to keep hard pixels. */
  antialias?: boolean;
  /** Resident Native frame. true selects ray queries. 'pathtrace' adds progressive secondary paths. */
  quality?: 'auto' | 'low' | 'medium' | 'high' | 'ultra' | { preset?: 'auto' | 'low' | 'medium' | 'high' | 'ultra'; rt?: NativeRaySelection; ddgi?: boolean; planarReflections?: boolean; postBuffers?: boolean;
    /** Anisotropy on ordinary trilinear UV maps. Defaults to auto independently of picture ownership. Texture values above 1 win. */
    anisotropy?: 'auto' | number;
    /** Fixed EV100 overrides automatic metering. One additional stop halves the multiplier. */
    exposure?: { ev100: number | null };
    /** Linear HDR expression folded into the Native display pass. Use pure TSL color arithmetic and uniforms. */
    sceneColor?: (color: Node<"vec4">, ctx: Pick<NativePostContext, 'tsl' | 'scene' | 'camera' | 'uv' | 'pixelSize' | 'scenePass' | 'sample' | 'sampleOffset' | 'projectWorld'>) => Node<"vec4">;
    upscaler?: 'auto' | 'dlss' | 'fsr3' | 'off'; [k: string]: any };
  /** Only for explicit standalone createEngine tools. runGame rejects custom draw callbacks. */
  draw?: ((scene: any, camera: any) => void) | null;
  /** Windowed Native frame generation requires supported hardware. Check frameGen.describe(). */
  frameGen?: boolean;
  fov?: number;
  near?: number;
  far?: number;
  /** Stable game identity. Keep the generated key when changing the window title. Legacy fallback is name or title. */
  saveKey?: string;
  saveDir?: string;
  seed?: number;
  validate?: boolean;
  [k: string]: any;
}

// Native constructs the shared Engine. Preserve module optionality and method signatures.
export interface NativeEngine extends Pick<CoreEngine,
  'has' | 'unuse' | 'flow' | 'world' | 'colliders' | 'rigid' | 'nav' | 'swarm' | 'timeline' |
  'characters' | 'weather' | 'calendar' | 'photo' | 'terrain' | 'vegetation' | 'net' |
  'gen' | 'grids' | 'level' | 'triggers' | 'settings' | 'interactions' | 'dialogue' |
  'inventory' | 'pickups' | 'quests' | 'content' | 'hud'> {
  scene: import('three/webgpu').Scene;
  /** Installed automatically for managed game frames. Use touch() for unobserved writes. */
  readonly renderWorld?: { edit(object: import('three/webgpu').Object3D): RenderWorldEdit };
  camera: import('three/webgpu').PerspectiveCamera | import('three/webgpu').OrthographicCamera;
  /** In headless mode renderer.setSize(width, height) updates the host surface. Draw before capture. */
  readonly renderer: any;
  readonly width: number;
  readonly height: number;
  onResize(callback: (width: number, height: number) => void): { remove(): void };
  readonly gfx: NativeGfx;
  readonly ground: GroundAPI;
  /** Live hot-reload coordinator: swap game modules, TSL materials, textures, and models without restarting D3D12. */
  readonly hot?: NativeHotHandle;
  /** DLSS Frame Generation controller (when `frameGen: true`). */
  readonly frameGen: NativeFrameGen;
  /** After start(), assign the same options here to change the next Native frame. */
  readonly quality: { rt: NativeRaySelection; ddgi: boolean; planarReflections: boolean; [key: string]: any };
  readonly draw: ((scene: NativeEngine['scene'], camera: NativeEngine['camera']) => void) | null;
  /** @deprecated Game frame ownership is fixed. This call throws. */
  takeDraw(fn: NonNullable<NativeEngine['draw']>): never;
  /** Visible camera-layer scene inputs. Counts distinct materials, not GPU draws. */
  inspectLighting(): {
    /** Active path, separate from device support and the source of each request. */
    path: {
      path: 'rays' | 'raster' | 'pathtrace'; requested: 'rays' | 'raster' | 'pathtrace'; rayUse: RayUse; rtSource: string; rayHardware: boolean;
      gi: string; sunShadow: string; gtao: boolean; rtSpecular: boolean; rtShadow: boolean;
      rtSunShadows?: boolean; rtLocalShadows?: boolean; planarReflections?: boolean;
      owner?: 'native'; cascades?: number; mirrors?: number; shadowMapSize?: number;
      toneMapping?: string; antialias?: 'fxaa' | 'off';
      giState: { state: string; hardware: boolean; requested: string; actualPath: string; ddgiRequested: boolean;
        ddgiSource: string; mounted: boolean; enabled: boolean; updated: boolean; contributing: boolean | 'unknown' | null;
        bricks: number | null; baked: number | null; coveredProbes: number | null };
    } | null;
    /** Mesh counts may overlap. Examples identify up to four meshes, not per-pixel results. */
    surfaces: { lit: number; basic: number; missingNormals: number; bypassAO: number; examples: { id: number; name: string; missingNormals: boolean; basic: boolean; bypassAO: boolean }[] };
    meshes: number; castShadow: number; receiveShadow: number; shadowLights: number;
    lights: Record<string, number>; materials: Record<string, number>;
    /** Active built-in sun, fallback environment before environmentIntensity, and linear scene fog. Null when absent or replaced. */
    sun: { color: number; intensity: number } | null;
    ambient: { sky: number; ground: number; intensity: number } | null;
    fog: { color: number; near: number; far: number } | null;
    environment: boolean; environmentIntensity: number; shadowMapEnabled: boolean;
    /** Visible inputs, not per-pixel coverage. Mixed meshes may be counted in both groups. */
    indirect: { fills: string[]; grids: number; volumePools: number; lightmapped: number; unmapped: number; rays: boolean; warning: string | null; capturedOverlap: boolean };
    projectDiffuse: { direct: boolean; indirect: boolean; surface: boolean; receivers: Record<'project' | 'local' | 'mixed' | 'ordinary' | 'unsupported', number> };
    areas: { ambient: number; weights: { name: string; weight: number }[] };
    toneMapping: number; exposure: NativeExposure | null;
    exposurePriority: { order: string[]; managedDaylight: boolean; controller: string; effective: NativeExposure | { mode: 'game' | 'unknown' };
      fixedUnityEv100: number; fixedValue: number | null; conflicts: ExposureConflict[] };
    attribution: {
      sun: { requested: 'renderProfile.sun' | 'lights:true' | 'default' | 'none'; effective: 'engine' | 'project' | 'mixed' | 'none'; reason: string; fix: string | null };
      exposure: ExposureDecision; quality: QualityDecision;
    } | null;
    /** Active output stage. Custom outputs own their color transform. Null trim means no built-in trim. */
    color: { profile: string; owner: 'renderer' | 'game' | 'post'; toneEffect: string | null; toneMapping: string | null; trim: number | null; autoExposure: { on: boolean; effect: string | null; writer: string; held?: string } };
  };
  readonly rays?: CoreEngine['rays'];
  readonly cameras?: CoreEngine['cameras'];
  readonly vars?: CoreEngine['vars'];
  readonly control?: CoreEngine['control'];
  readonly players?: CoreEngine['players'];
  readonly session?: CoreEngine['session'];
  readonly stream?: CoreEngine['stream'];
  readonly jobs?: CoreEngine['jobs'];
  readonly threads?: CoreEngine['threads'];
  readonly data?: import('./data-api.js').DataWorld;
  readonly input: CoreEngine['input'];
  readonly audio?: CoreEngine['audio'];
  /** WebView2 runs in a separate process. The game has no document. */
  readonly ui: Omit<CoreEngine['ui'], 'root' | 'set' | 'templates' | 'wait'> & {
    /** Wait for fades, remote UI messages and capture. Rejects on host, module or render errors. */
    wait(timeoutMs?: number):Promise<true>;
    readonly root: { readonly style: { display: string; setProperty(name:string, value:string):void; removeProperty(name:string):void } };
    set(name:string, value: NativePart):void;
    templates: Record<string, NativePart>;
    /** Replace the built-in page. Use an absolute file path or mapped URL. */
    load(path:string, mappings?:Record<string,string>):void;
    /** Post a JSON-serializable value, or an already serialized JSON string. */
    send(message:unknown):void;
    on(handler:(message:unknown)=>void):{ remove():void };
  };
  readonly saves?: CoreEngine['saves'];
  readonly events: CoreEngine['events'];
  readonly time: CoreEngine['time'];
  readonly random: CoreEngine['random'];
  readonly ops?: CoreEngine['ops'];
  readonly mod: CoreEngine['mod'];
  readonly dev?: CoreEngine['dev'];
  readonly view: CoreEngine['view'];
  readonly assets: any;
  use(...modules: Parameters<CoreEngine['use']>): this;
  start(): Promise<void>;
  dispose(opts?: Record<string, any>): Promise<void>;
  onFixed: CoreEngine['onFixed'];
  onFrame(fn: (dt: number) => void): { remove(): void };
  /** Runtime self-inspection; pass `'capabilities'` for `{ capabilities }` (distinct from devBridge RPC `engine.capabilities` which returns `{ methods, engine }`). */
  describe: {
    (section: 'capabilities'): DescribeCapabilitiesResult;
    (section?: string | string[] | { radius?: number; center?: { x: number; z: number }; only?: string[] }): Record<string, any>;
    /** Register a custom describe section; returns a removable handle (`handle.remove()`). */
    add(name: string, fn: (e: NativeEngine, ctx: any) => any): { remove(): void };
    text(opts?: { full?: boolean; path?: string; [k: string]: any }): string;
  };
  explain: CoreEngine['explain'] & ((what: string, id?: string) => ReturnType<CoreEngine['explain']>);
  /** Save the next ordinary draw after startup. One pending photo. In headless mode step a frame before awaiting it. UI is the last available composite. */
  capturePng(outPath: string, opts?: { allowBlank?: boolean; withUI?: boolean }): Promise<{ path: string; frame: number; width: number; height: number }>;
  /** Synchronous capture of the last completed draw for tools. */
  writePng(outPath: string, opts?: { allowBlank?: boolean }): void;
  [k: string]: any;
}

/** Three.js WebGPU namespace (`three/webgpu`). */
export declare const THREE: typeof import('three/webgpu');
/** Three.js Shading Language namespace (`three/tsl`: `Fn`, `vec3`, `vec4`, `color`, `mix`, `screenUV`, `positionWorld`, etc.). */
export declare const TSL: typeof import('three/tsl');
/** Replace one planar reflector's view settings. Omit options to follow the current scene and camera again. */
export declare function setReflectionView(mirror: ReturnType<typeof TSL.reflector>, options?: {
  scene?: import('three/webgpu').Scene;
  layers?: import('three/webgpu').Layers;
  exclude?: Set<import('three/webgpu').Object3D>;
} | null): void;
type WithService<K extends keyof NativeEngine> = { [P in K]-?: NonNullable<NativeEngine[P]> };
// Gameplay supplies defaults only when a caller cannot explicitly disable the service.
type GameplayService<O, K extends 'cameras' | 'rays'> =
  O extends Record<K, true> ? WithService<K> :
  O extends { gameplay: true } ?
    K extends keyof O ? (false extends O[K] ? {} : WithService<K>) : WithService<K>
  : {};
export type ConfiguredEngine<O> = NativeEngine
  & (O extends { draw: (...args: any[]) => any } ? {} : WithService<'renderWorld'>)
  & (O extends { gameplay: true } ? WithService<'players' | 'ops' | 'vars' | 'control'> : {})
  & (O extends { state: false } ? {} : O extends { state: true | object } ? WithService<'saves' | 'session'> : {})
  & (O extends { streaming: true } ? WithService<'stream' | 'jobs' | 'threads'> : O extends { threads: true | number | 'auto' } ? WithService<'jobs' | 'threads'> : {})
  & (O extends { actions: true } ? WithService<'ops'> : {})
  & GameplayService<O, 'cameras'>
  & (O extends { audio: object } ? WithService<'audio'> : {})
  & (O extends { tools: true } ? WithService<'dev' | 'hot'> : {})
  & GameplayService<O, 'rays'>
  & (O extends { data: true } ? WithService<'data'> : {});
export declare function createEngine<const O extends NativeEngineOptions = {}>(opts?: O): ConfiguredEngine<O>;
/** Fixed 60 Hz steps. Key ranges include both ends and drive engine.input, not window events. */
export declare function runFrames(engine: NativeEngine, frames: number, opts?: {
  press?: string | string[] | null;
  sample?: (frame: number) => void;
  update?: (dt: number) => void;
  /** File for the final frame, or distinct paths keyed by completed step count (1..frames). */
  shot?: string | Record<number, string> | null;
  allowBlank?: boolean;
}): Promise<void>;
/** Configure a game before startup. The Native launcher owns frames, shots and shutdown. */
export declare function runGame<const O extends NativeEngineOptions>(options: O & { draw?: null }, setup: (engine: ConfiguredEngine<O>) => void | Promise<void>): Promise<void>;
export declare function untilDisposed(engine: NativeEngine): Promise<void>;
