// Zero-dependency 3D spatial UI panel backed by Canvas2D -> pure TSL MeshBasicNodeMaterial + UV/ray picking.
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

const _rayOrigin = new THREE.Vector3();
const _rayDir = new THREE.Vector3();

function normalizeButtonRect(btn, pixelWidth, pixelHeight) {
  const x = Number.isFinite(btn.x) ? btn.x : 0;
  const y = Number.isFinite(btn.y) ? btn.y : 0;
  const w = Number.isFinite(btn.w) ? btn.w : 0.25;
  const h = Number.isFinite(btn.h) ? btn.h : 0.15;
  const normalized = x <= 1 && y <= 1 && w <= 1 && h <= 1 && x >= 0 && y >= 0;
  return {
    nx: normalized ? x : x / pixelWidth,
    ny: normalized ? y : y / pixelHeight,
    nw: normalized ? w : w / pixelWidth,
    nh: normalized ? h : h / pixelHeight,
  };
}

/**
 * Create a zero-dependency 3D spatial UI panel backed by Canvas2D -> MeshBasicNodeMaterial with UV/ray button picking.
 * Button rects accept either normalized [0..1] panel coordinates (top-left origin) or pixel coordinates (> 1).
 * @param {object} [opts]
 */
export function createSpatialPanel(opts = {}) {
  const o = normalizeOpts(opts);
  const width = clampFinite(o.width, 0.1, 100, 2.0);
  const height = clampFinite(o.height, 0.1, 100, 1.2);
  const pixelWidth = o.pixelWidth === undefined ? 512 : validateAndClampInt(o.pixelWidth, 64, MAX_CANVAS_DIM, 'pixelWidth');
  const pixelHeight = o.pixelHeight === undefined ? 320 : validateAndClampInt(o.pixelHeight, 64, MAX_CANVAS_DIM, 'pixelHeight');

  const style = {
    title: typeof o.title === 'string' ? o.title : '',
    titleColor: typeof o.titleColor === 'string' ? o.titleColor : '#f8fafc',
    backgroundColor: typeof o.backgroundColor === 'string' ? o.backgroundColor : 'rgba(15, 23, 42, 0.92)',
    borderColor: typeof o.borderColor === 'string' ? o.borderColor : '#38bdf8',
    borderWidth: clampFinite(o.borderWidth, 0, 24, 4),
    borderRadius: clampFinite(o.borderRadius, 0, 128, 16),
    fontFamily: typeof o.fontFamily === 'string' && o.fontFamily ? o.fontFamily : DEFAULT_FONT_FAMILY,
  };

  const buttons = (Array.isArray(o.buttons) ? o.buttons : []).map((raw, idx) => {
    const b = normalizeOpts(raw);
    const rect = normalizeButtonRect(b, pixelWidth, pixelHeight);
    return {
      id: typeof b.id === 'string' && b.id ? b.id : `button_${idx}`,
      label: String(b.label ?? b.id ?? `Button ${idx + 1}`),
      color: typeof b.color === 'string' ? b.color : '#2563eb',
      hoverColor: typeof b.hoverColor === 'string' ? b.hoverColor : '#3b82f6',
      textColor: typeof b.textColor === 'string' ? b.textColor : '#ffffff',
      disabled: Boolean(b.disabled),
      onClick: typeof b.onClick === 'function' ? b.onClick : null,
      ...rect,
    };
  });

  let hoveredId = null;
  const surface = create2DCanvas(pixelWidth, pixelHeight);
  const tex = makeCanvasTexture(surface?.canvas ?? null);
  const uOpacity = uniform(clampFinite(o.opacity, 0, 1, 1));
  const texNode = texture(tex);

  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: o.depthTest ?? true,
    depthWrite: o.depthWrite ?? true,
    side: o.side ?? THREE.DoubleSide,
    alphaTest: clampFinite(o.alphaTest, 0, 1, 0.01),
  });
  material.colorNode = texNode.rgb;
  material.opacityNode = texNode.a.mul(uOpacity);

  const geometry = new THREE.PlaneGeometry(width, height);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = typeof o.name === 'string' ? o.name : 'SpatialPanel';
  if (o.position != null) {
    const [px, py, pz] = toVec3Tuple(o.position);
    mesh.position.set(px, py, pz);
  }

  const raycaster = new THREE.Raycaster();
  let disposed = false;
  let attachToken = 0;
  let rayHandle = null;
  let attachedEngine = null;

  const redraw = () => {
    if (disposed || !surface) return;
    const { ctx } = surface;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pixelWidth, pixelHeight);

    const bw = style.borderWidth;
    drawRoundedRect(ctx, bw * 0.5, bw * 0.5, pixelWidth - bw, pixelHeight - bw, style.borderRadius);
    ctx.fillStyle = style.backgroundColor;
    ctx.fill();
    if (bw > 0) {
      ctx.strokeStyle = style.borderColor;
      ctx.lineWidth = bw;
      ctx.stroke();
    }

    if (style.title) {
      const titleSize = Math.max(18, Math.round(pixelHeight * 0.09));
      ctx.font = `700 ${titleSize}px ${style.fontFamily}`;
      ctx.fillStyle = style.titleColor;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(style.title, pixelWidth * 0.06, pixelHeight * 0.13);
    }

    for (const btn of buttons) {
      const bx = btn.nx * pixelWidth;
      const by = btn.ny * pixelHeight;
      const bwPx = btn.nw * pixelWidth;
      const bhPx = btn.nh * pixelHeight;
      drawRoundedRect(ctx, bx, by, bwPx, bhPx, Math.min(12, bhPx * 0.25));
      ctx.fillStyle = btn.disabled ? '#475569' : (hoveredId === btn.id ? btn.hoverColor : btn.color);
      ctx.fill();

      const btnFont = Math.max(14, Math.round(bhPx * 0.42));
      ctx.font = `600 ${btnFont}px ${style.fontFamily}`;
      ctx.fillStyle = btn.disabled ? '#cbd5e1' : btn.textColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(btn.label, bx + bwPx * 0.5, by + bhPx * 0.5);
    }

    tex.needsUpdate = true;
  };

  redraw();

  const extractUv = uv => {
    if (!uv) return null;
    const u = Array.isArray(uv) ? Number(uv[0]) : Number(uv.x);
    const v = Array.isArray(uv) ? Number(uv[1]) : Number(uv.y);
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    return { u, v };
  };

  const hitTestUv = uv => {
    if (disposed) return null;
    const parsed = extractUv(uv);
    if (!parsed) return null;
    const { u, v } = parsed;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    // PlaneGeometry UV has v=0 at bottom and v=1 at top; Canvas2D uses y=0 at top.
    const px = u;
    const py = 1 - v;
    for (let i = buttons.length - 1; i >= 0; i--) {
      const btn = buttons[i];
      if (btn.disabled) continue;
      if (px >= btn.nx && px <= btn.nx + btn.nw && py >= btn.ny && py <= btn.ny + btn.nh) {
        return btn;
      }
    }
    return null;
  };

  const clickAtUv = uv => {
    if (disposed) return null;
    const btn = hitTestUv(uv);
    if (!btn) return null;
    if (typeof btn.onClick === 'function') btn.onClick(btn, { uv });
    return btn;
  };

  const pick = (raycasterOrOrigin, dir, pickOpts = {}) => {
    if (disposed) return null;
    let caster = raycaster;
    let po = normalizeOpts(pickOpts);

    if (raycasterOrOrigin && typeof raycasterOrOrigin.intersectObject === 'function') {
      caster = raycasterOrOrigin;
      po = normalizeOpts(dir);
    } else if (raycasterOrOrigin != null && dir != null) {
      const [ox, oy, oz] = toVec3Tuple(raycasterOrOrigin);
      const [dx, dy, dz] = toVec3Tuple(dir, [0, 0, -1]);
      _rayOrigin.set(ox, oy, oz);
      _rayDir.set(dx, dy, dz).normalize();
      caster.set(_rayOrigin, _rayDir);
    } else {
      return null;
    }

    mesh.updateMatrixWorld(true);
    const hits = caster.intersectObject(mesh, false);
    if (!hits.length || !hits[0].uv) return null;
    const hit = hits[0];
    const button = hitTestUv(hit.uv);
    if (po.click && button && typeof button.onClick === 'function') {
      button.onClick(button, { uv: hit.uv, hit });
    }
    return { hit, uv: hit.uv, button };
  };

  const setButtonLabel = (id, label) => {
    if (disposed || typeof id !== 'string') return false;
    const btn = buttons.find(b => b.id === id);
    if (!btn) return false;
    btn.label = String(label ?? '');
    redraw();
    return true;
  };

  const setTitle = nextTitle => {
    if (disposed) return;
    style.title = String(nextTitle ?? '');
    redraw();
  };

  const setHovered = id => {
    if (disposed) return;
    const next = typeof id === 'string' ? id : null;
    if (next === hoveredId) return;
    hoveredId = next;
    redraw();
  };

  const detachCurrent = () => {
    if (rayHandle) {
      try { rayHandle.remove(); } catch {}
      rayHandle = null;
    }
    mesh.removeFromParent();
    attachedEngine = null;
  };

  const attachToEngine = (engine, attachOpts = {}) => {
    if (disposed) throw new Error('Cannot attach a disposed SpatialPanel to an engine');
    if (!engine?.scene) throw new TypeError('attachToEngine(engine, opts): expected an engine with a scene');
    const ao = normalizeOpts(attachOpts);
    const parent = ao.parent?.isObject3D ? ao.parent : engine.scene;

    detachCurrent();
    const token = ++attachToken;
    let added = false;
    let nextRay = null;
    try {
      parent.add(mesh);
      added = true;
      if (ao.registerRay !== false && engine.rays && typeof engine.rays.addStatic === 'function') {
        nextRay = engine.rays.addStatic(mesh, { occluder: Boolean(ao.occluder) });
      }
      rayHandle = nextRay;
      attachedEngine = engine;
    } catch (err) {
      if (nextRay) {
        try { nextRay.remove(); } catch {}
      }
      if (added) mesh.removeFromParent();
      rayHandle = null;
      attachedEngine = null;
      throw err;
    }

    return {
      pickScreen(ndcX, ndcY, screenOpts = {}) {
        if (token !== attachToken || disposed || !attachedEngine?.rays?.pick) return null;
        const so = normalizeOpts(screenOpts);
        const hit = attachedEngine.rays.pick(ndcX, ndcY, { targets: [mesh] });
        if (!hit?.uv) return null;
        const button = hitTestUv(hit.uv);
        if (so.click && button && typeof button.onClick === 'function') {
          button.onClick(button, { uv: hit.uv, hit });
        }
        return { hit, uv: hit.uv, button };
      },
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
    texture: tex,
    buttons,
    width,
    height,
    pixelWidth,
    pixelHeight,
    get disposed() { return disposed; },
    hitTestUv,
    clickAtUv,
    pick,
    setButtonLabel,
    setTitle,
    setHovered,
    redraw,
    attachToEngine,
    remove,
    dispose,
  };
}
