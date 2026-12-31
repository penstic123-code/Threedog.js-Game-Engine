// Native execution target of the data world (createWorld({ native })): C++ printing, background MSVC compilation, content-hash DLL cache, addon loader.
// Files here: the C++ printer (IR -> one kernel source), the MSVC cache/compile steps, the addon loader; addon/ holds the addon source and msvc-env.cmd.
// Windows MSVC x64 only. Keep vcvars64's baseline SSE2, including for packaged kernels.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { emitIR, MATH_CONSTS } from '../../../engine/core/data/compile.js';
import { NEW } from '../../../engine/core/data/mask.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ADDON_SRC = path.join(__dirname, 'addon');
const ADDON_BUILD = path.resolve(__dirname, '..', '..', 'build-data');   // npm run build (tools/build-addon-data.cmd) writes the .node here
const MSVC_ENV = path.join(ADDON_SRC, 'msvc-env.cmd');

// ---- C++ printer ----
const C_TYPES = {
  f32: 'float',
  f64: 'double',
  i32: 'int32_t',
  u32: 'uint32_t',
  u8: 'uint8_t',
};
// ABI type codes verified by data_core_native addon before invoking run().
const ABI_COL_CODE = { f32: 1, f64: 2, i32: 3, u32: 4, u8: 5 };

const CPP_MATH = {
  sqrt: 'std::sqrt', abs: 'std::fabs', sin: 'std::sin', cos: 'std::cos', tan: 'std::tan',
  asin: 'std::asin', acos: 'std::acos', atan: 'std::atan', floor: 'std::floor', ceil: 'std::ceil',
  round: 'td_round', trunc: 'std::trunc', exp: 'std::exp', log: 'std::log',
  atan2: 'std::atan2', pow: 'std::pow', hypot: 'std::hypot',
};

// Helpers every generated kernel carries: JS ToInt32 for doubles, JS (a/b)|0, and the rand hash.
const CPP_PRELUDE = `static inline double td_round(double v) {
  const double lo = std::floor(v);
  return v - lo >= 0.5 ? std::ceil(v) : lo;
}
static inline int32_t td_i32(double v) {
  if (v >= -2147483648.0 && v <= 2147483647.0) return static_cast<int32_t>(v);
  if (!(v == v) || std::isinf(v)) return 0;
  double m = std::fmod(std::trunc(v), 4294967296.0);
  if (m < 0) m += 4294967296.0;
  return static_cast<int32_t>(static_cast<uint32_t>(static_cast<uint64_t>(m)));
}
static inline uint32_t td_u32(double v) { return static_cast<uint32_t>(td_i32(v)); }
static inline int32_t td_idiv(int64_t a, int64_t b) { return b == 0 ? 0 : static_cast<int32_t>(a / b); }
static inline uint32_t td_pcg(uint32_t x) {
  uint32_t s = x * 747796405u + 2891336453u;
  uint32_t w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
static inline double td_rand(uint32_t seed, uint32_t ent, uint32_t tick, uint32_t k) {
  uint32_t h = td_pcg(seed ^ (ent * 0x9E3779B1u));
  h = td_pcg(h ^ tick);
  h = td_pcg(h ^ (k * 0x85EBCA6Bu));
  return (h >> 8) * (1.0 / 16777216.0);
}`;

// highWords: how many mask words above word 0 the system tests. They arrive as read-only columns after the component columns, their required bits as
// params after the system's own, so the kernel's run() signature (and the addon) stays the same; with none the source is what it always was.
function generateCpp(stmts, colSpecs, paramNames, highWords = 0) {
  const hasF64 = colSpecs.some(c => c.type === 'f64');
  const numType = hasF64 ? 'double' : 'float';
  const numLit = v => {
    const s = String(v);
    if (hasF64) return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
    return s.includes('.') || s.includes('e') || s.includes('E') ? `${s}f` : `${s}.0f`;
  };
  const CAST = {
    fi: c => `td_i32(${c})`, fu: c => `td_u32(${c})`,
    if: c => `static_cast<${numType}>(${c})`, uf: c => `static_cast<${numType}>(${c})`, bf: c => `static_cast<${numType}>(${c})`,
    iu: c => `static_cast<uint32_t>(${c})`, ui: c => `static_cast<int32_t>(${c})`,
    bi: c => `static_cast<int32_t>(${c})`, bu: c => `static_cast<uint32_t>(${c})`,
    ib: c => `(${c} != 0)`, ub: c => `(${c} != 0)`, fb: c => `(${c} != 0)`,
  };
  const SHIFT = r => `(static_cast<uint32_t>(${r}) & 31u)`;

  const target = {
    numLit,
    intLit: v => (v < 0 ? `(${v})` : `${v}`),
    uintLit: v => `${v}u`,
    dtExpr: hasF64 ? 'static_cast<double>(dt)' : 'dt',
    param: n => `_p_${n}`,
    colAccess: v => `${v}[_i]`,
    mathConst: n => (hasF64 ? MATH_CONSTS[n] : `${MATH_CONSTS[n]}f`),
    mod: (l, r) => `std::fmod(${l}, ${r})`,
    eqOp: op => (op === '===' ? '==' : op === '!==' ? '!=' : op),
    logical(op, left, right, type) {
      if (type === 'b') return '(' + left + ' ' + op + ' ' + right + ')';
      // Logical expressions return an operand. Evaluate the left exactly once.
      const test = type === 'f' ? 'std::fabs(td_left) > 0' : 'td_left != 0';
      const result = op === '&&' ? right + ' : td_left' : 'td_left : ' + right;
      return '([&](){ const auto td_left = ' + left + '; return ' + test + ' ? ' + result + '; }())';
    },
    cast: (c, from, to) => (from === to ? c : CAST[from + to](c)),
    bitop(op, l, r) {
      if (op === '<<') return `static_cast<int32_t>(static_cast<uint32_t>(${l}) << ${SHIFT(r)})`;
      if (op === '>>' || op === '>>>') return `(${l} >> ${SHIFT(r)})`;
      return `(${l} ${op} ${r})`;
    },
    imul: (a, b) => `static_cast<int32_t>(static_cast<uint32_t>(${a}) * static_cast<uint32_t>(${b}))`,
    idiv: (a, b) => `td_idiv(static_cast<int64_t>(${a}), static_cast<int64_t>(${b}))`,
    rand: k => `static_cast<${numType}>(td_rand(seed, static_cast<uint32_t>(_i), tick, ${k}))`,
    mathCall(name, args) {
      if (CPP_MATH[name]) return `${CPP_MATH[name]}(${args.join(', ')})`;
      if (name === 'min' || name === 'max') {
        const fn = name === 'min' ? 'std::fmin' : 'std::fmax';
        return args.reduce((acc, a) => `${fn}(${acc}, ${a})`);
      }
      if (name === 'sign') {
        const z = numLit(0), o = numLit(1);
        return `((${args[0]}) > ${z} ? ${o} : ((${args[0]}) < ${z} ? -${o} : ${z}))`;
      }
    },
    intDecl: 'int32_t',
    decl: (kind, t, name, init) => {
      const ty = t === 'i' ? 'int32_t' : t === 'u' ? 'uint32_t' : t === 'b' ? 'bool' : numType;
      return `${kind === 'const' ? 'const ' : ''}${ty} ${name} = ${init ?? (t === 'f' ? numLit(0) : '0')};`;
    },
    returnStmt: 'goto _td_next;',
  };

  const bodyCpp = emitIR(stmts, target, '      ');
  const colDecls = colSpecs.map((c, idx) => {
    const ct = C_TYPES[c.type];
    return `  ${ct}* __restrict ${c.varName} = static_cast<${ct}*>(cols[${idx}]);`;
  });
  const paramDecls = paramNames.map((n, i) => `  const ${numType} _p_${n} = static_cast<${numType}>(params[${i}]);`);
  for (let k = 0; k < highWords; k++) {
    colDecls.push(`  const int32_t* __restrict _hm${k} = static_cast<const int32_t*>(cols[${colSpecs.length + k}]);`);
    paramDecls.push(`  const int32_t _hr${k} = static_cast<int32_t>(params[${paramNames.length + k}]);`);
  }
  const highTests = Array.from({ length: highWords }, (_, k) => `    if ((_hm${k}[_i] & _hr${k}) != _hr${k}) continue;`);

  const abiCodes = [
    ...colSpecs.map(c => ABI_COL_CODE[c.type] ?? 0),
    ...Array.from({ length: highWords }, () => ABI_COL_CODE.i32),
  ];
  const totalCols = abiCodes.length;
  const totalParams = paramNames.length + highWords;

  return [
    '#include <cmath>',
    '#include <cstdint>',
    '',
    CPP_PRELUDE,
    '',
    `extern "C" __declspec(dllexport) int32_t td_abi_ncol() { return ${totalCols}; }`,
    `extern "C" __declspec(dllexport) int32_t td_abi_nparams() { return ${totalParams}; }`,
    `extern "C" __declspec(dllexport) int32_t td_abi_col_type(int32_t idx) { static const int32_t t[] = { ${abiCodes.length ? abiCodes.join(', ') : '0'} }; return (idx >= 0 && idx < ${totalCols}) ? t[idx] : 0; }`,
    '',
    'extern "C" __declspec(dllexport) void run(void** cols, const int32_t* __restrict mask, int32_t req, int start, int end, float dt, const double* params, uint32_t seed, uint32_t tick) {',
    ...colDecls,
    ...paramDecls,
    '  for (int _i = start; _i < end; _i++) {',
    `    if ((mask[_i] & (req | ${NEW})) != req) continue;`, // NEW: born this tick, first run next tick
    ...highTests,
    '    {', // inner block: `return` becomes goto, which may not jump into the scope of a later declaration
    bodyCpp.trimEnd(),
    '    }',
    '    _td_next:;',
    '  }',
    '}',
    '',
  ].join('\n');
}

// ---- addon, MSVC compile, cache ----

let cachedAddon = null;
export function getNativeAddon() {
  if (cachedAddon) return cachedAddon;
  const candidates = [
    path.join(ADDON_BUILD, 'data_core_native.node'),
    path.join(ADDON_BUILD, 'Release', 'data_core_native.node'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedAddon = require(p);
      return cachedAddon;
    }
  }
  throw codedError('native-data-addon-missing', 'data native addon not built. Run: npm run build (in packages/native)');
}

// 缓存目录：THREEDOG_SYSCACHE 优先（打包产物用它指到 exe 旁的 syscache/，打包时也用它收集预编译物），否则本机 LOCALAPPDATA。
function getCacheDir() {
  const dir = process.env.THREEDOG_SYSCACHE || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'threedog-native', 'syscache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 发行模式（tools/pack.mjs 的启动器设 THREEDOG_PACKED=1）：玩家机上没有 MSVC，只认打包时预编译好的 <hash>.dll；
// 缺或过期（cpp 内容变了 hash 就变）直接报名字明确的错，绝不去调编译器——同一套 hash/缓存逻辑，没有第二条编译路径。
const isPackedBuild = () => process.env.THREEDOG_PACKED === '1';
// 打包预热模式（THREEDOG_NATIVE_COLLECT=1）：system 一定义就同步编译，把游戏用到的所有原生 system 的 dll 收进缓存目录。
const isCollectingNative = () => process.env.THREEDOG_NATIVE_COLLECT === '1';

function artifactMissing(hash, dir) {
  return codedError('native-artifact-missing', `packed build has no precompiled native system ${hash}.dll in ${dir} (missing or stale: the system code changed after packing). Re-pack the game with tools/pack.mjs; the player's machine never compiles.`);
}

function cleanupTemps(tmpDll, tmpObj) {
  const base = tmpDll.slice(0, -4);
  for (const f of [tmpObj, `${base}.lib`, `${base}.exp`]) {
    try { fs.unlinkSync(f); } catch {}
  }
}

const published = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
const kernelFlags = '/nologo /O2 /fp:precise /LD /EHsc';

function prepareCompile(cpp) {
  const cacheDir = getCacheDir();
  const hash = crypto.createHash('sha256').update('msvc-x64-sse2 ' + kernelFlags + '\n').update(cpp).digest('hex').slice(0, 16);
  const cppPath = path.join(cacheDir, `${hash}.cpp`);
  const dllPath = path.join(cacheDir, `${hash}.dll`);
  if (published(dllPath)) return { cached: true, dllPath, cppPath, hash };
  if (isPackedBuild()) throw artifactMissing(hash, cacheDir);

  if (!fs.existsSync(cppPath)) fs.writeFileSync(cppPath, cpp, 'utf8');
  return { cached: false, cacheDir, dllPath, cppPath, hash };
}

function compilerOptions({ cppPath, cacheDir, hash }) {
  const tag = `${process.pid}_${crypto.randomUUID()}`;
  const tmpDll = path.join(cacheDir, `${hash}.${tag}.dll`);
  const tmpObj = path.join(cacheDir, `${hash}.${tag}.obj`);
  const env = {
    ...process.env,
    TD_MSVC_ENV: MSVC_ENV,
    TD_CPP: cppPath,
    TD_DLL: tmpDll,
    TD_OBJ: tmpObj,
  };
  // CL and _CL_ can inject /arch or floating point overrides before or after the command.
  for (const key of Object.keys(env)) if (/^(CL|_CL_)$/i.test(key)) delete env[key];
  const cmdLine = 'call "%TD_MSVC_ENV%" && cl ' + kernelFlags + ' /Fe:"%TD_DLL%" /Fo:"%TD_OBJ%" "%TD_CPP%"';
  return { cmdLine, env, tmpDll, tmpObj };
}

function finalizeDll(tmpDll, tmpObj, dllPath) {
  cleanupTemps(tmpDll, tmpObj);
  try {
    fs.renameSync(tmpDll, dllPath);
  } catch (err) {
    try { fs.unlinkSync(tmpDll); } catch {}
    // Only a published DLL can turn a concurrent rename failure into success.
    if (!published(dllPath)) throw err;
  }
}

export function compileNativeSync(cpp) {
  const prep = prepareCompile(cpp);
  if (prep.cached) return prep.dllPath;
  Object.assign(prep, compilerOptions(prep));

  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${prep.cmdLine}"`], {
    env: prep.env,
    cwd: prep.cacheDir,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true, // cmd.exe does not understand the backslash-escaped quotes Node would add
  });
  if (r.status !== 0) {
    cleanupTemps(prep.tmpDll, prep.tmpObj);
    try { fs.unlinkSync(prep.tmpDll); } catch {}
    throw codedError('native-msvc-compile-failed', `MSVC compile failed (exit ${r.status}): ${(r.stdout || '') + (r.stderr || '')}`);
  }
  finalizeDll(prep.tmpDll, prep.tmpObj, prep.dllPath);
  return prep.dllPath;
}

// One compiler per JS host. Map insertion order is the cold queue. A killed
// process retains its slot until close but cannot publish over a new request.
const builds = new Map();
let running = null;
function compileStats() {
  return { active: running ? 1 : 0, pending: builds.size - (running?.listeners.size ? 1 : 0) };
}

export function compileNativeAsync(cpp, onDone) {
  const prep = prepareCompile(cpp);
  if (prep.cached) {
    onDone?.(null, prep.dllPath);
    return { dllPath: prep.dllPath, cancel() {} };
  }
  let job = builds.get(prep.dllPath);
  if (!job) {
    job = { prep, listeners: new Set(), child: null };
    builds.set(prep.dllPath, job);
  }
  const listener = { onDone };
  job.listeners.add(listener);
  pumpCompiler();
  return {
    dllPath: prep.dllPath,
    cancel() {
      if (!job.listeners.delete(listener) || job.listeners.size || builds.get(prep.dllPath) !== job) return;
      builds.delete(prep.dllPath);
      try { job.child?.kill(); } catch {}
    },
  };
}

function finishCompile(job, failure) {
  const { dllPath } = job.prep;
  if (builds.get(dllPath) === job) builds.delete(dllPath);
  running = null;
  job.child = null;
  try {
    for (const listener of job.listeners) listener.onDone?.(failure ?? null, failure ? null : dllPath);
  } finally {
    job.listeners.clear();
    pumpCompiler();
  }
}

function pumpCompiler() {
  if (running || !builds.size) return;
  const job = running = builds.values().next().value;
  const { prep, listeners } = job;
  let options;
  try {
    if (published(prep.dllPath)) return queueMicrotask(() => finishCompile(job));
    options = compilerOptions(prep);
    job.child = spawn('cmd.exe', ['/d', '/s', '/c', `"${options.cmdLine}"`], {
      env: options.env,
      cwd: prep.cacheDir,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  } catch (error) {
    return queueMicrotask(() => finishCompile(job, error));
  }
  const { child } = job;
  const { tmpDll, tmpObj } = options;
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  // close follows both exit and a failed spawn. Publish and notify only there.
  let failure;
  child.on('error', err => { failure ??= err; });
  child.once('close', code => {
    if (!listeners.size || failure || code !== 0) {
      cleanupTemps(tmpDll, tmpObj);
      try { fs.unlinkSync(tmpDll); } catch {}
      failure ??= codedError('native-msvc-compile-failed', `MSVC compile failed (exit ${code}): ${output}`);
    } else {
      try { finalizeDll(tmpDll, tmpObj, prep.dllPath); } catch (err) { failure = err; }
    }
    finishCompile(job, failure);
  });
}

// Implicit trials must preserve JS column results. One f32 add/subtract or
// multiply rounds once into the destination (products fit in 48 significant
// bits). Chained arithmetic, float dt, params, mixed widths, signed overflow
// and math library calls stay on JS unless the application selects a target.
function preservesJs(ir, specs) {
  if (!ir.length || new Set(specs.map(c => c.arr)).size !== specs.length) return false;
  const types = new Map(specs.map(c => [c.varName, c.type]));
  return ir.every(statement => {
    const e = statement.expr;
    if (statement.op !== 'expr') return false;
    if (e.op === 'update') return e.arg.op === 'col' && ['u8', 'u32'].includes(types.get(e.arg.varName));
    if (e.op !== 'assign' || e.left.op !== 'col') return false;
    const type = types.get(e.left.varName), r = e.right;
    if (e.operator === '=' && r.op === 'col') return types.get(r.varName) === type;
    if (type !== 'f32' && type !== 'f64') return false;
    const exact = a => a.op === 'col' ? types.get(a.varName) === type :
      a.op === 'num' && Number.isFinite(a.value) && (type === 'f64' || Math.fround(a.value) === a.value);
    if (e.operator === '=' && r.op === 'binary') return ['+', '-', '*'].includes(r.operator) && exact(r.left) && exact(r.right);
    return ['=', '+=', '-=', '*='].includes(e.operator) && exact(r);
  });
}

/** The object createWorld({ native }) takes: what the world needs from a native target, nothing else */
export const nativeTarget = {
  preservesJs,
  compileStats,
  poolStats: () => cachedAddon ? { capacity: cachedAddon.threadCount(), workers: cachedAddon.workerCount?.() ?? null, lastWorkers: cachedAddon.lastWorkers?.() ?? null } : null,
  print: (ir, colSpecs, paramNames, highWords) => generateCpp(ir, colSpecs, paramNames, highWords),
  compileAsync: compileNativeAsync,
  compileSync: compileNativeSync,
  load: dllPath => getNativeAddon().load(dllPath),
  exec: (...args) => getNativeAddon().exec(...args),
  unload: handle => getNativeAddon().unload(handle),
  isCollecting: isCollectingNative,
};
