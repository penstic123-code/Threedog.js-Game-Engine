// 记分板 --bench 的耗时拆分（scoreboard-native.mjs --profile cpu|gpu）。
//   cpu：给 addon 每个导出函数计时，帧时间 - addon 内时间 = JS（节点更新、命令编码）；beginFrame/readBuffer/readTexture 里含等 GPU。
//   gpu：读 describe().frame 的逐 pass GPU 时间（不阻塞，CPU 与 GPU 照常重叠），按 pass 名汇总 selfMs。
import { native } from '../src/addon.js';

const now = () => Number(process.hrtime.bigint()) / 1e6;

export function profileCpu() {
  const acc = new Map();   // name -> { ms, calls }
  for (const name of Object.keys(native)) {
    const fn = native[name];
    if (typeof fn !== 'function') continue;
    const slot = { ms: 0, calls: 0 };
    acc.set(name, slot);
    native[name] = function (...a) {
      const t = now();
      try { return fn.apply(this, a); } finally { slot.ms += now() - t; slot.calls++; }
    };
  }
  return {
    report(frames, totalMs) {
      const rows = [...acc].filter(([, s]) => s.calls > 0).sort((a, b) => b[1].ms - a[1].ms);
      const inAddon = rows.reduce((s, [, v]) => s + v.ms, 0);
      const out = [`PROFILE cpu frame ${(totalMs / frames).toFixed(2)} ms  JS ${((totalMs - inAddon) / frames).toFixed(2)}  addon ${(inAddon / frames).toFixed(2)}`];
      for (const [name, s] of rows) out.push(`  ${name.padEnd(22)} ${(s.ms / frames).toFixed(3).padStart(8)} ms  ${(s.calls / frames).toFixed(1).padStart(7)} calls/frame`);
      return out.join('\n');
    },
  };
}

export function profileGpu(frame) {
  // 读 describe().frame（时间戳不阻塞，约 2 帧前的结果）：每个新 serial 的帧把各节点 selfMs 按名字累加，不再包 timer query、不再每帧等 GPU
  const acc = new Map();   // name -> { ms, n }
  let frames = 0, total = 0, lastSerial = -1;
  const collect = () => {
    const f = frame.describe();
    if (f.frame === undefined || f.frame === lastSerial || f.gpuMs === null) return;
    lastSerial = f.frame;
    frames++;
    total += f.gpuMs;
    for (const p of f.passes) {
      if (p.selfMs === undefined) continue;
      const s = acc.get(p.name) || { ms: 0, n: 0 };
      s.ms += p.selfMs; s.n++;
      acc.set(p.name, s);
    }
    const other = acc.get('(other)') || { ms: 0, n: 0 };
    other.ms += f.otherMs ?? 0; other.n++;
    acc.set('(other)', other);
  };
  return {
    frameStart() {},
    frameEnd() { collect(); },
    report() {
      const rows = [...acc].sort((a, b) => b[1].ms - a[1].ms);
      const out = [`PROFILE gpu over ${frames} frames: GPU total ${(total / Math.max(1, frames)).toFixed(2)} ms/frame (self ms/frame, count/frame)`];
      for (const [label, s] of rows) out.push(`  ${label.padEnd(48)} ${(s.ms / Math.max(1, frames)).toFixed(3).padStart(8)}  ${(s.n / Math.max(1, frames)).toFixed(1).padStart(6)}`);
      return out.join('\n');
    },
  };
}

// js：V8 采样只覆盖 --bench 的帧，按函数自身时间排前 25（看 JS 时间花在 three 还是本后端）
export async function profileJs() {
  const { Session } = await import('node:inspector');
  const s = new Session();
  s.connect();
  const post = (m, p) => new Promise((res, rej) => s.post(m, p, (e, r) => (e ? rej(e) : res(r))));
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 200 });
  await post('Profiler.start');
  return {
    async report(frames) {
      const { profile } = await post('Profiler.stop');
      const self = new Map();
      const byId = new Map(profile.nodes.map(n => [n.id, n]));
      const counts = new Map();
      for (const id of profile.samples) counts.set(id, (counts.get(id) || 0) + 1);
      const total = profile.samples.length;
      const ms = (profile.endTime - profile.startTime) / 1000;
      for (const [id, c] of counts) {
        const f = byId.get(id).callFrame;
        const key = `${f.functionName || '(anon)'} ${f.url.split('/').slice(-2).join('/')}:${f.lineNumber + 1}`;
        self.set(key, (self.get(key) || 0) + c);
      }
      const rows = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25);
      return [`PROFILE js self time (ms/frame)`, ...rows.map(([k, c]) => `  ${(c / total * ms / frames).toFixed(3).padStart(7)}  ${k}`)].join('\n');
    },
  };
}
