// What the tools say about a page they drive: the address of its headless form, and which renderer drew it.

export function appendQuery(page, query) {
  const at = page.indexOf('#'), base = at < 0 ? page : page.slice(0, at);
  return base + (base.includes('?') ? '&' : '?') + query + page.slice(base.length);
}

const BACKENDS = { webgpu: 'WebGPU', webgl2: 'WebGL2', webgl: 'WebGL', 'native-d3d12': 'Native D3D12' };

/**
 * A page path (or page?query) as the headless page a tool opens: time moves only on step, and the engine reads the other parameters at start
 * @param {string} page @param {Record<string, string> | URLSearchParams} [params] @returns {string}
 */
export function headlessUrl(page, params = {}) {
  const q = new URLSearchParams(params).toString();
  return appendQuery(page, 'threedog-headless' + (q ? '&' + q : ''));
}

/**
 * Which backend drew a picture, in words, from describe().renderer: the headless browser may have no WebGPU, and a WebGL2 picture taken for a WebGPU one misleads
 * @param {{ requested?: string, backend?: string, reason?: string } | null | undefined} r @returns {string}
 */
export function drawnBy(r) {
  if (!r?.backend) return 'unknown backend';
  const name = BACKENDS[r.backend] ?? r.backend;
  return r.requested === 'webgpu' && r.backend !== 'webgpu' && r.backend !== 'native-d3d12' ? `${name} (fallback: WebGPU was asked for${r.reason ? `, ${r.reason}` : ''}; this is not a WebGPU picture)` : name;
}

/** The longer form for the tools that measure: drawnBy plus the GPU and the browser kind @param {any} r @param {string} [kind] @returns {string} */
export const rendererLine = (r, kind) => `Renderer: ${drawnBy(r)} on ${r?.gpu || 'unknown GPU'}${kind ? ` · ${kind} browser` : ''}`;

/**
 * The graphics preset a page actually runs at, in words. The page may pick its own (engine.settings.applyPreset from a URL parameter) above the preset the tool asked the device for,
 * so the header names the settings layer's pick when it is a preset, and says "custom" / the device preset otherwise
 * @param {{ device: string, picked?: string | null }} p device: engine.gfx.quality.preset; picked: engine.settings.get('quality') ('auto' | a preset | 'custom'), absent without the settings module
 * @returns {string}
 */
export const presetRunning = ({ device, picked }) => !picked || picked === 'auto' ? device : picked === 'custom' ? `custom (on ${device})` : picked;
