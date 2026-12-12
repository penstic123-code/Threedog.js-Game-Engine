// 探针旋转采集（render/probeCapture.js captureRotation，gi-opening 设计 §8.7.7 第 1 条）的 Node 算术：旋转逐位确定、在 SO(3) 上均匀、相邻键不相关，
// 窄缝（tests/fixtures/slit.mjs）上 K 次旋转平均无偏、rms 按 1/√K 降。"投影忘乘 R"这里抓不到（投影是 TSL 节点），由 gi-room-check 的角落缝判据抓。
import { captureRotation, bandFactors } from '../../render/probeCapture.js';
import { slitArea, cubeTexels, captureSlit } from '../fixtures/slit.mjs';

// 金值：这几个键的旋转逐位固定（只用整数运算与 + − × ÷ √，Node、浏览器、native 宿主相同）；改了生成器，所有已烘的光都会换一串旋转，要有意识地改这里
const GOLD = [
  [[0, 0, 0, 0, 0, 0], [-0.16622795854971595, 0.3928954789014203, 0.9044343030067012, 0.6788611689228956, 0.7108325128848529, -0.18402350924391503, -0.7152033131390219, 0.5833954758863229, -0.3848817215591529]],
  [[1, -2, 3, 0, 0, 0], [-0.29008492922254603, 0.5789021279954989, -0.7620518749010685, -0.9569922320325697, -0.17886478651926052, 0.22841465796384425, -0.004074514360148218, 0.7955373745750118, 0.605890818536662]],
  [[-7, -1, -30, 1, 3, 0], [0.8507438036040504, -0.5238257300333602, -0.042913694601257935, -0.2758425243661088, -0.37550743486638005, -0.8848192290583449, 0.4473766672286849, 0.7645918982797871, -0.4639540351201461]],
  [[5, 5, 5, 0, 7, 1], [0.8171989085214278, -0.20247168771714275, 0.5396213112770463, -0.4091308881285388, 0.45566724679664095, 0.7905563082892464, -0.4059530271971624, -0.8668174985945662, 0.28953335531458024]],
];
const col = (m, j) => [m[j * 3], m[j * 3 + 1], m[j * 3 + 2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const apply = (m, v) => [0, 1, 2].map(r => m[r] * v[0] + m[r + 3] * v[1] + m[r + 6] * v[2]);

export const specs = [
  {
    name: 'probe-capture-rotation: golden bits (negative keys too), orthonormal with det +1, Haar mean near 0, neighbouring keys (cx, k) uncorrelated',
    notRealWebGPU: 'Node arithmetic on the rotation generator',
    url: '/tests/threads/',
    async run({ check }) {
      const bad = GOLD.filter(([key, want]) => captureRotation(...key).some((v, i) => v !== want[i]));
      check(`golden rotations match bit for bit (${GOLD.length} keys, two with negative coordinates)`, bad.length === 0, JSON.stringify(bad.map(([k]) => [k, captureRotation(...k)])));
      const N = 4096, mean = new Array(9).fill(0);
      let worstOrtho = 0, worstDet = 0;
      for (let i = 0; i < N; i++) {
        const m = captureRotation(i - 2048, (i * 7) % 13 - 6, i >> 6, i & 1, i % 8, 0);
        for (let q = 0; q < 9; q++) mean[q] += m[q] / N;
        for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) worstOrtho = Math.max(worstOrtho, Math.abs(dot(col(m, a), col(m, b)) - (a === b ? 1 : 0)));
        const [c0, c1, c2] = [col(m, 0), col(m, 1), col(m, 2)], det = dot(c0, [c1[1] * c2[2] - c1[2] * c2[1], c1[2] * c2[0] - c1[0] * c2[2], c1[0] * c2[1] - c1[1] * c2[0]]);
        worstDet = Math.max(worstDet, Math.abs(det - 1));
      }
      check(`orthonormal (worst ${worstOrtho.toExponential(1)}) and det +1 (worst ${worstDet.toExponential(1)}) over ${N} keys`, worstOrtho < 1e-12 && worstDet < 1e-12, '');
      // Haar: E[R] = 0，每个元素的标准差 1/√3，4 个标准误 = 4 / (√3 · 64) ≈ 0.036
      const far = Math.max(...mean.map(Math.abs));
      check(`mean rotation over ${N} keys is near 0 (largest element ${far.toFixed(4)} < 0.04)`, far < 0.04, JSON.stringify(mean.map(v => +v.toFixed(4))));
      // 相邻键：同一方向旋转后的点积，独立均匀时均值 0；"所有探针同一旋转"或"键没混进去"时接近 1。门槛 4/√4096（设计 §8.7.7）
      const v = [0.6, 0.48, 0.64];
      for (const [what, a, b] of [['(cx, cx + 1)', i => [i, 3, -5, 0, 0, 0], i => [i + 1, 3, -5, 0, 0, 0]], ['(k, k + 1)', i => [i % 64 - 32, i >> 6, 2, 0, 0, 0], i => [i % 64 - 32, i >> 6, 2, 0, 1, 0]]]) {
        let s = 0;
        for (let i = 0; i < N; i++) s += dot(apply(captureRotation(...a(i)), v), apply(captureRotation(...b(i)), v)) / N;
        check(`neighbouring keys ${what}: mean dot of the same direction rotated ${s.toFixed(4)} within 0 ± ${(4 / Math.sqrt(N)).toFixed(4)}`, Math.abs(s) < 4 / Math.sqrt(N), '');
      }
      // 降采样的带因子（probeCapture.js bandFactors）：64 -> 16 约 −0.1% / −0.25%，不降采样时正好是 1
      const [c1, c2] = bandFactors(64, 16), [u1, u2] = bandFactors(16, 16);
      check(`downsampling band factors 64 -> 16: l1 ${c1.toFixed(5)}, l2 ${c2.toFixed(5)} (just below 1); none at 16`, c1 < 1 && c1 > 0.998 && c2 < c1 && c2 > 0.995 && u1 === 1 && u2 === 1, '');
    },
  },
  {
    // 窄缝 1° 宽、28° 长（16 px 下约 0.18 x 5 纹素，§8.2 的误差模型），边与 +y 面的格平行：不转时整条漏掉。转了之后每次的期望是精确面积，K 次平均 rms 按 1/√K 降
    name: 'probe-capture-rotation: a slit narrower than a texel, missed whole when aligned, is unbiased under rotation and its rms falls as 1/sqrt(K); single rms at 64 px is of the order of 0.10',
    notRealWebGPU: 'Node arithmetic on a CPU model of the capture',
    url: '/tests/threads/',
    async run({ check }) {
      const a = Math.sin(0.5 * Math.PI / 180), c = Math.sin(14 * Math.PI / 180), A = slitArea(a, c), T16 = cubeTexels(16), T64 = cubeTexels(64);
      check(`aligned (no rotation) the slit is missed whole at 16 and 64 px`, captureSlit(T16, null, a, c) === 0 && captureSlit(T64, null, a, c) === 0, '');
      const trials = 2000, rms = {}, m = new Array(9);
      for (const K of [1, 4, 16]) {
        const e = [];
        for (let i = 0; i < trials; i++) {
          let s = 0;
          for (let k = 0; k < K; k++) s += captureSlit(T16, captureRotation(i, -i, 7, 0, k, 0, m), a, c);
          e.push(s / K / A - 1);
        }
        const mean = e.reduce((x, y) => x + y, 0) / trials, sd = Math.sqrt(e.reduce((x, y) => x + (y - mean) ** 2, 0) / (trials - 1));
        rms[K] = Math.sqrt(e.reduce((x, y) => x + y * y, 0) / trials);
        check(`16 px, K = ${K}: mean relative error ${mean.toFixed(4)} within 4 standard errors (${(4 * sd / Math.sqrt(trials)).toFixed(4)}) of 0`, Math.abs(mean) < 4 * sd / Math.sqrt(trials), '');
      }
      const slope = (Math.log(rms[16]) - Math.log(rms[1])) / Math.log(16);
      check(`rms 16 px over K = 1, 4, 16: ${[1, 4, 16].map(K => rms[K].toFixed(3)).join(' / ')}, log slope ${slope.toFixed(3)} in -0.5 ± 0.1`, Math.abs(slope + 0.5) <= 0.1, '');
      const e64 = [];
      for (let i = 0; i < 1000; i++) e64.push(captureSlit(T64, captureRotation(i, 1, -3, 0, 0, 0, m), a, c) / A - 1);
      const r64 = Math.sqrt(e64.reduce((x, y) => x + y * y, 0) / e64.length);
      // 这条替身缝（长度是猜的）在 1000 次下约 0.125，与 gi-room-check 角落缝判据用的 0.10 同一量级；判据的常数不随它放宽（设计 §8.7.7 第 2 条），只在这里看量级没错
      check(`64 px single capture rms ${r64.toFixed(3)} is of the order of the 0.10 the corner-slit gate assumes (0.07-0.14)`, r64 > 0.07 && r64 < 0.14, '');
    },
  },
];
