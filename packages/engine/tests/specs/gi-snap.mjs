// GI 贴面吸附（render/giSnap.js、probeGridRead.tsl.js 的 CPU 读者 readProbeCell / snappedAlpha，设计 §11.5 与 gi-opening 设计）的 Node 算术：
// 解析的盒子房与理想探针在 tests/fixtures/giRoomAnalytic.mjs（native 的 gi-room-check 第一跳表共用同一份），窗边读数在 gi-room-check 的 pt 像素夹具上平均。
import * as A from '../fixtures/giRoomAnalytic.mjs';

export const specs = [
  {
    name: 'gi snap: a probe moved into the room cannot be dragged through a second obstacle by a later neighbour',
    notRealWebGPU: 'Node arithmetic on two copies of a face probe',
    url: '/tests/threads/',
    async run({ check }) {
      const { makeSnapper } = await import('../../render/giSnap.js');
      const { FREE_N } = await import('../../render/giClassify.js');
      const { encodeW } = await import('../../render/giCover.js');
      const copy = (obstacle) => {
        const maps = { top: () => 3, bottom: () => -1 };
        const snap = makeSnapper({ origin: [0, 0, 0], s: 1, s0: 1, delta: 0.1, maxDist: 4, maps, n: 2 });
        const offsets = new Float32Array(8 * 4), free = new Float32Array(8 * FREE_N).fill(4);
        offsets[3] = encodeW({ inactive: true });
        free[2 * FREE_N + 6] = 0.5;   // +z neighbour sees the wall
        snap.round(offsets, free);
        if (obstacle) free[FREE_N + 4] = 0.6;   // only one brick has this +x neighbour
        snap.round(offsets, free);
        return offsets.slice(0, 3);
      };
      const a = copy(false), b = copy(true);
      check('both copies stay on the same wall', Math.abs(a[2] - 0.6) < 1e-6 && a.every((v, i) => v === b[i]), JSON.stringify([a, b]));
    },
  },
  {
    // 理想探针存 L2（gi-opening 设计 §8.4）：native 各档都只存三阶 SH，"理想"是同一种表示在无限采集精度下的值，L2 截断（背向窗的振铃、窄窗的展宽）不算进机制误差
    name: 'gi room analytic: the ideal probes hold the L2 projection of what they see through the window (the representation native stores), not the exact E',
    notRealWebGPU: 'Node arithmetic on analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const g = await A.bakeIdeal(1.5, { n: 6 }), away = [0, 0, 1], up = [0, 1, 0];
      // 屋中间格点上的探针 (0.75, 0.75, 2.25)：背向窗（+z）精确 E 是 0，L2 有振铃，理想读的是 L2
      const pr = g.probe([2, 1, 2]), l2 = A.shIrradiance(A.windowSH(pr.at), away), ex = A.firstHop(pr.at, away);
      check(`probe ${pr.at.map(v => v.toFixed(2)).join(', ')} facing away from the window: ideal E ${pr.E(away).toFixed(4)} = L2 ${l2.toFixed(4)} > 0, exact ${ex.toFixed(4)} = 0`,
        Math.abs(pr.E(away) - l2) < 1e-12 && l2 > 1e-3 && ex === 0, '');
      // L2 投影与闭式是同一份几何（windowView）：大窗正对着的方向，两者只差截断（几个百分点）
      const mid = [0, 1.5, 1.5], e1 = A.firstHop(mid, [0, 0, -1]), e2 = A.shIrradiance(A.windowSH(mid), [0, 0, -1]);
      check(`room middle facing the window: L2 ${e2.toFixed(4)} vs exact ${e1.toFixed(4)} within 5 %; corner probe (0.75, 0.15, 0.15) up: L2 ${(A.shIrradiance(A.windowSH([0.75, 0.15, 0.15]), up) / Math.PI).toFixed(4)} exact ${(A.firstHop([0.75, 0.15, 0.15], up) / Math.PI).toFixed(4)} (E/pi, reported)`,
        Math.abs(e2 / e1 - 1) < 0.05, '');
    },
  },
  {
    // 第一遍地平线以下的光（gi-opening 设计 §8.6.1）：覆盖盒外的地面没有 brick，读稳底 L0（反照率 x 天空），盒内的地面 brick 冷、是暗的，平面边以外是背景色。
    // 闭式（地面上的凸多边形逐份 Lambert）要和独立的蒙特卡罗（按 cos 抽方向、逐条判落点）在 4 个标准误内一致；L2 投影按同一份辐亮度，与闭式只差截断
    name: 'gi room analytic: below the horizon the first hop sees the ground outside the GI cover box at L0 (albedo x sky), dark inside it, background past the plane edge; closed form matches Monte Carlo',
    notRealWebGPU: 'Node arithmetic on analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const { groundMC } = await import('../fixtures/giRoomGroundMC.mjs');
      const cover = { min: [-3.5, -3.5, -3.5], max: [4.5, 4.5, 8.5] }, albedo = 0.5, g = { ground: A.roomGround({ albedo, cover }) };
      // 窗高以上朝窗的三点（§8.6.1 的样本）与侧墙上一点：看得见地平线以下，盒外地面占大头
      for (const [p, n] of [[[0.5, 1.5, 1.5], [0, 0, -1]], [[-1.5, 1.5, 2.5], [0, 0, -1]], [[-1.9, 1.5, 2.5], [0, 0, -1]], [[1.99, 1.2, 1], [-1, 0, 0]]]) {
        const mc = groundMC(p, n, { albedo, cover }), e = A.firstHop(p, n, g) / Math.PI, sky = A.firstHop(p, n) / Math.PI, l2 = A.shIrradiance(A.windowSH(p, g), n) / Math.PI;
        check(`(${p}) toward (${n}): E/pi closed ${e.toFixed(5)} vs Monte Carlo ${mc.E.toFixed(5)} +- ${mc.se.toFixed(5)} within 4 se (sky only ${sky.toFixed(5)}); L2 ${l2.toFixed(5)} within 5 %`,
          Math.abs(e - mc.E) <= 4 * mc.se && e > sky * 1.15 && Math.abs(l2 / e - 1) < 0.05, '');
      }
      // 地板上的点看不到地平线以下：地面口径不改它
      const fl = [1.2, 0, 0.5];
      check('a floor point sees no ground through the window: first hop with and without the ground model agree', A.firstHop(fl, [0, 1, 0], g) === A.firstHop(fl, [0, 1, 0]), '');
      // gi-room-check --shift-y 0.375：房间抬高，地面在房间坐标里低到 −0.475（roomGround 经 toRoom 换高度）。贴天花板朝窗的点往下看，落点随地面高度走
      const up = 0.375, gUp = { ground: A.roomGround({ albedo, cover, toRoom: v => [v[0], v[1] - up, v[2]] }) }, pu = [0.75, 2.351, 0.75], nu = [0, 0, -1];
      const mcUp = groundMC(pu, nu, { albedo, cover, gy: -0.1 - up }), eUp = A.firstHop(pu, nu, gUp) / Math.PI;
      check(`room raised ${up} m: ground at room y ${gUp.ground.y.toFixed(3)}; (${pu}) toward (${nu}) E/pi closed ${eUp.toFixed(5)} vs Monte Carlo ${mcUp.E.toFixed(5)} +- ${mcUp.se.toFixed(5)} within 4 se`,
        Math.abs(gUp.ground.y + 0.1 + up) < 1e-12 && Math.abs(eUp - mcUp.E) <= 4 * mcUp.se, '');
      // 窗洞四壁在覆盖盒外的部分同样读 L0（§8.7.10）：gi-room-check --shift-z 0.75 时盒从窗墙内面 z = 0 起，整条隧道在盒外；另一盒只盖住隧道的一部分（y ≤ 1.5、z ≥ −0.1），
      // 闭式要把面与盒的交减掉。贴窗墙的角落探针朝上看见的主要是亮的过梁底面和两侧
      for (const cv of [{ min: [-5.25, -5.25, 0], max: [6.75, 6.75, 6] }, { min: [-5.25, -5.25, -0.1], max: [6.75, 1.5, 6] }]) {
        const gw = { ground: A.roomGround({ albedo, cover: cv }) };
        for (const [p, n] of [[[0.75, 0.149, 0.149], [0, 1, 0]], [[1.851, 0.147, 0.145], [0, 1, 0]], [[0.5, 1.5, 1.5], [0, 0, -1]]]) {
          const mc = groundMC(p, n, { albedo, cover: cv }), e = A.firstHop(p, n, gw) / Math.PI, l2 = A.shIrradiance(A.windowSH(p, gw), n) / Math.PI;
          check(`cover from z ${cv.min[2]}, y up to ${cv.max[1]}: (${p}) toward (${n}) E/pi closed ${e.toFixed(5)} vs Monte Carlo ${mc.E.toFixed(5)} +- ${mc.se.toFixed(5)} within 4 se (tunnel walls ${mc.wall.toFixed(5)} > 0); L2 ${l2.toFixed(5)} within 10 %`,
            Math.abs(e - mc.E) <= 4 * mc.se && mc.wall > 0 && Math.abs(l2 / e - 1) < 0.1, '');
        }
      }
    },
  },
  {
    // 屋里的家具（gi-opening 设计 §8.6.1 的漏采样本）：从屋子深处贴地往窗看，桌面正好挡住窗的下半。家具挡住的方向看到家具表面，第一遍是暗的（0）。
    // 闭式用影子凸多边形的容斥（桌面与桌腿的影子相交），蒙特卡罗逐条射线判盒子，两者独立；桌子的数字同 gi-room-check 的场景（gi-room-check 运行时从自己的网格读）
    name: 'gi room analytic: furniture in the room blocks the window (the table hides its lower half from a floor probe deep in the room); closed form with shadow inclusion-exclusion matches Monte Carlo',
    notRealWebGPU: 'Node arithmetic on analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const { groundMC } = await import('../fixtures/giRoomGroundMC.mjs');
      const furniture = [[-0.6, 0.6, 0.7, 0.75, 2.6, 3.4], ...[[-0.55, 2.65], [0.55, 2.65], [-0.55, 3.35], [0.55, 3.35]].map(([x, z]) => [x - 0.03, x + 0.03, 0, 0.7, z - 0.03, z + 0.03])];
      const cover = { min: [-3.5, -3.5, -3.5], max: [4.5, 4.5, 8.5] }, albedo = 0.5, ground = A.roomGround({ albedo, cover }), room = { ground, furniture };
      // 贴地探针（brickCheck 那 6 个样本的位置）朝 −z，加一个桌下的点（桌面在头顶、桌腿在旁边）和一个窗高以上的点（看得见桌面以上，也看得见地平线以下）
      for (const [p, n] of [[[0.75, 0.149, 5.25], [0, 0, -1]], [[-0.75, 0.149, 5.85], [0, 0, -1]], [[0.3, 0.1, 3.0], [0, 0, -1]], [[0.2, 1.5, 4.5], [0, 0, -1]]]) {
        const mc = groundMC(p, n, { albedo, cover, furniture }), e = A.firstHop(p, n, room) / Math.PI, open = A.firstHop(p, n, { ground }) / Math.PI;
        const l2 = A.shIrradiance(A.windowSH(p, room), n) / Math.PI;
        // L2 只量 windowSH 的遮挡和闭式是同一份几何：从屋子深处看窗只占一小块立体角，L2 把窄瓣展宽，截断本身就有 5–6 %（不放桌子也一样），所以放到 10 %
        check(`(${p}) toward (${n}): E/pi with the table, closed ${e.toFixed(5)} vs Monte Carlo ${mc.E.toFixed(5)} +- ${mc.se.toFixed(5)} within 4 se (no table ${open.toFixed(5)}); L2 ${l2.toFixed(5)} within 10 %`,
          Math.abs(e - mc.E) <= 4 * mc.se && Math.abs(l2 / e - 1) < 0.1, '');
      }
      // 挡住的份额要真有分量（否则上面的一致什么也没证明）：深处贴地的点被桌面挡掉大头
      const deep = [0.75, 0.149, 5.25], blocked = 1 - A.firstHop(deep, [0, 0, -1], room) / A.firstHop(deep, [0, 0, -1], { ground });
      check(`the table hides ${(blocked * 100).toFixed(0)} % of the window from (${deep}) toward -z (> 30 %)`, blocked > 0.3, '');
    },
  },
  {
    name: 'gi snap window: on the pt pixels of the window regions, the snapped probes read at R (delta off the surface, the shader read point) match the gi-opening design table and stay in [0.8, 1.25]',
    notRealWebGPU: 'Node arithmetic on analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const px = A.loadPixels();
      // 读点 R（着色器的读法）/ 推开点 P 读的第一跳比值（gi-opening 设计 §1.3，firstHop 含 0.2 m 厚墙的窗洞隧道）。贴面的格里 R 与表面点读数相同
      // （吸附层与 R 都在离面 δ，alpha 夹到 0）。只判 R 那列，推开点那列只报
      const TABLE = { low: { R: 1.08, push: 2.12 }, high: { R: 1.08, push: 1.63 } };   // 理想探针存 L2（设计 §8.4；精确 E 时是 1.10 / 1.10）
      for (const [tier, s] of [['low', 1.5], ['high', 1]]) {
        const grid = await A.bakeIdeal(s, { n: 6 }), plain = await A.bakeIdeal(s, { n: 6, snap: false });
        for (const name of ['floor z0-1', 'side wall z0-2']) {
          const r = await A.pixelRatio(grid, px[name], { read: 'R' }), rb = await A.pixelRatio(grid, px[name], { read: 'push' }), r0 = await A.pixelRatio(plain, px[name], { read: 'R' });
          const t = name === 'floor z0-1' ? TABLE[tier] : null;
          const okT = !t || Math.abs(r - t.R) <= 0.03;
          check(`${tier} ${name} (${px[name].length} px): R read / true ${r.toFixed(3)} in [0.8, 1.25]; push-off read ${rb.toFixed(3)}; grid weights ${r0.toFixed(3)}${t ? `; design table ${t.R} (±0.03) / ${t.push} (reported)` : ''}`,
            r >= 0.8 && r <= 1.25 && r0 > r && okT, '');
        }
      }
    },
  },
  {
    name: 'gi snap: every snapped probe ends at least delta from the nearest solid and on the room side, edge and corner probes propagate, a thin wall ties toward -a, snapped probes keep the covered layer',
    notRealWebGPU: 'Node arithmetic on analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const h = await harness();
      const { RELOCATE_MIN_FRONTFACE: D } = h;
      for (const [tier, s] of [['low', 1.5], ['high', 1]]) {
        const grid = await h.bake(tier, s), delta = D * s;
        const bad = [];
        for (let p = 0; p < 125; p++) if (grid.snap.snapped[p] && !grid.touching[p]) {
          const c = grid.pos(p), d = h.nearestSolid(c);
          if (!(d >= delta - 1e-6)) bad.push([p, d]);
        }
        check(`${tier}: ${grid.snap.count} snapped probes, all >= delta (${delta.toFixed(3)} m) from every solid`, grid.snap.count > 10 && !bad.length, JSON.stringify(bad.slice(0, 3)));
        // 每个吸过的探针在房间里（内部盒子），且层是被遮
        const outside = [];
        for (let p = 0; p < 125; p++) if (grid.snap.snapped[p] && !grid.touching[p]) { const c = grid.pos(p); if (!h.inRoom(c) || grid.offsets[p * 4 + 3] !== -1) outside.push([p, ...c]); }
        check(`${tier}: snapped probes are inside the room and keep the covered layer`, !outside.length, JSON.stringify(outside.slice(0, 3)));
      }
      // 墙角：东墙 x = 2、后墙 z = 6、地面 y = 0 三面交角，一块以角为中心的 brick（低档），角外的探针经 2-3 轮吸进房间，到三面各 >= delta
      const corner = await h.bake('low', 1.5, { origin: [-0.75, -0.75, 3.75] }), delta = D * 1.5;
      const at = (ix, iy, iz) => corner.pos(ix + iz * 5 + iy * 25);
      const c0 = at(1, 0, 2);   // (2.25, -0.75, 6.75)：在东墙外、后墙外、地下
      check(`corner probe (outside three faces) ends inside the room >= delta from all three (${c0.map(v => v.toFixed(2))})`, c0[0] <= 2 - delta + 1e-6 && c0[1] >= delta - 1e-6 && c0[2] <= 6 - delta + 1e-6 && corner.snap.rounds >= 2, '');
      const edge = at(0, 0, 2);   // (0.75, -0.75, 6.75)：地下 + 后墙外（棱）
      check(`edge probe (under the floor and behind the back wall) ends inside the room (${edge.map(v => v.toFixed(2))})`, edge[1] >= delta - 1e-6 && edge[2] <= 6 - delta + 1e-6, '');
      // 薄墙：一堵 0.2 m 隔墙把一个没有窗的 6 m 房间分成两间（z = 3），墙里的探针两侧邻居都合格，固定吸向 -a（z 小的一间）
      const thin = await h.bake('low', 1.5, { origin: [-0.75, -0.75, 0], partition: 3 });
      check(`thin wall: ties counted (${thin.snap.ties}) and every tied probe went to the -z side`, thin.snap.ties > 0 && thin.tiedSides.every(z => z < 3), JSON.stringify(thin.tiedSides));
    },
  },
  {
    name: 'gi snap: a covered probe pressed on a face or within delta in front of it moves to delta on its own side; across a thin wall between two covered rooms it is not pulled into the other room and is not a tie',
    notRealWebGPU: 'Node arithmetic on analytic walls',
    url: '/tests/threads/',
    async run({ check }) {
      const { RELOCATE_MIN_FRONTFACE: D } = await import('../../render/probeVisibility.js');
      // 高档格原点 y = −0.5：y = 2.5 那排正压在天花板面上（被遮、有效），q（y = 1.5）朝上 t = 1.0 = Δ，吸到 2.5 − δ、层被遮。
      // 只数格点本来在屋里的（格 z > 0）：窗墙外吸进来的两个，下面的 q 是窗外的露天探针，不是候选
      const hi = await A.bakeIdeal(1, { origin: [-1.5, -0.5, -1.5] }), dh = D * 1;
      const row = [];
      for (let p = 0; p < 125; p++) { const c = hi.pos(p), gy = -0.5 + Math.floor(p / 25), gz = -1.5 + (Math.floor(p / 5) % 5); if (Math.abs(gy - 2.5) < 1e-9 && Math.abs(c[0]) < 2 && gz > 0 && gz < 6) row.push([c, hi.offsets[p * 4 + 3]]); }
      check(`pressed ceiling row (${row.length} probes) ends at y = 2.5 − delta (${row.map(r => r[0][1].toFixed(3)).join(' ')}) on the covered layer`,
        row.length >= 4 && row.every(([c, w]) => Math.abs(c[1] - (2.5 - dh)) < 1e-6 && w === -1), '');
      // 薄隔墙 z ∈ [2.9, 3.1] 把房间分成两间被遮的屋子；格原点 z = 0.15，z = 3.15 那排在 B 侧离墙 0.05（< δ = 0.15）。
      // 对 A 侧的 q（z = 1.65）t = 1.25 < Δ = 1.5，不是候选；对 B 侧的 q（z = 4.65）t = 1.55 ≥ Δ，被让到 3.1 + δ = 3.25，不计平局
      const thin = await A.bakeIdeal(1.5, { origin: [-0.75, -0.75, 0.15], partition: 3 }), dl = D * 1.5;
      const b = [];
      for (let p = 0; p < 125; p++) { const c = thin.pos(p), gz = 0.15 + (Math.floor(p / 5) % 5) * 1.5; if (Math.abs(gz - 3.15) < 1e-9 && A.inRoom(c)) b.push(c[2]); }
      check(`thin wall: B-side probes within delta (${b.length}) end at 3.1 + delta (${b.map(z => z.toFixed(3)).join(' ')}), none pulled to the A side, ties ${thin.snap.ties}`,
        b.length >= 2 && b.every(z => Math.abs(z - (3.1 + dl)) < 1e-6) && thin.snap.ties === 0, '');
    },
  },
  {
    name: 'gi read layers: the open share borrows the covered layer only where it cannot see open probes (a band inside a thin wall); the covered share borrows only eave probes (a wall under an eave), never open ones (a 1.2 m windowed corridor stays dark)',
    notRealWebGPU: 'Node arithmetic on a synthetic cell',
    url: '/tests/threads/',
    async run({ check }) {
      const { readProbeCell } = await import('../../render/probeGridRead.tsl.js');
      // 一格 1.5 m：probe(g) 给层与 E，cheb 给可见度（这里只要 0 / 1）
      const s = 1.5, cell = (layer, E, seen) => ({ origin: [0, 0, 0], s, n: 2,
        probe: g => ({ at: g.map(v => v * s), covered: layer(g), inactive: false, E: () => E(g) }),
        cheb: g => seen(g) ? 1 : 0 });
      const P = [0.75, 0.3, 0.75], N = [0, 1, 0];
      // 屋顶边的过渡带伸进薄墙里（f = 0.67）：x 高面那排是墙外的露天探针（被墙挡住），x 低面是屋里的被遮探针（E = 0.05）
      const band = cell(g => g[0] === 0, g => g[0] === 0 ? 0.05 : 5, g => g[0] === 0);
      const a = readProbeCell(band, P, P, P, N, N, { f: 0.67, sky: 0.02 });
      check(`band inside the wall: open share borrows the covered probes (irr ${a.irr.toFixed(4)} = E1 0.05, keep ${a.keep.toFixed(4)} = 0; the old rule gave keep 0.33 of the roofless sky)`,
        Math.abs(a.irr - 0.05) < 1e-6 && a.keep < 1e-6 && a.c0 < 1e-6 && a.c1 === 1, '');
      // f = 0 但格里有看得见的被遮探针（建筑外贴墙）：露天探针看得见时照旧读 E0，不借
      const out = readProbeCell(cell(g => g[0] === 0, g => g[0] === 0 ? 0.05 : 5, () => true), P, P, P, N, N, { f: 0, sky: 1 });
      check(`outside a wall with visible open probes: reads E0 only (irr ${out.irr.toFixed(4)}, keep ${out.keep.toFixed(4)})`, Math.abs(out.irr - 5) < 1e-6 && out.keep < 1e-6, '');
      // 1.2 m 带窗走廊（比低档间距窄）：一格 8 个探针全是露天的、隔窗看得见屋里的地板（f = 1）。被遮份额不借露天层：irr = 0，退到 L0 x 遮天比例
      const corr = readProbeCell(cell(() => false, () => 5, () => true), P, P, P, N, N, { f: 1, sky: 0.02 });
      check(`corridor narrower than s: roofed floor does not read the outdoor probes (irr ${corr.irr}, keep ${corr.keep} = sky ratio 0.02)`, corr.irr === 0 && Math.abs(corr.keep - 0.02) < 1e-9, '');
      // 屋檐下的外墙面（f = 1）：同层的被遮探针在墙里看不见（x 低面），看得见的 x 高面是屋檐探针（COVER.eave，E = 0.4）：被遮份额借它，不退到 L0 x 遮天比例
      const eaveCell = { ...cell(g => g[0] === 0, g => g[0] === 0 ? 0.05 : 0.4, g => g[0] === 1) };
      const probeOf = eaveCell.probe; eaveCell.probe = g => ({ ...probeOf(g), eave: g[0] === 1 });
      const eave = readProbeCell(eaveCell, P, P, P, N, N, { f: 1, sky: 0.02 });
      check(`wall under an eave: the covered share borrows the visible eave probes (irr ${eave.irr.toFixed(4)} = Ee 0.4, keep ${eave.keep.toFixed(4)} = 0, ce ${eave.ce})`,
        Math.abs(eave.irr - 0.4) < 1e-6 && eave.keep < 1e-6 && eave.c1 < 1e-6 && eave.ce === 1, '');
      // 屋里的点看得见自己的被遮探针：不借屋檐探针（隔墙的那排即使 Chebyshev 漏一点也不进来）
      const room = { ...cell(g => g[0] === 0, g => g[0] === 0 ? 0.05 : 0.4, () => true) }; room.probe = g => ({ ...probeOf(g), eave: g[0] === 1 });
      const inside = readProbeCell(room, P, P, P, N, N, { f: 1, sky: 0.02 });
      check(`room point seeing its covered probes: reads E1 only (irr ${inside.irr.toFixed(4)} = 0.05)`, Math.abs(inside.irr - 0.05) < 1e-6 && inside.keep < 1e-6, '');
      // 自动铺 brick 里的屋檐探针（lent）只借给被遮份额：滴水线外的露天点（f = 0）格里没有露天探针，c₀ = 0 退回 L0，不读檐下的暗光；同一格的被遮点照旧借它
      const lentCell = { ...cell(() => false, () => 0.4, () => true) }; lentCell.probe = g => ({ ...probeOf(g), eave: g[0] === 1, lent: g[0] === 1, inactive: g[0] === 0 });
      const past = readProbeCell(lentCell, P, P, P, N, N, { f: 0, sky: 1 }), under = readProbeCell(lentCell, P, P, P, N, N, { f: 1, sky: 0.02 });
      check(`auto brick: past the drip line the lent eave probes stay out of the open layer (c0 ${past.c0}, irr ${past.irr}, keep ${past.keep} = L0); under the eave they are lent (irr ${under.irr.toFixed(4)} = 0.4)`,
        past.c0 === 0 && past.irr === 0 && Math.abs(past.keep - 1) < 1e-9 && Math.abs(under.irr - 0.4) < 1e-6 && under.keep < 1e-6, '');
      // 两层都看不见：露天份额走 L0，被遮份额走 L0 x 遮天比例
      const none = readProbeCell(cell(g => g[0] === 0, () => 1, () => false), P, P, P, N, N, { f: 0.5, sky: 0.2 });
      check(`nothing visible: keep = f·sky + (1−f) (${none.keep.toFixed(4)} = 0.6), irr 0`, Math.abs(none.keep - 0.6) < 1e-6 && Math.abs(none.irr) < 1e-6, '');
    },
  },
  {
    name: 'gi snap: snappedAlpha equals the grid weights on an unsnapped cell and is continuous across a cell face on a 22.5 degree wall',
    notRealWebGPU: 'Node arithmetic',
    url: '/tests/threads/',
    async run({ check }) {
      const { snappedAlpha } = await import('../../render/probeGridRead.tsl.js');
      const s = 1.5, grid = [...Array(8)].map((_, i) => [(i & 1) * s, ((i >> 1) & 1) * s, ((i >> 2) & 1) * s]);
      const a = snappedAlpha([0.4, 0.9, 0.3], [0.4 / s, 0.9 / s, 0.3 / s], grid, s, [0, 0, 0]);
      check(`unsnapped: alpha = grid weights (${a.map(v => v.toFixed(3))})`, Math.abs(a[0] - 0.4 / s) < 1e-9 && Math.abs(a[1] - 0.9 / s) < 1e-9 && Math.abs(a[2] - 0.3 / s) < 1e-9, '');
      // 斜墙：低面（y 轴下面）4 个探针的 y 随 x 变（墙斜 22.5 度：每格 y 差 s·tan22.5），沿 x 走过两个格的共用面，alpha_y 不跳
      const k = Math.tan(Math.PI / 8), cornersOf = x0 => [...Array(8)].map((_, i) => { const x = x0 + (i & 1) * s; return [x, (i >> 1 & 1) ? s + 0.3 : x * k, ((i >> 2) & 1) * s]; });
      const e = 1e-6, P = x => [x, 0.9, 0.7];
      const left = snappedAlpha(P(s - e), [(s - e) / s, 0.6, 0.7 / s], cornersOf(0), s, [0, 0, 0]), right = snappedAlpha(P(s + e), [e / s, 0.6, 0.7 / s], cornersOf(s), s, [s, 0, 0]);
      check(`across the shared face the y alpha is continuous (${left[1].toFixed(5)} vs ${right[1].toFixed(5)})`, Math.abs(left[1] - right[1]) < 1e-3, '');
    },
  },
  {
    // 普通挪探针也会让共用层偏离格面：三层探针（x = 0、s、2s，E = 1 / 2 / 3），中间层沿 x 偏 Δ，读点在 x = s 的格面两侧各 1e-6。
    // 面坐标不夹进本格时往格外偏的一侧到格面 alpha 不到 1（Δ = +0.2 s 左侧 1.852 对右侧 2.000），夹了两侧都是 2
    name: 'gi snap: a cell-face read is continuous when the shared probe layer is offset along the axis (moved probes, not only snapped ones)',
    notRealWebGPU: 'Node arithmetic on a synthetic brick',
    url: '/tests/threads/',
    async run({ check }) {
      const { readProbeCell } = await import('../../render/probeGridRead.tsl.js');
      const s = 1, N = [0, 1, 0], share = { f: 1, sky: 0 };
      const rows = [0, 0.2, -0.2, 0.45, -0.45].map(d => {
        const g = { origin: [0, 0, 0], s, n: 3, probe: q => ({ at: [q[0] * s + (q[0] === 1 ? d * s : 0), q[1] * s, q[2] * s], covered: true, inactive: false, E: () => 1 + q[0] }) };
        const read = x => readProbeCell(g, [x, 0.5, 0.5], [x, 0.5, 0.5], [x, 0.5, 0.5], N, N, share).irr;
        return { d, left: read(s - 1e-6), right: read(s + 1e-6) };
      });
      check(`both sides of the face read the shared layer (E = 2) for every offset: ${rows.map(r => `${r.d} s ${r.left.toFixed(4)} | ${r.right.toFixed(4)}`).join(', ')}`,
        rows.every(r => Math.abs(r.left - r.right) < 1e-4 && Math.abs(r.left - 2) < 1e-4), JSON.stringify(rows));
    },
  },
  {
    name: 'gi snap: syncFaces does not copy a shared-face probe that either copy snapped or whose final offsets differ (a wall on the brick face: the two sides stay apart)',
    notRealWebGPU: 'Node arithmetic on synthetic bricks',
    url: '/tests/threads/',
    async run({ check }) {
      const { syncFaces } = await import('../../render/giPool.js');
      const N = 5, SH = 27, cpu = (ix, iy, iz) => ix + iz * N + iy * N * N, sh = (ix, iy, iz) => ((iz * N + iy) * N + ix) * SH;
      const brick = (x0) => ({ origin: [x0, 0.5, 0.5], s: 1, offsets: new Float32Array(N * N * N * 4), snapped: new Uint8Array(N * N * N) });
      const src = brick(0.5), east = brick(4.5), srcSh = new Float32Array(N * N * N * SH).fill(7);
      east.snapped[cpu(0, 2, 2)] = 1;   // 东边这一份吸过
      src.snapped[cpu(4, 1, 1)] = 1;    // 西边的那个探针吸过
      src.offsets[cpu(4, 3, 3) * 4] = 0.4; // 同一物理点两份的最终偏移不相等
      const dst = new Float32Array(N * N * N * SH), shown = new Float32Array(N * N * N * SH);
      const n = syncFaces(src, srcSh, east, [dst, shown]);
      const wrote = (ix, iy, iz) => dst[sh(ix, iy, iz)] === 7;
      check(`22 of 25 face probes written (${n}); the dst-snapped, src-snapped and offset-differing ones keep their own light`,
        n === 22 && !wrote(0, 2, 2) && !wrote(0, 1, 1) && !wrote(0, 3, 3) && wrote(0, 0, 0) && wrote(0, 4, 4), '');
    },
  },
];

// ---- 旧测试的入口：每档的默认 brick 原点沿用（高档 y 偏开 0.05 m，不压在屋顶面上）
async function harness() {
  const { RELOCATE_MIN_FRONTFACE } = await import('../../render/probeVisibility.js');
  const ORIGIN = { low: [-2.25, -0.75, -2.25], high: [-1.5, -0.55, -1.5] };
  const bake = (tier, s, o = {}) => A.bakeIdeal(s, { origin: ORIGIN[tier], ...o });
  return { bake, RELOCATE_MIN_FRONTFACE, inRoom: A.inRoom, nearestSolid: A.nearestSolid };
}
