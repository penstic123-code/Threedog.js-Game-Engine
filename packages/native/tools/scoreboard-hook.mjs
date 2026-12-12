// Node module loader hook for scoreboard native runs:
// - Maps 'three', 'three/webgpu', 'three/tsl', 'three/addons/*' to single-instance three/src + ScoreboardWebGPURenderer
// - Applies HTML importmap entries
// - Serves the extracted <script type="module"> from a virtual URL inside thirdparty/three-examples/
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { MAP as BASE_MAP } from '../src/three-src-hooks.mjs';

const req = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const threeDir = dirname(dirname(req.resolve('three')));
const THREE_WEBGPU_WRAPPER = pathToFileURL(join(here, 'scoreboard-three-webgpu.mjs')).href;
const INSPECTOR_STUB = pathToFileURL(join(here, 'scoreboard-inspector-stub.mjs')).href;
const THREE_TSL = BASE_MAP['three/tsl'];
const MAP = { ...BASE_MAP, three: THREE_WEBGPU_WRAPPER, 'three/webgpu': THREE_WEBGPU_WRAPPER };
const THREE_JSM = join(threeDir, 'examples/jsm');

let state = { scriptUrl: null, scriptSource: null, importMap: {}, examplesDir: null };

export function initialize(data) {
  if (data) state = data;
}

function mapTarget(target) {
  if (/three\.(webgpu|core|module)(\.min)?\.js$/.test(target)) return THREE_WEBGPU_WRAPPER;
  if (/three\.tsl(\.min)?\.js$/.test(target)) return THREE_TSL;
  if (target.startsWith('./jsm/')) {
    const p = join(THREE_JSM, target.slice(6));
    if (existsSync(p)) return pathToFileURL(p).href;
  }
  if ((target.startsWith('./') || target.startsWith('../')) && state.examplesDir) {
    const abs = resolvePath(state.examplesDir, target);
    if (existsSync(abs)) return pathToFileURL(abs).href;
  }
  return null;
}

export async function resolve(specifier, context, next) {
  if (state.scriptUrl && specifier === state.scriptUrl) {
    return { url: state.scriptUrl, shortCircuit: true };
  }
  if (MAP[specifier]) {
    return { url: MAP[specifier], shortCircuit: true };
  }
  if (specifier === 'three/addons/inspector/Inspector.js' || specifier.endsWith('/inspector/Inspector.js')) {
    return { url: INSPECTOR_STUB, shortCircuit: true };
  }
  if (specifier.startsWith('three/addons/')) {
    const rel = specifier.slice('three/addons/'.length);
    const p = join(THREE_JSM, rel);
    if (existsSync(p)) return { url: pathToFileURL(p).href, shortCircuit: true };
    if (state.examplesDir) {
      const p2 = join(state.examplesDir, 'jsm', rel);
      if (existsSync(p2)) return { url: pathToFileURL(p2).href, shortCircuit: true };
    }
  }
  if (specifier.startsWith('./jsm/')) {
    const rel = specifier.slice('./jsm/'.length);
    const p = join(THREE_JSM, rel);
    if (existsSync(p)) return { url: pathToFileURL(p).href, shortCircuit: true };
  }
  if (specifier.includes('rapier3d-compat')) {
    try {
      const p = req.resolve('@dimforge/rapier3d-compat/rapier.es.js');
      return { url: pathToFileURL(p).href, shortCircuit: true };
    } catch {
      try {
        const p = req.resolve('@dimforge/rapier3d-compat');
        return { url: pathToFileURL(p).href, shortCircuit: true };
      } catch {}
    }
  }

  // Exact or prefix match in HTML importmap
  if (state.importMap) {
    if (state.importMap[specifier]) {
      const mapped = mapTarget(state.importMap[specifier]);
      if (mapped) return { url: mapped, shortCircuit: true };
    }
    for (const [k, v] of Object.entries(state.importMap)) {
      if (k.endsWith('/') && specifier.startsWith(k)) {
        const mapped = mapTarget(v + specifier.slice(k.length));
        if (mapped) return { url: mapped, shortCircuit: true };
      }
    }
  }

  // Direct relative imports of three build bundles from examples
  if (specifier.endsWith('/build/three.webgpu.js') || specifier.endsWith('/build/three.module.js') || specifier.endsWith('/build/three.core.js')) {
    return { url: THREE_WEBGPU_WRAPPER, shortCircuit: true };
  }
  if (specifier.endsWith('/build/three.tsl.js')) {
    return { url: THREE_TSL, shortCircuit: true };
  }

  return next(specifier, context);
}

export async function load(url, context, next) {
  if (state.scriptUrl && url === state.scriptUrl) {
    return { format: 'module', source: state.scriptSource, shortCircuit: true };
  }
  if (url.endsWith('/src/math/MathUtils.js')) {
    let src = readFileSync(fileURLToPath(url), 'utf8');
    src = 'let __sbUuid = 0x9E3779B9;\n' + src.replace(
      /const d0 = Math\.random\(\) \* 0xffffffff \| 0;\s*const d1 = Math\.random\(\) \* 0xffffffff \| 0;\s*const d2 = Math\.random\(\) \* 0xffffffff \| 0;\s*const d3 = Math\.random\(\) \* 0xffffffff \| 0;/,
      'const d0 = (__sbUuid = (__sbUuid + 0x6D2B79F5) | 0), d1 = Math.imul(d0 ^ (d0 >>> 15), 1 | d0), d2 = (d1 + Math.imul(d1 ^ (d1 >>> 7), 61 | d1)) ^ d1, d3 = d2 ^ (d2 >>> 14);'
    );
    return { format: 'module', source: src, shortCircuit: true };
  }
  return next(url, context);
}
