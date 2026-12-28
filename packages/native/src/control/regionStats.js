// Noise-tolerant region statistics and complementary localized-defect detectors (M6-2, closing F-056).
// Combines robust ROI metrics (meanLuma, medianRgb, contrast, visibleRatio) with noise-gated pixel checks
// so low-level stochastic AO jitter produces 0 false positives while vanished objects, 1-frame flicker,
// and clipped text strokes produce 0 false negatives.

function checkThresholds(...limits) {
  if (limits.some(v => !Number.isFinite(v) || v < 0)) throw new RangeError('Region thresholds must be finite and non-negative');
}

function requireFrame(rgba, width, height) {
  const bytes = width * height * 4;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      !Number.isSafeInteger(bytes) || !(rgba?.length >= bytes))
    throw new RangeError('Expected a complete RGBA frame with positive integer dimensions');
}

function clampRect(width, height, rect) {
  if (!rect) return { x: 0, y: 0, width, height };
  const x = Math.max(0, Math.min(width - 1, Math.floor(rect.x ?? 0)));
  const y = Math.max(0, Math.min(height - 1, Math.floor(rect.y ?? 0)));
  const w = Math.max(1, Math.min(width - x, Math.floor(rect.width ?? (width - x))));
  const h = Math.max(1, Math.min(height - y, Math.floor(rect.height ?? (height - y))));
  return { x, y, width: w, height: h };
}

function histPercentile(hist, total, p) {
  const target = Math.max(1, Math.ceil(total * p));
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return 255;
}

function forEachPixelInRect(width, height, rect, fn) {
  const r = clampRect(width, height, rect);
  for (let py = r.y; py < r.y + r.height; py++) {
    for (let px = r.x; px < r.x + r.width; px++) {
      fn((py * width + px) * 4);
    }
  }
  return r;
}

/**
 * Compute noise-tolerant statistics over a rectangular ROI in an RGBA8 buffer.
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {{ x?: number, y?: number, width?: number, height?: number } | null} [rect]
 * @param {{ bgRgb?: [number, number, number] | null, bgTol?: number, lumaThreshold?: number }} [opts]
 */
export function computeRegionStats(rgba, width, height, rect = null, opts = {}) {
  requireFrame(rgba, width, height);
  const { bgRgb = null, bgTol = 12, lumaThreshold = 0.05 } = opts;
  checkThresholds(bgTol, lumaThreshold);
  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);
  const histL = new Uint32Array(256);

  let sumL = 0;
  let sumL2 = 0;
  let visible = 0;

  const r = forEachPixelInRect(width, height, rect, i => {
    const cr = rgba[i];
    const cg = rgba[i + 1];
    const cb = rgba[i + 2];
    histR[cr]++;
    histG[cg]++;
    histB[cb]++;
    const luma = (0.2126 * cr + 0.7152 * cg + 0.0722 * cb) / 255;
    histL[Math.min(255, Math.max(0, Math.round(luma * 255)))]++;
    sumL += luma;
    sumL2 += luma * luma;
    if (bgRgb) {
      if (Math.max(Math.abs(cr - bgRgb[0]), Math.abs(cg - bgRgb[1]), Math.abs(cb - bgRgb[2])) > bgTol) visible++;
    } else if (luma > lumaThreshold) {
      visible++;
    }
  });
  const n = r.width * r.height;

  const meanLuma = sumL / n;
  const stdLuma = Math.sqrt(Math.max(0, sumL2 / n - meanLuma * meanLuma));
  const p05 = histPercentile(histL, n, 0.05) / 255;
  const p95 = histPercentile(histL, n, 0.95) / 255;
  const medianRgb = [
    histPercentile(histR, n, 0.5),
    histPercentile(histG, n, 0.5),
    histPercentile(histB, n, 0.5),
  ];

  return {
    rect: r,
    pixelCount: n,
    meanLuma: +meanLuma.toFixed(5),
    stdLuma: +stdLuma.toFixed(5),
    medianRgb,
    contrast: +(p95 - p05).toFixed(5),
    visibleRatio: +(visible / n).toFixed(5),
  };
}

/**
 * Compare two ROI stat snapshots with noise-tolerant bounds (for stochastic AO / cross-process replay).
 */
export function compareRegionStats(baseline, current, opts = {}) {
  const { lumaTol = 0.025, medianTol = 6, contrastTol = 0.035, visibleRatioTol = 0.015 } = opts;
  checkThresholds(lumaTol, medianTol, contrastTol, visibleRatioTol);
  const diffs = [];
  const dLuma = Math.abs(current.meanLuma - baseline.meanLuma);
  if (dLuma > lumaTol) diffs.push({ metric: 'meanLuma', baseline: baseline.meanLuma, current: current.meanLuma, delta: +dLuma.toFixed(5) });
  const dMed = Math.max(
    Math.abs(current.medianRgb[0] - baseline.medianRgb[0]),
    Math.abs(current.medianRgb[1] - baseline.medianRgb[1]),
    Math.abs(current.medianRgb[2] - baseline.medianRgb[2]),
  );
  if (dMed > medianTol) diffs.push({ metric: 'medianRgb', baseline: baseline.medianRgb, current: current.medianRgb, delta: dMed });
  const dContrast = Math.abs(current.contrast - baseline.contrast);
  if (dContrast > contrastTol) diffs.push({ metric: 'contrast', baseline: baseline.contrast, current: current.contrast, delta: +dContrast.toFixed(5) });
  const dVis = Math.abs(current.visibleRatio - baseline.visibleRatio);
  if (dVis > visibleRatioTol) diffs.push({ metric: 'visibleRatio', baseline: baseline.visibleRatio, current: current.visibleRatio, delta: +dVis.toFixed(5) });
  return { ok: diffs.length === 0, diffs };
}

/**
 * Noise-gated pixel-level ROI comparison: ignores per-pixel jitter <= channelTol (e.g. AO dithering),
 * while catching small vanished objects, clipped text strokes, and localized defects.
 */
export function compareRegionPixels(rgbaA, rgbaB, width, height, rect = null, opts = {}) {
  requireFrame(rgbaA, width, height);
  requireFrame(rgbaB, width, height);
  const { channelTol = 6, maxChangedRatio = 0.002, maxPeakDelta = 32 } = opts;
  checkThresholds(channelTol, maxChangedRatio, maxPeakDelta);
  let changed = 0;
  let peakDelta = 0;
  const r = forEachPixelInRect(width, height, rect, i => {
    const d = Math.max(
      Math.abs(rgbaA[i] - rgbaB[i]),
      Math.abs(rgbaA[i + 1] - rgbaB[i + 1]),
      Math.abs(rgbaA[i + 2] - rgbaB[i + 2]),
    );
    if (d > peakDelta) peakDelta = d;
    if (d > channelTol) changed++;
  });
  const n = r.width * r.height;
  const changedRatio = changed / n;
  const ok = changedRatio <= maxChangedRatio && peakDelta <= maxPeakDelta;
  return {
    ok,
    changedPixels: changed,
    totalPixels: n,
    changedRatio: +changedRatio.toFixed(6),
    peakDelta,
  };
}

/**
 * Combined noise-tolerant + localized-defect sequence detector.
 * Returns the exact first anomalous frame index (0-based) or -1 if every frame matches baseline.
 */
export function detectSequenceAnomaly(frames, width, height, rect = null, opts = {}) {
  if (!frames.length) throw new RangeError('Expected at least one RGBA frame');
  const baseRgba = opts.baseline ?? frames[0];
  const baseStats = computeRegionStats(baseRgba, width, height, rect, opts);
  const perFrame = [];
  let firstAnomalousFrame = -1;
  for (let idx = 0; idx < frames.length; idx++) {
    const curStats = computeRegionStats(frames[idx], width, height, rect, opts);
    const statCmp = compareRegionStats(baseStats, curStats, opts);
    const pixCmp = compareRegionPixels(baseRgba, frames[idx], width, height, rect, opts);
    const ok = statCmp.ok && pixCmp.ok;
    if (!ok && firstAnomalousFrame < 0) firstAnomalousFrame = idx;
    perFrame.push({ frame: idx, ok, stats: curStats, statDiffs: statCmp.diffs, pixelDiff: pixCmp });
  }
  return { ok: firstAnomalousFrame < 0, firstAnomalousFrame, baselineStats: baseStats, perFrame };
}
