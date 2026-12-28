// createEngine() options schema, kept in a leaf module so both Engine.js and inspect/catalog.js can read it without a cycle.
export const FALLBACKS = ['webgl2', 'error'];

// createEngine() options: the one table for the unknown-key and type check (dev throws with did-you-mean, release warns once), the plain
// defaults and engine.dev.catalog('core').params; R6 checks EngineOptions (types/core.d.ts) has exactly these keys. A key with several shapes
// names them all ('bool|object'). Object / array defaults stay in the destructuring in Engine.js (in the schema all engines would share one object).
/** @internal */
export const ENGINE_PARAMS = {
  scene: 'object?', camera: 'object?',
  canvas: 'object?', renderer: { type: 'string|object', optional: true, desc: "'webgpu' (default), or a WebGPURenderer the game built" },
  host: { type: 'object', optional: true, desc: 'what the engine runs on (renderer, frames, window, page, devices, audio, storage, fetch, UI root); default: the browser (core/engine/browserHost.js)' },
  fallback: { type: 'string', optional: true, values: FALLBACKS }, antialias: 'bool?',
  alpha: { type: 'bool', optional: true, desc: 'false: an opaque canvas on every backend; true: cleared see-through; left out: three defaults' },
  pixelRatio: 'number?', pixelSize: { type: 'int', optional: true, min: 1, desc: 'real screen pixels per art pixel' }, adaptiveResolution: { type: 'bool', default: true },
  autoExposure: { type: 'bool', default: true, desc: "false: the post chain starts without the engine's auto exposure (a fixed exposure; engine.renderer.toneMappingExposure still applies)" },
  ao: { type: 'bool', default: true, desc: "false: the post chain starts without the engine's ambient occlusion (GTAO on the indirect light, on by default at every preset)" }, targetFps: { type: 'number', default: 55, min: 1 },
  lightmap: { type: 'string|bool', optional: true, desc: "baked light read before the first draw: a directory (default 'light/main/', read when the game has public/light/main/manifest.json), or false for none (engine.gfx.lightmap)" },
  ui: 'object?', audio: 'object?', fov: { type: 'number', default: 55, min: 1, max: 179 }, near: { type: 'number', default: 0.3, min: 0 },
  locale: { type: 'string', default: 'auto' }, strings: 'object?', bindings: 'object?', saveKey: { type: 'string', default: 'game' },
  joystick: { type: 'string|bool', default: 'auto' }, blockBrowserKeys: { type: 'bool', default: true, desc: 'while playing, keys the game binds (Ctrl+S, F1, Backspace...) do not reach the browser' }, headless: 'bool?', validate: { type: 'bool', default: true }, decoders: 'string?',
  budget: 'object?', urlState: 'bool?', seed: 'number?', movement: 'object?', threads: { type: 'string|number|bool', default: 'auto' },
  pauseOnBlur: { type: 'bool', default: true }, autoFullscreen: { type: 'bool', default: false, desc: 'the first click or key press enters fullscreen (engine.page)' }, batching: 'bool|object?', lights: { type: 'bool', default: true, desc: 'false: no placeholder lights and no placeholder environment (the subset of picture: false that is about light)' },
  picture: { type: 'bool', default: true, desc: "false: the game draws the whole picture. The engine writes no default lights, no default environment, no scene.background, no auto exposure and no FXAA; the loop, input and saves stay (describe().render.picture: 'game')" },
  renderProfile: { type: 'string|object', optional: true, desc: "declarative render pipeline preset ('pbr-daylight' | 'unlit-flat' | 'stylized-toon') or custom object { lighting, sun, ambient, fog, exposure, compensation, ao, toneMapping, shadows, antialias, background }; conflicts with picture: false" },
  quality: { type: 'string|object', optional: true, desc: "graphics quality preset ('auto' | 'low' | 'medium' | 'high' | 'ultra') or options object { preset, rt, ddgi, upscaler, ... } (native-only keys are accepted and ignored on Web)" },
};

/** Whether the engine's placeholder light and environment exist (resolved by resolveRenderProfile) @param {{ lights?: boolean }} o createEngine options */
export const placeholderLights = o => o.lights !== false;
