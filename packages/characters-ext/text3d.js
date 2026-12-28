// Pure TSL 3D world-space text, floating text pool, and re-exported spatial UI panel for @threedog/characters-ext.
import * as THREE from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import {
  DEFAULT_FONT_FAMILY,
  MAX_CANVAS_DIM,
  clampFinite,
  create2DCanvas,
  drawRoundedRect,
  makeCanvasTexture,
  normalizeOpts,
  toVec3Tuple,
  validateAndClampInt,
} from './common.js';

export { createSpatialPanel } from './spatialPanel.js';

const _tmpQuat = new THREE.Quaternion();
const _parentQuat = new THREE.Quaternion();

function wrapLines(ctx, text, maxWidth) {
  const rawLines = String(text ?? '').split('\n');
  if (!maxWidth || maxWidth <= 0 || !ctx) return rawLines;
  const out = [];
  for (const raw of rawLines) {
    if (!raw) {
      out.push('');
      continue;
    }
    let line = '';
    for (const ch of raw) {
      const candidate = line + ch;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        out.push(line);
        line = ch === ' ' ? '' : ch;
      } else {
        line = candidate;
      }
    }
    if (line || raw.length === 0) out.push(line);
  }
  return out;
}

function billboardRotation(parent, camera) {
  if (camera.parent) camera.getWorldQuaternion(_tmpQuat);
  else _tmpQuat.copy(camera.quaternion);
  if (parent) _tmpQuat.premultiply(parent.getWorldQuaternion(_parentQuat).invert());
  return _tmpQuat;
}

/**
 * Create a pure WebGPU/TSL 3D world-space text quad rendered via high-DPI Canvas2D -> CanvasTexture -> MeshBasicNodeMaterial.
 * Supports Chinese/English/Unicode, outlines, background pills, dynamic resizing, and camera billboarding.
 * @param {string} text
 * @param {object} [opts]
 */
export function createText3D(text, opts = {}) {
  const o = normalizeOpts(opts);
  const state = {
    text: String(text ?? ''),
    fontSize: clampFinite(o.fontSize, 8, 256, 48),
    fontFamily: typeof o.fontFamily === 'string' && o.fontFamily ? o.fontFamily : DEFAULT_FONT_FAMILY,
    fontWeight: typeof o.fontWeight === 'string' || typeof o.fontWeight === 'number' ? String(o.fontWeight) : '600',
    color: typeof o.color === 'string' ? o.color : '#ffffff',
    outlineColor: typeof o.outlineColor === 'string' ? o.outlineColor : '#000000',
    outlineWidth: clampFinite(o.outlineWidth, 0, 32, 0),
    backgroundColor: typeof o.backgroundColor === 'string' ? o.backgroundColor : null,
    borderRadius: clampFinite(o.borderRadius, 0, 128, 12),
    padding: clampFinite(o.padding, 0, 128, 16),
    maxWidth: clampFinite(o.maxWidth, 0, 2048, 0),
    lineHeight: clampFinite(o.lineHeight, 0.8, 3.0, 1.25),
    align: o.align === 'left' || o.align === 'right' ? o.align : 'center',
    dpr: clampFinite(o.dpr ?? o.dpi, 1, 4, 2),
    scale: clampFinite(o.scale, 0.01, 100, 1),
    billboard: Boolean(o.billboard),
  };

  let surface = create2DCanvas(64, 64);
  let tex = makeCanvasTexture(surface?.canvas ?? null);
  let lastW = surface?.canvas?.width ?? 2;
  let lastH = surface?.canvas?.height ?? 2;

  const uOpacity = uniform(clampFinite(o.opacity, 0, 1, 1));
  const texNode = texture(tex);
  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: o.depthTest ?? true,
    depthWrite: o.depthWrite ?? false,
    side: o.side ?? THREE.DoubleSide,
    alphaTest: clampFinite(o.alphaTest, 0, 1, 0.01),
  });
  material.colorNode = texNode.rgb;
  material.opacityNode = texNode.a.mul(uOpacity);

  const geometry = new THREE.PlaneGeometry(1, 1);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = typeof o.name === 'string' ? o.name : 'Text3D';
  mesh.frustumCulled = o.frustumCulled ?? true;
  if (Number.isFinite(o.renderOrder)) mesh.renderOrder = o.renderOrder;
  if (o.position != null) {
    const [px, py, pz] = toVec3Tuple(o.position);
    mesh.position.set(px, py, pz);
  }

  let disposed = false;
  let attachToken = 0;
  let activeHook = null;

  const redraw = () => {
    if (disposed) return;
    const lineStep = Math.ceil(state.fontSize * state.lineHeight);
    if (!surface) {
      const approxW = Math.max(1, state.text.length * state.fontSize * 0.6 + state.padding * 2);
      const approxH = Math.max(1, lineStep + state.padding * 2);
      mesh.scale.set((approxW / 100) * state.scale, (approxH / 100) * state.scale, 1);
      return;
    }

    const { ctx } = surface;
    const fontSpec = `${state.fontWeight} ${state.fontSize}px ${state.fontFamily}`;
    ctx.font = fontSpec;
    const lines = wrapLines(ctx, state.text, state.maxWidth);
    let maxLineW = state.fontSize * 0.6;
    for (const ln of lines) {
      const w = ctx.measureText(ln).width;
      if (w > maxLineW) maxLineW = w;
    }

    const pad = state.padding + state.outlineWidth;
    const cssW = Math.max(16, Math.ceil(maxLineW + pad * 2));
    const cssH = Math.max(16, Math.ceil(lines.length * lineStep + pad * 2));
    const pxW = Math.min(MAX_CANVAS_DIM, Math.max(2, Math.ceil(cssW * state.dpr)));
    const pxH = Math.min(MAX_CANVAS_DIM, Math.max(2, Math.ceil(cssH * state.dpr)));
    const scaleX = pxW / cssW;
    const scaleY = pxH / cssH;

    const resized = pxW !== lastW || pxH !== lastH;
    if (resized) {
      // Recreate canvas + CanvasTexture when dimensions change so WebGPU GPUTexture stays immutable-size safe.
      surface = create2DCanvas(pxW, pxH);
      lastW = pxW;
      lastH = pxH;
    }

    const drawCtx = surface.ctx;
    drawCtx.setTransform(1, 0, 0, 1, 0, 0);
    drawCtx.clearRect(0, 0, pxW, pxH);
    drawCtx.setTransform(scaleX, 0, 0, scaleY, 0, 0);

    if (state.backgroundColor) {
      drawCtx.fillStyle = state.backgroundColor;
      drawRoundedRect(drawCtx, 0, 0, cssW, cssH, state.borderRadius);
      drawCtx.fill();
    }

    drawCtx.font = fontSpec;
    drawCtx.textBaseline = 'middle';
    drawCtx.textAlign = state.align;
    drawCtx.lineJoin = 'round';
    drawCtx.miterLimit = 2;

    const anchorX = state.align === 'left' ? pad : state.align === 'right' ? cssW - pad : cssW * 0.5;
    for (let i = 0; i < lines.length; i++) {
      const y = pad + (i + 0.5) * lineStep;
      if (state.outlineWidth > 0) {
        drawCtx.strokeStyle = state.outlineColor;
        drawCtx.lineWidth = state.outlineWidth * 2;
        drawCtx.strokeText(lines[i], anchorX, y);
      }
      drawCtx.fillStyle = state.color;
      drawCtx.fillText(lines[i], anchorX, y);
    }

    if (resized) {
      const prevTex = tex;
      tex = makeCanvasTexture(surface.canvas);
      texNode.value = tex;
      prevTex.dispose();
    } else {
      tex.needsUpdate = true;
    }

    mesh.scale.set((cssW / 100) * state.scale, (cssH / 100) * state.scale, 1);
  };

  redraw();

  const detachCurrent = () => {
    if (activeHook) {
      try { activeHook.remove(); } catch {}
      activeHook = null;
    }
    mesh.removeFromParent();
  };

  const setText = nextText => {
    if (disposed) return;
    const str = String(nextText ?? '');
    if (str === state.text) return;
    state.text = str;
    redraw();
  };

  const setColor = color => {
    if (disposed || typeof color !== 'string' || !color) return;
    if (color === state.color) return;
    state.color = color;
    redraw();
  };

  const setScale = nextScale => {
    if (disposed) return;
    const s = clampFinite(nextScale, 0.01, 100, state.scale);
    if (s === state.scale) return;
    state.scale = s;
    redraw();
  };

  const setOpacity = alpha => {
    if (disposed) return;
    uOpacity.value = clampFinite(alpha, 0, 1, 1);
  };

  const setBillboard = on => {
    state.billboard = Boolean(on);
  };

  const update = camera => {
    if (disposed || !state.billboard || !camera?.quaternion) return;
    mesh.quaternion.copy(billboardRotation(mesh.parent, camera));
  };

  const attachToEngine = (engine, attachOpts = {}) => {
    if (disposed) throw new Error('Cannot attach a disposed Text3D to an engine');
    if (!engine?.scene) throw new TypeError('attachToEngine(engine, opts): expected an engine with a scene');
    const ao = normalizeOpts(attachOpts);
    const parent = ao.parent?.isObject3D ? ao.parent : engine.scene;

    detachCurrent();
    const token = ++attachToken;
    let added = false;
    let hook = null;
    try {
      parent.add(mesh);
      added = true;
      if (typeof engine.onRender === 'function') {
        hook = engine.onRender(ctx => update(ctx?.camera ?? engine.camera));
      } else if (typeof engine.onFrame === 'function') {
        hook = engine.onFrame(() => update(engine.camera));
      }
      activeHook = hook;
    } catch (err) {
      if (hook) {
        try { hook.remove(); } catch {}
      }
      if (added) mesh.removeFromParent();
      activeHook = null;
      throw err;
    }

    return {
      remove() {
        if (token !== attachToken) return;
        attachToken++;
        detachCurrent();
      },
    };
  };

  const remove = () => {
    attachToken++;
    detachCurrent();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken++;
    detachCurrent();
    geometry.dispose();
    material.dispose();
    tex.dispose();
  };

  return {
    mesh,
    get texture() { return tex; },
    get text() { return state.text; },
    get disposed() { return disposed; },
    setText,
    setColor,
    setScale,
    setOpacity,
    setBillboard,
    update,
    attachToEngine,
    remove,
    dispose,
  };
}

/**
 * Create a preallocated floating text pool (e.g. damage numbers / pickup toasts) driven by engine.onRender
 * or manual update(dt, camera).
 * @param {any} engine
 * @param {object} [opts]
 */
export function createFloatingTextPool(engine, opts = {}) {
  const o = normalizeOpts(opts);
  const poolSize = o.poolSize === undefined ? 16 : validateAndClampInt(o.poolSize, 1, 64, 'poolSize');
  const defaultDuration = clampFinite(o.duration, 0.05, 30, 1.0);
  const defaultRiseSpeed = clampFinite(o.riseSpeed, -20, 20, 1.2);
  const defaultScale = clampFinite(o.scale, 0.05, 20, 0.75);
  const defaultColor = typeof o.color === 'string' ? o.color : '#ffe066';
  const opacity = clampFinite(o.opacity, 0, 1, 1);
  const billboard = o.billboard ?? true;
  const defaultFadeStart = clampFinite(o.fadeStart, 0, 0.99, 0.55);

  const group = new THREE.Group();
  group.name = typeof o.name === 'string' ? o.name : 'FloatingTextPool';

  if (o.position != null) group.position.set(...toVec3Tuple(o.position));
  const style = {
    ...o, position: undefined, color: defaultColor, scale: defaultScale, billboard,
    fontSize: o.fontSize ?? 44, fontWeight: o.fontWeight ?? '700',
    outlineWidth: o.outlineWidth ?? 4, padding: o.padding ?? 10,
    depthTest: o.depthTest ?? false, renderOrder: o.renderOrder ?? 10,
  };
  const slots = [];
  for (let i = 0; i < poolSize; i++) {
    const item = createText3D(' ', style);
    item.mesh.visible = false;
    group.add(item.mesh);
    slots.push({
      index: i,
      item,
      active: false,
      age: 0,
      duration: defaultDuration,
      riseSpeed: defaultRiseSpeed,
      fadeStart: defaultFadeStart,
      seq: 0,
    });
  }

  let spawnSeq = 0;
  let disposed = false;
  let attachToken = 0;
  let activeHook = null;
  let activeEngine = null;

  const detachCurrent = () => {
    if (activeHook) {
      try { activeHook.remove(); } catch {}
      activeHook = null;
    }
    group.removeFromParent();
    activeEngine = null;
  };

  const update = (dt, camera) => {
    if (disposed) return;
    const safeDt = typeof dt === 'number' && Number.isFinite(dt) && dt >= 0 ? Math.min(dt, 0.25) : 0;
    const cam = camera ?? activeEngine?.camera ?? null;
    let rotation; // All active labels share the same parent and camera.
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (!slot.active) continue;
      slot.age += safeDt;
      if (slot.age >= slot.duration) {
        slot.active = false;
        slot.item.mesh.visible = false;
        continue;
      }
      slot.item.mesh.position.y += slot.riseSpeed * safeDt;
      const t = slot.age / slot.duration;
      const alpha = t <= slot.fadeStart ? 1 : Math.max(0, 1 - (t - slot.fadeStart) / Math.max(1e-4, 1 - slot.fadeStart));
      slot.item.setOpacity(opacity * alpha);
      if (billboard && cam?.quaternion) {
        rotation ??= billboardRotation(group, cam);
        slot.item.mesh.quaternion.copy(rotation);
      }
    }
  };

  const spawn = (text, position, spawnOpts = {}) => {
    if (disposed) return null;
    const so = normalizeOpts(spawnOpts);
    let slot = slots.find(s => !s.active);
    if (!slot) {
      slot = slots.reduce((oldest, cur) => (cur.seq < oldest.seq ? cur : oldest), slots[0]);
    }

    const [px, py, pz] = toVec3Tuple(position);
    slot.active = true;
    slot.age = 0;
    slot.seq = ++spawnSeq;
    slot.duration = clampFinite(so.duration, 0.05, 30, defaultDuration);
    slot.riseSpeed = clampFinite(so.riseSpeed, -20, 20, defaultRiseSpeed);
    slot.fadeStart = clampFinite(so.fadeStart, 0, 0.99, defaultFadeStart);

    if (typeof so.color === 'string' && so.color) slot.item.setColor(so.color);
    else slot.item.setColor(defaultColor);
    slot.item.setScale(clampFinite(so.scale, 0.05, 20, defaultScale));
    slot.item.setText(String(text ?? ''));
    slot.item.setOpacity(opacity);
    slot.item.mesh.position.set(px, py, pz);
    slot.item.mesh.visible = true;
    if (activeEngine?.camera) slot.item.update(activeEngine.camera);

    const tokenSeq = slot.seq;
    return {
      index: slot.index,
      mesh: slot.item.mesh,
      stop() {
        if (slot.seq === tokenSeq) {
          slot.active = false;
          slot.item.mesh.visible = false;
        }
      },
    };
  };

  const activeCount = () => slots.reduce((n, s) => n + (s.active ? 1 : 0), 0);

  const clear = () => {
    for (const s of slots) {
      s.active = false;
      s.item.mesh.visible = false;
    }
  };

  const attachToEngine = (targetEngine, attachOpts = {}) => {
    if (disposed) throw new Error('Cannot attach a disposed FloatingTextPool to an engine');
    if (!targetEngine?.scene) throw new TypeError('attachToEngine(engine, opts): expected an engine with a scene');
    const ao = normalizeOpts(attachOpts);
    const parent = ao.parent?.isObject3D ? ao.parent : targetEngine.scene;

    detachCurrent();
    const token = ++attachToken;
    let added = false;
    let hook = null;
    try {
      parent.add(group);
      added = true;
      if (ao.updateMode === 'frame' && typeof targetEngine.onFrame === 'function') {
        hook = targetEngine.onFrame(dt => update(dt, targetEngine.camera));
      } else if (typeof targetEngine.onRender === 'function') {
        hook = targetEngine.onRender(ctx => update(ctx?.dt ?? 0, ctx?.camera ?? targetEngine.camera));
      } else if (typeof targetEngine.onFrame === 'function') {
        hook = targetEngine.onFrame(dt => update(dt, targetEngine.camera));
      }
      activeHook = hook;
      activeEngine = targetEngine;
    } catch (err) {
      if (hook) {
        try { hook.remove(); } catch {}
      }
      if (added) group.removeFromParent();
      activeHook = null;
      activeEngine = null;
      throw err;
    }

    return {
      remove() {
        if (token !== attachToken) return;
        attachToken++;
        detachCurrent();
      },
    };
  };

  const remove = () => {
    attachToken++;
    detachCurrent();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken++;
    clear();
    detachCurrent();
    for (const s of slots) s.item.dispose();
  };

  if (engine?.scene) {
    try {
      attachToEngine(engine, { parent: o.parent, updateMode: o.updateMode });
    } catch (err) {
      dispose();
      throw err;
    }
  }

  return {
    group,
    poolSize,
    get disposed() { return disposed; },
    spawn,
    update,
    activeCount,
    clear,
    attachToEngine,
    remove,
    dispose,
  };
}
