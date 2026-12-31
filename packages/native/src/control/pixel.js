// Only read resources the active pass has already materialized. PassNode.getTexture
// may allocate; a query must never create a texture or install a render pass.
import { Raycaster, Vector2, Vector3, DataUtils, WebGPUCoordinateSystem, WebGLCoordinateSystem } from 'three/webgpu';
import { findThing } from '../../../engine/core/scene/thingOps.js';
import { RESERVED_LAYERS } from '../../../engine/render/layers.js';
import { isHeldFar } from '../../../engine/render/occlusion.js';
import { native } from '../addon.js';
import { requireUiCapture } from '../ui.js';
import { frameMeta, requireScreen, RpcError } from './index.js';

export const sceneChannels = ['linear_hdr','depth','view_normal','diffuse','metallic','roughness','motion_vectors','world_normal','albedo','ao'];

// The list, numeric samples and PNG previews must agree on whether attachments
// are still readable. Unknown aliasing is unsafe even if a texture exists.
export function sceneReadAccess(engine) {
  const alias = engine.renderer.frame.describe().memory?.aliasMode;
  const reason = !engine.quality?.prepared ? 'no prepared Quality scene' :
    alias !== 'off' ? 'transient contents may have been reused; launch with THREEDOG_NATIVE_ALIAS=off' : null;
  return { alias, reason };
}

export function attachment(engine, channel) {
  const t=engine.quality?.picture?.targets;
  if(t) {
    const id=channel==='linear_hdr' ? t.hdr : channel==='depth' ? t.depth : null;
    if(!id) return null;
    const format=channel==='depth'?'depth32float':'rgba16float';
    return {tex:{name:channel},td:{id,width:t.w,height:t.h,format},kind:channel};
  }
  const q = engine.quality, rt = q?.scenePass?.renderTarget;
  if (!rt) return null;
  const byName = name => rt.textures.find(t => t.name === name);
  const take = (tex, kind, components = null) => {
    if (!tex) return null;
    const td = engine.renderer.backend.get(tex);
    return td?.id == null ? null : { tex, td, kind, components };
  };
  switch (channel) {
    case 'ao': {
      const node = q._aoDenoised ?? q._gtao, frame = engine.renderer.frame;
      const tex = q._aoSet?.map.value, gate = frame._gates.get(node);
      if (!q._aoWanted || !gate?.on || gate.auto || frame._standIns.has(tex)) return null;
      return take(tex, 'ao', [0]);
    }
    case 'linear_hdr': return take(byName('output') ?? rt.textures[0], 'hdr');
    case 'depth': return take(rt.depthTexture, 'depth', [0]);
    case 'view_normal': return take(byName('normal'), 'normal', [0,1,2]);
    case 'world_normal': return take(byName('normalRoughness'), 'normal', [0,1,2]);
    case 'diffuse': return take(byName('diffuse'), 'diffuse');
    case 'albedo': return take(byName('albedo'), 'albedo', [0,1,2]);
    case 'motion_vectors': return take(byName('velocity'), 'velocity', [0,1]);
    case 'metallic':
    case 'roughness': {
      const i = channel === 'metallic' ? 0 : 1;
      if (q._postBuffersPacked) return take(byName('velocity'), channel, [2 + i]);
      if (byName('metalRough')) return take(byName('metalRough'), channel, [i]);
      return i ? take(byName('normalRoughness'), channel, [3]) : null;
    }
    default: return null;
  }
}

// Shared between PNG visualizations and numeric reads. The DX backend maps depth24plus to D32.
export function decoder(raw, format) {
  const data = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  switch (format) {
    case 'depth16unorm': return i => [data.getUint16(i * 2, true) / 0xffff];
    case 'depth24plus':
    case 'depth32float':
    case 'depth32float-stencil8': return i => [data.getFloat32(i * 4, true)];
    case 'depth24plus-stencil8': return i => [(data.getUint32(i * 4, true) & 0xffffff) / 0xffffff];
    case 'r8unorm': return i => [data.getUint8(i) / 255];
    case 'rgba8unorm': return i => [0,1,2,3].map(c => data.getUint8(i * 4 + c) / 255);
    case 'rgba16float': return i => [0,1,2,3].map(c => DataUtils.fromHalfFloat(data.getUint16(i * 8 + c * 2, true)));
    case 'rg16float': return i => [0,1].map(c => DataUtils.fromHalfFloat(data.getUint16(i * 4 + c * 2, true)));
    case 'rgba32float': return i => [0,1,2,3].map(c => data.getFloat32(i * 16 + c * 4, true));
    default: throw new RpcError('unavailable', 'Unsupported scene texture format ' + format);
  }
}

const _projTmp = new Vector3();

// Use the center of the sampled depth texel, not the center of a reconstructed output pixel.
function depthSample(view, depth, id) {
  if (!view || !depth || view.depthId !== id || view.width !== depth.size[0] || view.height !== depth.size[1]) return null;
  if (view.coordinateSystem !== WebGPUCoordinateSystem && view.coordinateSystem !== WebGLCoordinateSystem) return null;
  const x = depth.at[0] + .5, y = depth.at[1] + .5;
  const inside = ([l,t,w,h]) => x >= l && x < l+w && y >= t && y < t+h;
  if (!inside(view.viewport) || (view.scissor && !inside(view.scissor))) return null;
  const [l,t,w,h] = view.viewport;
  return { view, ndc: new Vector2(2 * (x-l) / w - 1, 1 - 2 * (y-t) / h) };
}

function isOpaqueCandidate(c) {
  const m = c.material;
  return !c.isParticle && !m.transparent && !(m.opacity < 1) && m.depthTest !== false && m.depthWrite !== false;
}

function compareDepth({ view, ndc }, world, device, format) {
  // The projection already includes reversed depth. Only convert the clip-space interval.
  const gl = view.coordinateSystem === WebGLCoordinateSystem;
  _projTmp.fromArray(world).applyMatrix4(view.matrixWorldInverse);
  const expectedZ = -_projTmp.z;
  const z = _projTmp.applyMatrix4(view.projectionMatrix).z;
  const expectedDepth = gl ? z * .5 + .5 : z;
  const gpuZ = -_projTmp.set(ndc.x, ndc.y, gl ? device * 2 - 1 : device).applyMatrix4(view.projectionMatrixInverse).z;
  const depthError = Math.abs(expectedDepth - device), linearError = Math.abs(gpuZ - expectedZ);
  const matches = depthError <= (format === 'depth16unorm' ? 2e-3 : 5e-4) && linearError <= Math.max(.05, .02 * Math.abs(gpuZ))
    && Number.isFinite(gpuZ) && Number.isFinite(expectedZ);
  return { matches, expectedDepth, depthError, linearError };
}

/**
 * Verify same-frame pixel attribution against the completed frame's GPU depth attachment.
 * - Opaque winner verified only when projected device depth matches GPU depth within tolerance.
 * - Transparent/particle/UI contributors are reported honestly as 'multi-contributor' or 'unknown'.
 * - CPU ray hits alone are never promoted to verified pixel ownership.
 */
function resolveAttribution(sample, { hits, opaque, blended }, sceneDepth, depthFormat, rgba, composite) {
  const uiChanged = Array.isArray(composite) && Array.isArray(rgba)
    && (composite[0] !== rgba[0] || composite[1] !== rgba[1] || composite[2] !== rgba[2]);

  if (!Number.isFinite(sceneDepth)) {
    return {
      kind: 'unknown',
      verified: false,
      reason: 'gpu-depth-unavailable',
      contributors: hits.map(c => ({ role: 'candidate', object: c.object, thingId: c.thing?.id ?? null, transparent: !!c.material.transparent })),
    };
  }

  if (!sample) return { kind: 'unknown', verified: false, reason: 'scene-projection-unavailable' };
  const isBackground = sceneDepth === (sample.view.reversedDepth ? 0 : 1);

  const opaqueWinner = opaque[0];

  if (uiChanged) {
    return {
      kind: 'multi-contributor',
      verified: false,
      reason: 'ui-overlay',
      uiOverlay: true,
      contributors: [
        { role: 'ui-overlay' },
        ...hits.slice(0, 4).map(c => ({ role: 'candidate', object: c.object, instance: c.instance ?? null, thingId: c.thing?.id ?? null })),
      ],
    };
  }

  if (blended.length > 0) {
    return {
      kind: 'multi-contributor',
      verified: false,
      reason: 'transparent-or-particle-contributor',
      contributors: [
        ...blended.map(c => ({ role: 'transparent-candidate', object: c.object, instance: c.instance ?? null, thingId: c.thing?.id ?? null, name: c.name })),
        ...(opaqueWinner ? [{ role: 'opaque-behind-candidate', object: opaqueWinner.object, instance: opaqueWinner.instance ?? null, thingId: opaqueWinner.thing?.id ?? null, name: opaqueWinner.name }] : []),
      ],
    };
  }

  if (isBackground) {
    return {
      kind: 'background',
      verified: true,
      method: 'same-frame-depth-far',
      gpuDepth: sceneDepth,
    };
  }

  if (!opaqueWinner) {
    return {
      kind: 'unknown',
      verified: false,
      reason: 'no-matching-opaque-candidate',
      gpuDepth: sceneDepth,
    };
  }

  const { matches, expectedDepth, depthError, linearError } = compareDepth(sample, opaqueWinner.world, sceneDepth, depthFormat);
  if (!matches) {
    return {
      kind: 'unknown', verified: false, reason: 'depth-mismatch',
      gpuDepth: sceneDepth, expectedDepth, depthError, linearError,
      nearestCandidate: { role: 'candidate', object: opaqueWinner.object, instance: opaqueWinner.instance ?? null, thingId: opaqueWinner.thing?.id ?? null },
    };
  }
  if (opaque.length > 1) {
    return {
      kind: 'unknown', verified: false, reason: 'ambiguous-depth', gpuDepth: sceneDepth,
      contributors: opaque.map(c => ({ role: 'candidate', object: c.object, instance: c.instance ?? null, name: c.name })),
    };
  }

  return {
    kind: 'opaque',
    verified: true,
    method: 'same-frame-depth-match',
    object: opaqueWinner.object,
    drawObject: opaqueWinner.drawObject ?? opaqueWinner.object,
    instance: opaqueWinner.instance ?? null,
    batchId: opaqueWinner.batchId ?? null,
    thingId: opaqueWinner.thing?.id ?? null,
    name: opaqueWinner.name,
    gpuDepth: sceneDepth,
    expectedDepth, depthError, linearError,
  };
}

function candidates(engine, sample, depth, u, v) {
  const camera = sample?.view ?? engine.camera;
  const ray = new Raycaster();
  ray.layers.mask = (camera.layers.mask | (1 << RESERVED_LAYERS.batched)) >>> 0;
  ray.setFromCamera(sample?.ndc ?? new Vector2(u * 2 - 1, 1 - v * 2), camera);
  const hits = [], opaque = [], blended = [];
  const canCheck = sample && Number.isFinite(depth?.value?.[0]);
  const batching = engine.gfx?.batching;
  const objects = [];
  // Do not update transforms, invoke gameplay pick handlers, or equate a face hit with the winning fragment.
  // Include originals moved to BATCH_LAYER by Batching (their batch InstancedMesh sets raycast = noRaycast).
  engine.scene.traverseVisible(o => {
    if (!(o.isMesh || o.isPoints || o.isSprite)) return;
    if (o.layers.test(camera.layers)) {
      objects.push(o);
      return;
    }
    if (o.userData?.batched && !isHeldFar(o) && (camera.layers.mask & 1) !== 0) {
      objects.push(o);
    }
  });
  for (const h of ray.intersectObjects(objects, false)) {
    let drawn = h.object;
    let instanceId = h.instanceId;
    let o = batching ? batching.sourcePart(drawn, instanceId) : drawn;
    if (o === drawn && drawn.userData?.batched && batching) {
      const slotInfo = batching.of(drawn)?.[0];
      if (slotInfo) {
        drawn = slotInfo.mesh;
        instanceId = slotInfo.index;
      }
    }
    const mat = Array.isArray(drawn.material) ? drawn.material[h.face?.materialIndex] : drawn.material;
    if (!mat?.visible) continue;
    // A single draw can have several layers along the ray. Only merge twin
    // hits on a shared triangle edge, never a second slot or a deeper face.
    const twin = x => x.object === o.id && x.instance === instanceId && x.batchId === h.batchId &&
      x.material.slot === h.face?.materialIndex && Math.abs(x.distance - h.distance) < 1e-8;
    if (hits.some(twin) || opaque.some(twin) || blended.some(twin)) continue;
    const world = h.point.toArray(), isParticle = !!(drawn.isPoints || drawn.isSprite);
    const solid = isOpaqueCandidate({ material: mat, isParticle });
    // Only a cutout may be skipped in front of the recorded depth. Once an
    // opaque surface is found, keep depth ties and depth-independent overlays.
    const testDepth = opaque.length ? mat.depthTest !== false : solid && mat.alphaTest > 0;
    const possible = canCheck && (!testDepth || compareDepth(sample, world, depth.value[0], depth.format).matches);
    if (!possible && hits.length >= 6) continue;
    const thing = findThing(engine, o);
    const hit = { role: 'candidate', object: o.id, ...(o !== drawn && { drawObject: drawn.id }), instance: instanceId, batchId: h.batchId, isParticle, name: o.name, distance: h.distance, world, uv: h.uv?.toArray(),
      nameKey: o.name ? 'name:' + o.name : null,
      thing: thing ? { id: thing.id, owner: thing.owner, at: thing.at, key: String(thing.id).startsWith('obj#') ? null : 'thing:' + thing.id } : null,
      receivesShadow: o.receiveShadow, castsShadow: o.castShadow,
      material: { slot: h.face?.materialIndex, name: mat.name, type: mat.type, transparent: mat.transparent, opacity: mat.opacity,
        depthWrite: mat.depthWrite, depthTest: mat.depthTest, alphaTest: mat.alphaTest, map: mat.map?.name ?? null,
        colorLinear: mat.color?.toArray(), metalness: mat.metalness, roughness: mat.roughness, vertexColors: mat.vertexColors } };
    if (hits.length < 6) hits.push(hit);
    if (possible) (solid ? opaque : blended).push(hit);
    // The diagnostic list has a display budget. It cannot prove uniqueness.
    if (hits.length === 6 && (!canCheck || opaque.length + blended.length >= 6)) break;
  }
  return { hits, opaque, blended };
}

export function pixel(engine, { x, y, withUI = false }) {
  const meta = requireScreen(engine);
  const b = engine.renderer.backend, f = b._frame;
  const { width, height } = f;
  if (![x,y].every(Number.isSafeInteger) || x < 0 || y < 0 || x >= width || y >= height)
    throw new RpcError('arg.range', 'Use integer framebuffer coordinates inside ' + width + 'x' + height);
  const u = (x + .5) / width, v = (y + .5) / height;
  const q = engine.quality;
  const { alias, reason } = sceneReadAccess(engine);
  if (withUI) requireUiCapture();
  b._sync();
  const rgba = [...native.readTexture(f.color, 1, 1, { x, y, width: 1, height: 1 })];
  let composite;
  if (withUI) {
    // WebView compositing requires the full source rectangle, including its origin.
    const data = native.readTexture(f.color, width, height, { compositeUI: true });
    const offset = 4 * (y * width + x);
    composite = [...data.subarray(offset, offset + 4)];
  }
  const scene = {}, missing = {}, cache = new Map();
  let depthId;
  for (const name of sceneChannels) {
    const info = reason ? null : attachment(engine, name);
    if (!info) { missing[name] = reason ?? 'no active attachment'; continue; }
    const { td, tex, components } = info;
    if (name === 'depth') depthId = td.id;
    const sx = Math.floor(u * td.width), sy = Math.floor(v * td.height);
    if (!cache.has(td.id)) {
      const raw = native.readTexture(td.id, 1, 1, { raw: true, x: sx, y: sy, width: 1, height: 1 });
      cache.set(td.id, decoder(raw, td.format)(0));
    }
    const sample = cache.get(td.id), value = components ? components.map(i => sample[i]) : sample;
    if (!value.every(Number.isFinite)) { missing[name] = 'invalid or nonfinite sample'; continue; }
    scene[name] = { value, texture: name === 'ao' ? 'aoDenoise' : tex.name, format: td.format, at: [sx,sy], size: [td.width,td.height] };
  }
  const { exposure, toneMapping } = engine.describe('render').render;
  const { surfaces, areas, ...lighting } = engine.inspectLighting();
  const view = engine._lastScreen?.sample;
  const sample = view && (q?.picture?.targets?.depth===depthId || q?.scenePass?._drawView === view) ? depthSample(view, scene.depth, depthId) : null;
  const cands = q?.prepared ? candidates(engine, sample, scene.depth, u, v) : null;
  const attribution = q?.prepared ? resolveAttribution(sample, cands, scene.depth?.value?.[0], scene.depth?.format, rgba, composite) : { kind: 'unknown', verified: false, reason: 'no prepared Quality scene' };
  return { ...meta, x,y,width,height, rgba, composite, alias, scene, missing, attribution,
    current: { owner: q?.picture ? 'native' : q ? 'quality' : 'game', exposure, toneMapping, lighting, effects: engine.gfx.post.status().effects.map(({name,slot,enabled,held}) => ({name,slot,enabled,held})) },
    candidates: cands?.hits ?? [],
    scope: 'Top-left RGBA8 before UI. Optional composite uses current WebView. Scene samples use nearest pixel center before reconstruction. Depth is device depth. Opaque attribution verifies same-frame GPU depth; transparent/particle/UI report multi-contributor or unknown; CPU ray hits remain candidates.' };
}

// Opt in only. Fixed EV compiles a constant. A metered gain needs a GPU read.
// Neither includes the output trim. Keep gpuExposure for existing observers.
export async function measureExposure(engine, sample) {
  const q = engine.quality;
  const current = sample.current;
  current.gpuExposure = null;
  current.exposureReadSource = null;
  if (!q?.prepared || !q.readExposure) {
    current.exposureReadError = 'No prepared Quality exposure. Check the output owner and draw a managed frame before sampling.';
    return sample;
  }
  try {
    const value = await q.readExposure();
    if (!Number.isFinite(value) || value <= 0) throw Error('No finite positive exposure gain');
    current.gpuExposure = value;
    current.exposureReadSource = current.lighting?.exposure?.mode === 'fixed' ? 'fixed-ev100' : 'meter-texture';
  } catch (error) {
    current.exposureReadError = String(error?.message ?? error) + '. Check the active exposure stage, then retry after a completed draw.';
  }
  const meta = requireScreen(engine);
  if (engine.quality !== q || meta.frame !== sample.frame || meta.simTick !== sample.simTick)
    throw new RpcError('state', 'Frame changed during exposure measurement. Pause and sample the current frame again.');
  return sample;
}

/**
 * Restart-free single-frame AOV snapshot from the completed frame's attachments.
 * Preserves M1 aliasMode="off" isolation and never advances simTick, renderCount, RNG, or exposure history.
 */
export function captureSingleFrameAov(engine, { channels = sceneChannels, rect = null } = {}) {
  const metaBefore = requireScreen(engine);
  const b = engine.renderer.backend;
  const { alias, reason } = sceneReadAccess(engine);
  if (!engine.quality?.prepared) throw new RpcError('state', 'Single-frame AOV capture requires a prepared Quality scene');
  if (reason) {
    return {
      ok: false,
      alias,
      reason,
      meta: metaBefore,
      channels: {},
      missing: Object.fromEntries(channels.map(c => [c, 'aliased'])),
    };
  }
  b._sync();
  const out = {};
  const missing = {};
  for (const name of channels) {
    const info = attachment(engine, name);
    if (!info) { missing[name] = 'no active attachment'; continue; }
    const { td, tex, components } = info;
    const rx = rect ? Math.max(0, Math.min(td.width - 1, Math.floor(rect.x ?? 0))) : 0;
    const ry = rect ? Math.max(0, Math.min(td.height - 1, Math.floor(rect.y ?? 0))) : 0;
    const rw = rect ? Math.max(1, Math.min(td.width - rx, Math.floor(rect.width ?? (td.width - rx)))) : td.width;
    const rh = rect ? Math.max(1, Math.min(td.height - ry, Math.floor(rect.height ?? (td.height - ry)))) : td.height;
    const raw = native.readTexture(td.id, rw, rh, { raw: true, x: rx, y: ry, width: rw, height: rh });
    const dec = decoder(raw, td.format);
    const n = rw * rh;
    const chCount = components ? components.length : dec(0).length;
    const values = new Float32Array(n * chCount);
    for (let i = 0; i < n; i++) {
      const s = dec(i);
      if (components) {
        for (let k = 0; k < chCount; k++) values[i * chCount + k] = s[components[k]];
      } else {
        for (let k = 0; k < chCount; k++) values[i * chCount + k] = s[k];
      }
    }
    out[name] = { texture: name === 'ao' ? 'aoDenoise' : tex.name, format: td.format, width: rw, height: rh, channels: chCount, values };
  }
  const metaAfter = frameMeta(engine);
  if (metaAfter.frame !== metaBefore.frame || metaAfter.simTick !== metaBefore.simTick) {
    throw new RpcError('state', 'Single-frame AOV capture unexpectedly advanced frame or simulation tick');
  }
  return { ok: true, alias, meta: metaAfter, channels: out, missing };
}
