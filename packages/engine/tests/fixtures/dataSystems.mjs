// 数据世界的固定系统集：只用掩码字 0（前 30 个组件）的系统，生成的 JS 与 C++ 源码要和多字掩码之前逐字相同。
// data-world-code.json 是这些系统在多字掩码之前的引擎上生成的源码；data-core（JS）与 native 的 data-words（C++）拿它比。
// 换了代码生成本身（不是掩码）时，用旧引擎重新生成那份 JSON，不要手改。

const lerp = (a, b, t) => a + (b - a) * t;
const mix = (h, k) => Math.imul(h ^ k, 0x45d9f3b);

export const SNAPSHOT_SYSTEMS = [
  {
    name: 'move',
    components: [['Position', { x: 'f32', y: 'f32' }], ['Velocity', { x: 'f32', y: 'f32' }]],
    opts: { reads: ['Velocity'], writes: ['Position'] },
    fn: (p, v, dt) => { p.x += v.x * dt; p.y += v.y * dt; },
  },
  {
    name: 'syntax',
    components: [['S', { h: 'u32', n: 'i32', q: 'i32', x: 'f32', r: 'f32' }], ['V', { v: 'f64' }]],
    opts: { reads: [], writes: ['S', 'V'], params: { rounds: 6, skip: 2, gravity: 9.8 }, helpers: { lerp, mix } },
    fn: (S, V, dt, helpers) => {
      let h = S.h;
      let acc = 0;
      for (let i = 0; i < rounds; i++) {
        if (i === skip) continue;
        h = helpers.mix(h, i + 1) >>> 0;
        acc += rand(i) * 0.25;
      }
      S.h = h;
      S.n = (S.n << 1) ^ (h & 255);
      S.q = (S.n / 3) | 0;
      V.v = helpers.lerp(V.v, S.x, 0.5) + gravity * dt;
      S.r = rand(99);
    },
  },
  {
    name: 'unrestricted',
    components: [['P', { x: 'f32' }]],
    opts: { reads: [], writes: ['P'] },
    fn: (p) => { let i = 0; while (i < 3) { p.x += 1; i++; } },
  },
];
