// 40 个组件的数据世界：第 31 个起放在掩码字 1。同一组系统在 js / native / gpu 上跑，比结果（整数列逐位、浮点列 1e-4 内）。
// 用到的地方：engine tests/specs/data-core.mjs（js，Node 里）、tests/data-words 页面（gpu，浏览器）、packages/native/examples/data-words.mjs（native）。
// 系统特意混着用：只用字 0 的、字 0 和字 1 都用的、只靠字 1 区分谁跑谁不跑的，这样漏检高位字、错用位、把字 0 的位当字 1 用都会让结果不同。

export const N = 3000;
export const TICKS = 4;
export const COMPONENTS = 40;
const FLOAT_TOL = 1e-4;

/** which components entity i starts with (C3 for all; the rest by pattern so every system has entities it must skip) */
export function startsWith(i) {
  const has = { C3: true };
  if (i % 3 !== 0) has.C35 = true;
  if (i % 2 === 0) has.C36 = true;
  if (i % 5 === 0) has.C39 = true;
  if (i % 7 === 0) has.C29 = true;   // the last word-0 component
  return has;
}

/** @param {(opts: object) => any} createWorld @param {string} target @param {object | null} gpu { renderer, tsl } */
export async function runWords(createWorld, target, gpu = null) {
  const world = createWorld({ capacity: N, target, seed: 99 });
  if (gpu) world.setGpu(gpu);
  for (let c = 0; c < COMPONENTS; c++) world.define.component(`C${c}`, { v: 'i32', f: 'f32' });
  for (let i = 0; i < N; i++) {
    const init = {};
    for (const name of Object.keys(startsWith(i))) init[name] = { v: (i * 7 + Number(name.slice(1))) % 97, f: i * 0.01 };
    world.spawn(init);
  }
  const opts = { target };
  // a system's function takes the written components first, then the read ones (world.system)
  const systems = [
    // word 0 only, in a world that has word 1: runs on every entity with C3 (all), as before
    world.system('low', { ...opts, reads: [], writes: ['C3'] }, (a) => { a.v = (a.v + 1) & 1023; a.f += 0.5; }),
    // word 0 and word 1: needs C3 and C35, writes C36 (so also needs C36)
    world.system('mixed', { ...opts, reads: ['C3', 'C35'], writes: ['C36'] }, (c, a, b, dt) => {
      c.v = (c.v ^ b.v) + (a.v & 255);
      c.f = c.f * 0.5 + b.f + dt;
    }),
    // word 1 only, two components in it: C35 and C39
    world.system('high', { ...opts, reads: ['C39'], writes: ['C35'] }, (b, e) => { b.v = (b.v * 3 + e.v) & 65535; b.f -= e.f * 0.25; }),
    // the last word-0 component with a word-1 one
    world.system('edge', { ...opts, reads: ['C29'], writes: ['C39'] }, (e, d) => { e.v = e.v + d.v + 1; }),
  ];
  for (const s of systems) await s.ready;
  for (const s of world.describe().systems) {
    if (s.target !== target) throw new Error(`data words: system '${s.name}' expected target '${target}', got '${s.target}' (${s.nativeReason})`);
  }
  for (let t = 0; t < TICKS; t++) {
    const p = world.step(1 / 30);
    if (p) await p;
  }
  if (gpu) await world.sync();
  const cols = {};
  for (const c of ['C3', 'C29', 'C35', 'C36', 'C39']) {
    for (const f of ['v', 'f']) cols[`${c}.${f}`] = Array.from(world.columns[c][f].subarray(0, N));
  }
  world.dispose();
  return cols;
}

/** The js result worked out by hand, without the data world: what each entity's columns must end as. */
export function expectedWords() {
  const f32 = Math.fround;
  const cols = {};
  for (const c of ['C3', 'C29', 'C35', 'C36', 'C39']) { cols[`${c}.v`] = new Array(N).fill(0); cols[`${c}.f`] = new Array(N).fill(0); }
  for (let i = 0; i < N; i++) {
    const has = startsWith(i);
    for (const name of Object.keys(has)) { cols[`${name}.v`][i] = (i * 7 + Number(name.slice(1))) % 97; cols[`${name}.f`][i] = f32(i * 0.01); }
  }
  const dt = 1 / 30;
  for (let t = 0; t < TICKS; t++) {
    // schedule order (writers before readers, core/data/schedule.js): low (C3), edge (C39, read by high), high (C35, read by mixed), mixed
    for (let i = 0; i < N; i++) {
      cols['C3.v'][i] = (cols['C3.v'][i] + 1) & 1023; cols['C3.f'][i] = f32(cols['C3.f'][i] + 0.5);
    }
    for (let i = 0; i < N; i++) {
      const has = startsWith(i);
      if (has.C29 && has.C39) cols['C39.v'][i] = (cols['C39.v'][i] + cols['C29.v'][i] + 1) | 0;
    }
    for (let i = 0; i < N; i++) {
      const has = startsWith(i);
      if (has.C35 && has.C39) {
        cols['C35.v'][i] = (cols['C35.v'][i] * 3 + cols['C39.v'][i]) & 65535;
        cols['C35.f'][i] = f32(cols['C35.f'][i] - cols['C39.f'][i] * 0.25);
      }
    }
    for (let i = 0; i < N; i++) {
      const has = startsWith(i);
      if (has.C35 && has.C36) {
        cols['C36.v'][i] = ((cols['C36.v'][i] ^ cols['C35.v'][i]) + (cols['C3.v'][i] & 255)) | 0;
        cols['C36.f'][i] = f32(cols['C36.f'][i] * 0.5 + cols['C35.f'][i] + dt);
      }
    }
  }
  return cols;
}

/** Throws naming the first column that differs: integer columns bit for bit, float ones within FLOAT_TOL. @returns {string} a one-line summary */
export function compareWords(ref, got, label) {
  for (const [name, a] of Object.entries(ref)) {
    const b = got[name];
    const isInt = name.endsWith('.v');
    let bad = 0, worst = 0, first = -1;
    for (let i = 0; i < N; i++) {
      const d = Math.abs(a[i] - b[i]);
      if (isInt ? d !== 0 : d > FLOAT_TOL * Math.max(1, Math.abs(a[i]))) { bad++; if (first < 0) first = i; }
      worst = Math.max(worst, d);
    }
    if (bad) throw new Error(`data words ${label}: ${name} differs in ${bad}/${N} entities (first ${first}: ${a[first]} vs ${b[first]}, max diff ${worst})`);
  }
  return `data words ${label}: ${Object.keys(ref).length} columns x ${N} entities match (int bit-exact, floats within ${FLOAT_TOL})`;
}
