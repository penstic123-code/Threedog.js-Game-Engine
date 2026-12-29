// capture.* control methods: screenshots (with/without UI, crop, resize), diagnostics, diff, sequences, debug views.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import sharp from 'sharp';
import { native } from '../addon.js';
import { requireUiCapture } from '../ui.js';
import { pngFromPixels } from '../../../tools/lib/pngBuild.mjs';
import { RpcError, requireScreen } from './index.js';

import { pixel, attachment, decoder, sceneChannels, sceneReadAccess, measureExposure } from './pixel.js';

const DEBUG_CHANNELS = [
  'final', 'color_no_ui', ...sceneChannels, 'object_id', 'material_id', 'shadow',
  'direct_lighting', 'indirect_lighting', 'reflection', 'overdraw', 'lod',
];

/** Read raw RGBA8 framebuffer pixels from NativeRenderer (with or without WebView2 UI). */
export function readRawPixels(engine, withUI = true) {
  const meta = requireScreen(engine);
  const { color, width, height } = engine.renderer.backend._frame;
  if (withUI) requireUiCapture();
  return { rgba: native.readTexture(color, width, height, { compositeUI: withUI }), width, height, meta };
}

/** Encode RGBA8 to PNG, optionally cropping and/or resizing via sharp. */
export async function encodePng(rgba, width, height, { region = null, outWidth = null } = {}) {
  const needsSharp = !!region || (outWidth && outWidth < width);
  if (!needsSharp) return { png: pngFromPixels(width, height, rgba), width, height };
  let img = sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), { raw: { width, height, channels: 4 } });
  let w = width, h = height;
  if (region) {
    const left = Math.max(0, Math.min(width - 1, Math.round(region.x)));
    const top = Math.max(0, Math.min(height - 1, Math.round(region.y)));
    w = Math.max(1, Math.min(width - left, Math.round(region.width)));
    h = Math.max(1, Math.min(height - top, Math.round(region.height)));
    img = img.extract({ left, top, width: w, height: h });
  }
  if (outWidth && outWidth < w) {
    h = Math.max(1, Math.round(h * outWidth / w));
    w = outWidth;
    img = img.resize(w, h, { kernel: 'lanczos3' });
  }
  const png = await img.png().toBuffer();
  return { png, width: w, height: h };
}

/** Analyze RGBA8 frame into errors (definite bugs), warnings (suspects), and grid luma. */
export function diagnosePixels(rgba, width, height, { grid = 4, prevGrid = null } = {}) {
  const n = width * height;
  if (n === 0) return { ok: false, errors: [{ id: 'empty', message: '0-pixel image' }], warnings: [], metrics: {} };
  let sumR = 0, sumG = 0, sumB = 0, sumL = 0, sumL2 = 0;
  let black = 0, white = 0, magenta = 0;
  const cells = grid * grid;
  const cellSum = new Float64Array(cells);
  const cellCnt = new Uint32Array(cells);
  for (let y = 0; y < height; y++) {
    const gy = Math.min(grid - 1, Math.floor(y * grid / height));
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      sumR += r; sumG += g; sumB += b; sumL += l; sumL2 += l * l;
      if (r <= 2 && g <= 2 && b <= 2) black++;
      if (r >= 253 && g >= 253 && b >= 253) white++;
      if (r >= 240 && g <= 15 && b >= 240) magenta++;
      const ci = gy * grid + Math.min(grid - 1, Math.floor(x * grid / width));
      cellSum[ci] += l;
      cellCnt[ci]++;
    }
  }
  const meanL = sumL / n;
  const stdL = Math.sqrt(Math.max(0, sumL2 / n - meanL * meanL));
  const clipBlack = black / n, clipWhite = white / n, magentaFrac = magenta / n;
  const meanRgb = [+(sumR / (n * 255)).toFixed(4), +(sumG / (n * 255)).toFixed(4), +(sumB / (n * 255)).toFixed(4)];
  const lumaGrid = Array.from({ length: cells }, (_, i) => +(cellCnt[i] ? cellSum[i] / cellCnt[i] : 0).toFixed(4));

  const errors = [];
  const warnings = [];
  if (stdL < 0.005) {
    const kind = meanL < 0.01 ? 'all_black' : meanL > 0.99 ? 'all_white' : 'flat_frame';
    errors.push({ id: kind, message: `frame is uniform (${kind}, meanL=${meanL.toFixed(4)}, stdL=${stdL.toFixed(4)})` });
  }
  if (magentaFrac > 0.005) {
    errors.push({ id: 'missing_magenta', message: `${(magentaFrac * 100).toFixed(2)}% magenta pixels detected (possible missing shader/texture stand-in)` });
  }
  if (clipBlack > 0.92 && stdL >= 0.005) warnings.push({ id: 'severe_underexposure', message: `${(clipBlack * 100).toFixed(1)}% pixels near black` });
  if (clipWhite > 0.5 && stdL >= 0.005) warnings.push({ id: 'severe_overexposure', message: `${(clipWhite * 100).toFixed(1)}% pixels near white` });
  if (stdL >= 0.005 && stdL < 0.03) warnings.push({ id: 'low_contrast', message: `low contrast (stdL=${stdL.toFixed(4)})` });
  const maxC = Math.max(...meanRgb), minC = Math.min(...meanRgb);
  if (meanL > 0.08 && (maxC - minC) / (maxC + 1e-4) > 0.55) {
    warnings.push({ id: 'color_cast', message: `strong color cast rgb=[${meanRgb.join(', ')}]` });
  }
  let maxCellDelta = 0, maxCellIndex = -1;
  if (prevGrid && prevGrid.length === lumaGrid.length) {
    for (let i = 0; i < lumaGrid.length; i++) {
      const d = Math.abs(lumaGrid[i] - prevGrid[i]);
      if (d > maxCellDelta) { maxCellDelta = d; maxCellIndex = i; }
    }
    if (maxCellDelta > 0.25) {
      warnings.push({ id: 'local_brightness_jump', message: `cell ${maxCellIndex} luma jumped by ${maxCellDelta.toFixed(3)}`, cell: maxCellIndex, delta: +maxCellDelta.toFixed(4) });
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    metrics: {
      meanLuma: +meanL.toFixed(4),
      stdLuma: +stdL.toFixed(4),
      meanRgb,
      clipBlack: +clipBlack.toFixed(4),
      clipWhite: +clipWhite.toFixed(4),
      magentaFrac: +magentaFrac.toFixed(5),
      ...(prevGrid ? { maxCellDelta: +maxCellDelta.toFixed(4), maxCellIndex } : {}),
    },
    grid: { size: grid, luma: lumaGrid },
  };
}

function visualizeAov(engine, info) {
  const { reason } = sceneReadAccess(engine);
  if (reason) throw new RpcError('unavailable', reason);
  const { width: w, height: h, id, format } = info.td;
  engine.renderer.backend._sync();
  const read = decoder(native.readTexture(id, w, h, { raw: true }), format);
  const n = w * h;
  const out = new Uint8Array(n * 4);
  const clamp8 = v => Math.max(0, Math.min(255, Math.round(v * 255)));
  let nanPixels = 0, infPixels = 0, negPixels = 0;
  for (let i = 0; i < n; i++) {
    const row = read(i), c = info.components;
    let [r,g = 0,bl = 0] = c ? c.map(k => row[k]) : row;
    if (c?.length === 1) g = bl = r;
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(bl)) { nanPixels++; r = 1; g = 0; bl = 1; }
    else if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(bl)) { infPixels++; r = 0; g = 1; bl = 1; }
    else if (info.kind === 'hdr' && (r < 0 || g < 0 || bl < 0)) { negPixels++; }

    let vr = r, vg = g, vb = bl;
    if (info.kind === 'hdr') { vr = r / (1 + Math.max(0, r)); vg = g / (1 + Math.max(0, g)); vb = bl / (1 + Math.max(0, bl)); }
    else if (info.kind === 'velocity') { vr = 0.5 + r * 10; vg = 0.5 + g * 10; vb = 0.5; }
    else if (info.kind === 'normal') { vr = 0.5 + r * 0.5; vg = 0.5 + g * 0.5; vb = 0.5 + bl * 0.5; }
    const o = i * 4;
    out[o] = clamp8(vr); out[o + 1] = clamp8(vg); out[o + 2] = clamp8(vb); out[o + 3] = 255;
  }
  return { rgba: out, width: w, height: h, anomaly: { nanPixels, infPixels, negPixels } };
}

export function registerCaptureMethods(reg, engine, ctx) {
  if (engine._lastScreen) engine._lastScreen.observe = true;
  let lastGrid = null;
  const asyncMeta = new Map();

  async function capturePng(rgba, width, height, path, outWidth, region) {
    const enc = await encodePng(rgba, width, height, { region, outWidth });
    const savedPath = path ? resolve(ctx.root, path) : null;
    if (savedPath) {
      mkdirSync(dirname(savedPath), { recursive: true });
      writeFileSync(savedPath, enc.png);
    }
    return { enc, savedPath };
  }

  reg.onDispose(() => {
    for (const ticket of asyncMeta.keys()) {
      try { native.cancelTextureReadback(ticket); } catch { /* device already gone */ }
    }
    asyncMeta.clear();
  });

  reg.register('capture.pixel', {
    summary: 'Read pixel color and inspect lighting, available scene samples and CPU hit candidates. Set exposure:true to measure gain on the same frame. Transparency and UI may have multiple sources.',
    params: { x: { type: 'number', integer: true, min: 0, required: true },
      y: { type: 'number', integer: true, min: 0, required: true }, withUI: { type: 'boolean' }, exposure: { type: 'boolean' } },
    handler(params) {
      const sample = pixel(engine, params);
      return params.exposure ? measureExposure(engine, sample) : sample;
    },
  });

  reg.register('capture.debugViews', {
    summary: 'List debug view modes and check support for normals, depth, ambient occlusion (AO) and shadow channels. Use only available channels with capture.frame.',
    handler() {
      let stale;
      try { requireScreen(engine); }
      catch (error) {
        if (error.kind !== 'state') throw error;
        stale = error.message;
      }
      const blocked = stale ?? sceneReadAccess(engine).reason;
      return {
        channels: DEBUG_CHANNELS.map(name => {
          if (stale) return { name, available: false, status: 'unavailable', reason: stale };
          if (name === 'final' || name === 'color_no_ui') return { name, available: true, status: 'available' };
          if (blocked && sceneChannels.includes(name)) return { name, available: false, status: 'unavailable', reason: blocked };
          const aov = attachment(engine, name);
          if (aov) return { name, available: true, status: 'available', source: name === 'ao' ? 'aoDenoise' : 'scenePass' };
          const knownMrt = sceneChannels.includes(name);
          return { name, available: false, status: 'unavailable', reason: knownMrt ? 'not allocated by active quality tier / pipeline' : 'debug AOV pass not yet wired in native backend' };
        }),
      };
    },
  });

  reg.register('capture.frameAsync', {
    summary: 'Queue a non-blocking GPU texture readback ticket (poll with capture.poll).',
    mutates: true,
    params: { withUI: { type: 'boolean' }, region: { type: 'object' } },
    handler({ withUI = true, region = null }) {
      if (typeof native.readTextureAsync !== 'function') throw new RpcError('unavailable', 'readTextureAsync requires rebuilt native addon');
      const queued = requireScreen(engine);
      const b = engine.renderer.backend;
      const opts = { compositeUI: withUI };
      let w = b._frame.width, h = b._frame.height;
      if (region) { opts.x = Math.round(region.x); opts.y = Math.round(region.y); opts.width = w = Math.round(region.width); opts.height = h = Math.round(region.height); }
      const ticket = native.readTextureAsync(b._frame.color, w, h, opts);
      const receipt = { width: w, height: h, queuedFrame: queued.frame, drawTick: queued.drawTick };
      asyncMeta.set(ticket, receipt);
      return { ticket, ...receipt };
    },
  });

  reg.register('capture.poll', {
    summary: 'Poll an async texture readback ticket (non-blocking). A completed poll consumes the ticket.',
    mutates: true,
    params: { ticket: { type: 'number', integer: true, required: true }, path: { type: 'string' }, width: { type: 'number', integer: true, min: 32, max: 7680 }, diagnose: { type: 'boolean' } },
    async handler({ ticket, path, width, diagnose = false }) {
      if (typeof native.readTexturePoll !== 'function') throw new RpcError('unavailable', 'readTexturePoll requires rebuilt native addon');
      const meta = asyncMeta.get(ticket);
      if (!meta) throw new RpcError('state', 'unknown or retired capture ticket');
      let rgba;
      try {
        rgba = native.readTexturePoll(ticket, true);
      } catch (err) {
        asyncMeta.delete(ticket);
        throw err;
      }
      if (!rgba) return { ready: false, ticket };
      asyncMeta.delete(ticket);
      const { enc, savedPath } = await capturePng(rgba, meta.width, meta.height, path, width);
      const diag = diagnose ? diagnosePixels(rgba, meta.width, meta.height) : undefined;
      return { ready: true, ticket, path: savedPath, width: enc.width, height: enc.height, bytes: enc.png.length, queuedFrame: meta.queuedFrame, drawTick: meta.drawTick, ...(diag ? { diagnostics: diag } : {}) };
    },
  });

  reg.register('capture.cancel', {
    summary: 'Cancel a queued async texture readback ticket.',
    mutates: true,
    params: { ticket: { type: 'number', integer: true, required: true } },
    handler({ ticket }) {
      if (!asyncMeta.delete(ticket)) throw new RpcError('state', 'unknown or retired capture ticket');
      native.cancelTextureReadback?.(ticket);
      return { cancelled: true, ticket };
    },
  });

  async function captureFrame({ path, withUI = true, render = false, width, region, base64 = false, diagnose = false, channel = 'final' }) {
    if (channel !== 'final' && channel !== 'color_no_ui') {
      if (render) engine._tools.render(0);
      const aov = attachment(engine, channel);
      if (!aov) throw new RpcError('unavailable', `debug channel "${channel}" is not available on the active pipeline`, { status: 'unavailable', channel });
      const meta = requireScreen(engine);
      const vis = visualizeAov(engine, aov);
      const { enc, savedPath } = await capturePng(vis.rgba, vis.width, vis.height, path, width, region);
      return { path: savedPath, width: enc.width, height: enc.height, sourceWidth: vis.width, sourceHeight: vis.height, bytes: enc.png.length, channel, anomaly: vis.anomaly, ...meta, ...(base64 ? { base64: enc.png.toString('base64') } : {}) };
    }
    const includeUI = channel === 'color_no_ui' ? false : withUI;
    if (render) {
      if (includeUI) await engine.ui.wait?.();
      engine._tools.render(0);
    }
    const raw = readRawPixels(engine, includeUI);
    ctx.lastCapture = raw;
    const { enc, savedPath } = await capturePng(raw.rgba, raw.width, raw.height, path, width, region);
    let diag = undefined;
    if (diagnose) {
      diag = diagnosePixels(raw.rgba, raw.width, raw.height, { prevGrid: lastGrid });
      lastGrid = diag.grid.luma;
    }
    return {
      path: savedPath,
      width: enc.width,
      height: enc.height,
      sourceWidth: raw.width,
      sourceHeight: raw.height,
      bytes: enc.png.length,
      withUI: includeUI,
      channel,
      ...raw.meta,
      ...(diag ? { diagnostics: diag } : {}),
      ...(base64 ? { base64: enc.png.toString('base64') } : {}),
    };
  }

  reg.register('capture.frame', {
    summary: 'Take a screenshot or capture an AOV of the current view as PNG without changing simulation time. Set render:true to redraw at the current tick. Supports base64 and diagnostics.',
    params: {
      path: { type: 'string' },
      withUI: { type: 'boolean' },
      render: { type: 'boolean' },
      width: { type: 'number', integer: true, min: 32, max: 7680 },
      region: { type: 'object' },
      base64: { type: 'boolean' },
      diagnose: { type: 'boolean' },
      channel: { type: 'string' },
    },
    handler: captureFrame,
  });

  reg.register('capture.region', {
    summary: 'Capture a cropped screen rectangle.',
    params: {
      x: { type: 'number', required: true },
      y: { type: 'number', required: true },
      width: { type: 'number', min: 1, required: true },
      height: { type: 'number', min: 1, required: true },
      path: { type: 'string' },
      outWidth: { type: 'number', integer: true, min: 16, max: 3840 },
      withUI: { type: 'boolean' },
      base64: { type: 'boolean' },
    },
    handler: ({ x, y, width, height, path, outWidth, withUI = true, base64 = false }) =>
      captureFrame({ path, width: outWidth, region: { x, y, width, height }, withUI, base64 }),
  });

  reg.register('capture.diagnose', {
    summary: 'Diagnose a black screen, white screen or flat frame without saving a PNG.',
    params: { withUI: { type: 'boolean' }, grid: { type: 'number', integer: true, min: 2, max: 16 }, resetHistory: { type: 'boolean' } },
    handler({ withUI = true, grid = 4, resetHistory = false }) {
      if (resetHistory) lastGrid = null;
      const raw = readRawPixels(engine, withUI);
      const diag = diagnosePixels(raw.rgba, raw.width, raw.height, { grid, prevGrid: lastGrid });
      lastGrid = diag.grid.luma;
      return { width: raw.width, height: raw.height, ...raw.meta, ...diag };
    },
  });

  reg.register('capture.sequence', {
    summary: 'Step frames and sample diagnostics + temporal local-brightness stability.',
    advances: true,
    params: {
      count: { type: 'number', integer: true, min: 2, max: 60, required: true },
      interval: { type: 'number', integer: true, min: 1, max: 60 },
      outDir: { type: 'string' },
      withUI: { type: 'boolean' },
      width: { type: 'number', integer: true, min: 64, max: 3840 },
    },
    async handler({ count, interval = 1, outDir, withUI = true, width }) {
      const samples = [];
      let prev = null, worstDelta = 0, worstFrame = null;
      for (let i = 0; i < count; i++) {
        if (i > 0) await reg.invoke('engine.step', { frames: interval });
        const raw = readRawPixels(engine, withUI);
        const diag = diagnosePixels(raw.rgba, raw.width, raw.height, { prevGrid: prev });
        prev = diag.grid.luma;
        if ((diag.metrics.maxCellDelta ?? 0) > worstDelta) { worstDelta = diag.metrics.maxCellDelta; worstFrame = engine.renderCount; }
        let savedPath = null;
        if (outDir) {
          const file = resolve(ctx.root, outDir, `seq_${String(i).padStart(3, '0')}.png`);
          savedPath = (await capturePng(raw.rgba, raw.width, raw.height, file, width)).savedPath;
        }
        samples.push({ index: i, ...raw.meta, ok: diag.ok, errors: diag.errors, warnings: diag.warnings, metrics: diag.metrics, ...(savedPath ? { path: savedPath } : {}) });
      }
      return { count, interval, worstLocalDelta: +worstDelta.toFixed(4), worstFrame, anyErrors: samples.some(s => !s.ok), samples };
    },
  });

  reg.register('capture.diff', {
    summary: 'Compare two PNG files on disk (MAE, max diff, changed pixel fraction, optional heatmap).',
    params: { a: { type: 'string', required: true }, b: { type: 'string', required: true }, diffOut: { type: 'string' }, threshold: { type: 'number', integer: true, min: 1, max: 255 } },
    async handler({ a, b, diffOut, threshold = 8 }) {
      const imgA = await sharp(resolve(ctx.root, a)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const imgB = await sharp(resolve(ctx.root, b)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (imgA.info.width !== imgB.info.width || imgA.info.height !== imgB.info.height) {
        throw new RpcError('arg.invalid', `image dimensions differ: ${imgA.info.width}x${imgA.info.height} vs ${imgB.info.width}x${imgB.info.height}`);
      }
      const { width, height } = imgA.info;
      const n = width * height;
      const da = imgA.data, db = imgB.data;
      const heat = diffOut ? new Uint8Array(n * 4) : null;
      let sum = 0, maxD = 0, over = 0;
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        const dr = Math.abs(da[o] - db[o]), dg = Math.abs(da[o + 1] - db[o + 1]), dbl = Math.abs(da[o + 2] - db[o + 2]);
        const m = Math.max(dr, dg, dbl);
        sum += dr + dg + dbl;
        if (m > maxD) maxD = m;
        if (m > threshold) over++;
        if (heat) { heat[o] = Math.min(255, m * 4); heat[o + 1] = m > threshold ? 40 : 0; heat[o + 2] = 0; heat[o + 3] = 255; }
      }
      let outPath = null;
      if (diffOut && heat) {
        outPath = resolve(ctx.root, diffOut);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, pngFromPixels(width, height, heat));
      }
      return { width, height, mae: +(sum / (n * 3 * 255)).toFixed(5), maxChannelDiff: maxD, overThresholdFrac: +(over / n).toFixed(5), threshold, diffOut: outPath };
    },
  });
}
