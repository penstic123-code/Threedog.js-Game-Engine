// createEngine() options schema, kept in a leaf module so both Engine.js and inspect/catalog.js can read it without a cycle.
export const FALLBACKS = ['webgl2', 'webgl', 'error'];

// createEngine() options: the one table for the unknown-key and type check (dev throws with did-you-mean, release warns once), the plain
// defaults and engine.catalog('core').params; R6 checks EngineOptions (types/core.d.ts) has exactly these keys. A key with several shapes
// names them all ('bool|object'). Object / array defaults stay in the destructuring in Engine.js (in the schema all engines would share one object).
/** @internal */
export const ENGINE_PARAMS = {
  canvas: 'object?', renderer: { type: 'string|object', optional: true, desc: "'webgl' (default), 'webgpu', or a renderer the game built" },
  fallback: { type: 'string', optional: true, values: FALLBACKS }, antialias: 'bool?',
  alpha: { type: 'bool', optional: true, desc: 'false: an opaque canvas on every backend; true: cleared see-through; left out: three defaults' },
  pixelRatio: 'number?', pixelSize: { type: 'int', optional: true, min: 1, desc: 'real screen pixels per art pixel' }, adaptiveResolution: { type: 'bool', default: true }, targetFps: { type: 'number', default: 55, min: 1 },
  ui: 'object?', audio: 'object?', fov: { type: 'number', default: 55, min: 1, max: 179 }, near: { type: 'number', default: 0.3, min: 0 },
  locale: { type: 'string', default: 'auto' }, strings: 'object?', bindings: 'object?', saveKey: { type: 'string', default: 'game' },
  joystick: { type: 'string|bool', default: 'auto' }, blockBrowserKeys: { type: 'bool', default: true, desc: 'while playing, keys the game binds (Ctrl+S, F1, Backspace...) do not reach the browser' }, headless: 'bool?', validate: { type: 'bool', default: true }, decoders: 'string?',
  budget: 'object?', urlState: 'bool?', seed: 'number?', movement: 'object?', threads: { type: 'string|number|bool', default: 'auto' },
  pauseOnBlur: { type: 'bool', default: true }, autoFullscreen: { type: 'bool', default: false, desc: 'the first click or key press enters fullscreen (engine.page)' }, batching: 'bool|object?', lights: { type: 'bool', default: true },
};
