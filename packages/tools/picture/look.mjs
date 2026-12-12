// 画面量化检查（look check）：一张显示用的 8 位 sRGB 图 -> 几个可比的数，越界的给 warning（不是失败）。
// 3.x 的 `threedog shot`（经 numbers.mjs 的 pictureNumbers）和 native 的 `bin/lookcheck.mjs` 都调这一份，所以没有 import：
// native 用自己那份 three / node_modules，这里只做纯数组运算。
// 每个阈值旁写出处：摄影惯例（区域曝光法 Zone System、相机的高光警告）或实测参考场景（native 路径追踪参考图，见 docs/plans/native/history.md 的 look-audit A 行）。
// 阈值只决定"值不值得说一句"，不是目标：夜景就该暗、雾天就该平，游戏想要就留着。只有空白画面（单色平面）不是警告而是错误：见 assertNotBlank。

/** sRGB 编码值 (0..1) -> 线性 */
const decode = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const LIN = Float32Array.from({ length: 256 }, (_, i) => decode(i / 255));

/** 中灰：18% 反射率（摄影测光表与区域曝光法 Zone V 的定义），自动曝光把画面对数平均亮度拉到这里 */
export const MIDDLE_GREY = 0.18;

/**
 * 警告阈值，每条带出处。改数先改出处。
 * black / white：纯黑（三通道都 <= 1/255）、纯白（三通道都 >= 254/255）像素占比。相机的高光/暗部警告（"斑马纹"）把少量镜面高光视为正常；
 *   超过画面 1% 就是成片丢细节。实测：native 卧室和 materials-rt 的 1024spp 参考在两种曲线下都 < 0.1%。
 * p50Stops：画面亮度中位数离中灰几档（log2）。区域曝光法里 Zone III–VII（中灰上下各 2 档）是有质感的范围，中位数跑出去就是整体过暗或过亮。
 * spreadStops：亮度 p1 到 p99 跨几档。一张满调子的照片跨 Zone I–IX 约 8 档；不到 3 档等于大半调子没用上，读起来发灰发平。
 *   实测（Neutral 曲线、自动曝光）：卧室参考 6.5 档，几乎只有天空和镜面地板的 materials-rt 参考 3.9 档。
 * saturated：高饱和像素占比（HSV 饱和度 >= 0.95 且明度 >= 0.2）。饱和度 0.95 意味着至少一个通道 <= 最大通道的 5%，颜色贴在 sRGB 色域边上；
 *   逐通道裁切的色调曲线会把亮色推到这里（色相偏）。实测参考：卧室 1.7%、materials-rt 0.7%（Neutral），取 5% 留出有意的鲜艳色块。
 * colors：有效颜色数 = 每通道 5 位量化后、占画面至少 0.1% 的颜色格数（看得见的一块颜色才算，噪点不算）。
 *   实测参考：卧室 178、materials-rt 21（天空 + 镜面地板 + 一排球，故意很简的测试场景）；低于 8 说明只剩几块平涂色或严重色带。
 * farContrast：最远 1/4 像素与最近 1/4 像素的亮度对比（标准差/均值）之比。空气透视（Koschmieder：对比度随距离按 e^(-βd) 衰减）
 *   让远处一定比近处平；比值 > 1 说明远处反而更硬，没有大气深度。没有深度就跳过。
 */
export const LOOK_LIMITS = {
  black: 0.01, white: 0.01, p50Stops: 2, spreadStops: 3, saturated: 0.05, colors: 8, farContrast: 1,
};

/**
 * 空白画面：显示亮度的标准差（0..1，sRGB 编码值上的 Rec.709 亮度）低于它就是一个单色平面（纯黑、纯色、没画出来的帧）。
 * 取 0.005 = 不到 1.3/255：真实场景哪怕只有天空和地板，标准差也在 0.05 以上；底噪和量化抖动不会到 0.005。
 */
export const BLANK_STD = 0.005;

/**
 * 量化检查。
 * @param {Uint8Array | Uint8ClampedArray | Buffer} px 8 位 sRGB 像素，行优先
 * @param {{ channels?: 3 | 4, depth?: Float32Array | null }} [o] channels：每像素字节数（RGBA 4，RGB 3）；depth：每像素视距（越大越远，背景用 Infinity），没有就不算远处对比
 * @returns {{ blank: boolean, black: number, white: number, lum: { p1: number, p50: number, p99: number }, p50Stops: number, spreadStops: number, saturated: number, colors: number,
 *   farContrast: number | null, warnings: string[] }} lum 是显示亮度（线性，0..1）；warnings 每条一句，写测得值和阈值出处的短名
 */
export function lookNumbers(px, { channels = 4, depth = null } = {}) {
  const n = Math.floor(px.length / channels);
  const Y = new Float32Array(n), hist = new Uint32Array(32768);
  let black = 0, white = 0, satHigh = 0, ySum = 0, ySq = 0;
  for (let i = 0, k = 0; k < n; i += channels, k++) {
    const r = px[i], g = px[i + 1], b = px[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx <= 1) black++;
    if (mn >= 254) white++;
    if (mx >= 51 && (mx - mn) / mx >= 0.95) satHigh++;   // 51 = 明度 0.2：更暗的像素饱和度只是噪声
    Y[k] = 0.2126 * LIN[r] + 0.7152 * LIN[g] + 0.0722 * LIN[b];   // Rec.709 / sRGB 亮度权重
    const yc = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; ySum += yc; ySq += yc * yc;
    hist[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)]++;
  }
  if (!n) return { blank: false, black: 0, white: 0, lum: { p1: 0, p50: 0, p99: 0 }, p50Stops: 0, spreadStops: 0, saturated: 0, colors: 0, farContrast: null, warnings: [] };
  const s = Y.slice().sort(), p = q => s[Math.min(n - 1, Math.floor(q * n))];
  const floor = LIN[1];   // 8 位能表示的最暗非零亮度：p1 为 0 时跨度按它算，不出无穷
  const lum = { p1: p(0.01), p50: p(0.5), p99: p(0.99) };
  let colors = 0; const patch = Math.max(1, n * 0.001); for (const c of hist) if (c >= patch) colors++;
  const yMean = ySum / n;
  const out = {
    blank: Math.sqrt(Math.max(0, ySq / n - yMean * yMean)) < BLANK_STD,
    black: black / n, white: white / n, lum,
    p50Stops: Math.log2(Math.max(lum.p50, floor) / MIDDLE_GREY),
    spreadStops: Math.log2(Math.max(lum.p99, floor) / Math.max(lum.p1, floor)),
    saturated: satHigh / n, colors,
    farContrast: depth ? farContrast(Y, depth) : null,
  };
  const L = LOOK_LIMITS, pc = x => `${(x * 100).toFixed(1)}%`, w = [];
  if (out.black > L.black) w.push(`pure black ${pc(out.black)} > ${pc(L.black)} (crushed shadows; highlight/shadow-alert convention)`);
  if (out.white > L.white) w.push(`pure white ${pc(out.white)} > ${pc(L.white)} (blown highlights; highlight-alert convention)`);
  if (Math.abs(out.p50Stops) > L.p50Stops) w.push(`median ${out.p50Stops.toFixed(1)} stops from middle grey, beyond ±${L.p50Stops} (Zone III-VII)`);
  if (out.spreadStops < L.spreadStops) w.push(`tonal spread p1-p99 ${out.spreadStops.toFixed(1)} stops < ${L.spreadStops} (flat; a full print spans ~8)`);
  if (out.saturated > L.saturated) w.push(`gamut-edge saturation ${pc(out.saturated)} > ${pc(L.saturated)} (per-channel clipping pushes bright colors there)`);
  if (out.colors < L.colors) w.push(`effective colors ${out.colors} < ${L.colors} (flat fills or banding; a sparse reference scene has 21)`);
  if (out.farContrast != null && out.farContrast > L.farContrast) w.push(`far/near contrast ${out.farContrast.toFixed(2)} > ${L.farContrast} (no aerial perspective)`);
  return { ...round(out), warnings: w };
}

/**
 * 空白画面就抛错（code `picture-blank`），不只是警告：一张纯黑/纯色的图什么也没说明，却会被当成"画面检查过了"。
 * 故意画纯色帧（淡入淡出、纯色背景测试）的调用方传 allowBlank: true（命令行 --allow-blank）。
 * @param {{ blank: boolean }} look lookNumbers 的结果 @param {string} label 哪张图（文件名或来源），写进错误信息
 * @param {{ allowBlank?: boolean }} [o]
 */
export function assertNotBlank(look, label, { allowBlank = false } = {}) {
  if (!look.blank || allowBlank) return;
  throw Object.assign(new Error(`picture-blank: ${label} is one flat colour (luminance std < ${BLANK_STD}); the frame was not drawn or the camera sees nothing. Pass allowBlank / --allow-blank when a plain frame is intended`), { code: 'picture-blank' });
}

/** 最远 1/4 与最近 1/4 有限深度像素的对比度（std/mean）之比；有限像素太少时 null */
function farContrast(Y, depth) {
  const idx = [];
  for (let i = 0; i < Y.length; i++) if (Number.isFinite(depth[i])) idx.push(i);
  if (idx.length < 64) return null;
  idx.sort((a, b) => depth[a] - depth[b]);
  const q = Math.floor(idx.length / 4), c = part => {
    let m = 0; for (const i of part) m += Y[i]; m /= part.length;
    let v = 0; for (const i of part) v += (Y[i] - m) ** 2;
    return m > 0 ? Math.sqrt(v / part.length) / m : 0;
  };
  const near = c(idx.slice(0, q)), far = c(idx.slice(-q));
  return near > 0 ? far / near : null;
}

function round(o) {
  const r = x => (typeof x === 'number' ? +x.toFixed(4) : x);
  return { ...o, black: r(o.black), white: r(o.white), lum: { p1: r(o.lum.p1), p50: r(o.lum.p50), p99: r(o.lum.p99) },
    p50Stops: +o.p50Stops.toFixed(2), spreadStops: +o.spreadStops.toFixed(2), saturated: r(o.saturated), farContrast: o.farContrast == null ? null : +o.farContrast.toFixed(3) };
}

/** 一行打印：数，末尾是警告条数和第一条（全部在 --json 的 picture.numbers.look.warnings） */
export function formatLook(l) {
  const pc = x => `${(x * 100).toFixed(1)}%`;
  return `Look: black ${pc(l.black)} · white ${pc(l.white)} · luminance p1/p50/p99 ${l.lum.p1}/${l.lum.p50}/${l.lum.p99} (median ${l.p50Stops >= 0 ? '+' : ''}${l.p50Stops} stops from grey, spread ${l.spreadStops} stops)`
    + ` · gamut-edge saturation ${pc(l.saturated)} · effective colors ${l.colors} · far contrast ${l.farContrast ?? 'skipped (no depth)'}`
    + (l.warnings.length ? ` · ${l.warnings.length} warning(s): ${l.warnings[0]}` : '');
}
