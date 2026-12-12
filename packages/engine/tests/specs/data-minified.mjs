// The data-world compiler (core/data/compile.js) on minified systems: the same systems bundled and minified by rolldown (vite's bundler and minifier) still compile to the
// subset the native and gpu targets print, and compute the same as the source. A minifier writes if / else as `c ? (a, b) : d`, an early `continue` as `x > t || (y += t)`,
// and folds a statement into a return; the compiler reads these as the statements they stand for. It renames the helpers' own bindings
// (`helpers: { lerp: e }`) but keeps property names, so a system that calls h.lerp(...) through its helpers argument still finds every helper.
import { build } from 'rolldown';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorld } from '../../core/data/world.js';
import { compileSystem } from '../../core/data/compile.js';


// Written as a game would; the bundle minifies them as a release build does
const SOURCE = `
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (h, k) => Math.imul(h ^ k, 0x45d9f3b);
export const helpers = { lerp, mix };
export const systems = {
  ifElse: (e, dt) => {
    if (e.hp < 0) { e.alive = 0; e.t = 0; } else { e.t += dt; }
    for (let i = 0; i < 4; i++) { if (e.x > i) continue; e.y += i; }
    if (e.t > 0.1) { e.t = 0; return; }
    if (e.k > 2) e.k -= 1;
    e.z = e.x + e.y;
  },
  notTaken: (e) => {
    if (!(e.x > 1)) { e.y = e.y * 0.5; e.k += 1; }
    if (e.k > 3 && e.y < 2) e.hp = e.hp - 1;
  },
  move: (p, dt) => { p.x += p.y * dt; p.z += p.t * dt; },
  withHelpers: (e, dt, h) => {
    for (let i = 0; i < 3; i++) e.k = h.mix(e.k, i + 1) & 1023;
    e.z = h.lerp(e.z, e.x, 0.25) + dt;
    if (e.k > 500) e.y = h.lerp(e.y, 0, 0.5);
  },
};`;

const FIELDS = { hp: 'f32', alive: 'i32', t: 'f32', x: 'f32', y: 'f32', z: 'f32', k: 'i32' };

/** Run one system for a few ticks over varied entities; the columns at the end */
function runOn(fn, helpers) {
  let ir;
  const w = createWorld({ capacity: 32, tickRate: 30, target: 'js', compile: (...a) => { const r = compileSystem(...a); ir = r.ir; return r; } });
  w.define.component('E', FIELDS);
  for (let i = 0; i < 32; i++) w.spawn({ E: { hp: (i % 5) - 2, alive: 1, t: (i % 7) * 0.02, x: (i % 6) - 1, y: i * 0.25, z: 0, k: i % 5 } });
  w.system('s', { writes: ['E'], helpers }, fn);
  for (let k = 0; k < 6; k++) w.step(1 / 30);
  const cols = Object.fromEntries(Object.keys(FIELDS).map(f => [f, [...w.columns.E[f]]]));
  w.dispose();
  return { ir, cols };
}

// Runs in Node: the page is only what the runner needs to open (not used)
export const specs = [
  {
    name: 'data world: systems minified by rolldown compile to the native / gpu subset (no fallback) and compute the same as their source',
    url: '/tests/threads/',
    async run({ check }) {
      const dir = mkdtempSync(join(tmpdir(), 'td-min-'));
      try {
        writeFileSync(join(dir, 'systems.js'), SOURCE);
        const out = await build({ input: join(dir, 'systems.js'), write: false, logLevel: 'silent', output: { format: 'esm', minify: true } });
        const code = out.output[0].code;
        const minMod = await import('data:text/javascript,' + encodeURIComponent(code));
        const srcMod = await import('data:text/javascript,' + encodeURIComponent(SOURCE));
        const min = minMod.systems, src = srcMod.systems;
        check('the bundle really uses the minifier forms (?: with a sequence, || for a skipped statement)', /\?\([^)]*,/.test(code) && /\|\|\(/.test(code), code);
        check('the bundle renamed the helpers\' bindings (a by-name lookup would find nothing)', !/\blerp\s*\(|\bmix\s*\(/.test(code.replace(/\.(lerp|mix)\(/g, '')), code);
        for (const n of Object.keys(src)) {
          const a = runOn(src[n], srcMod.helpers), b = runOn(min[n], minMod.helpers);
          check(`${n}: the minified system compiles to the subset (an IR the native and gpu targets print)`, a.ir !== null && b.ir !== null, min[n].toString());
          check(`${n}: and computes the same as its source`, JSON.stringify(a.cols) === JSON.stringify(b.cols), JSON.stringify({ src: a.cols, min: b.cols }).slice(0, 400));
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  },
];
