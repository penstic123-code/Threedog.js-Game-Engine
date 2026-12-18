// Page side of the picture check (probe.mjs says how these files run): the tools every probe uses, and the values the hints quote.

/** c, what every probe reads: the engine's parts, grab() and its helpers. c.raw holds the last grab's bytes */
export function probeTools(e, [W, H], hot) {
  const R = e.renderer, c = { e, R, scene: e.scene, cam: e.camera, T: globalThis.__threedogThree, W, H, raw: null };
  const nativeRead = typeof document === 'undefined' && typeof R.readPixels === 'function';
  let c2, g;
  if (!nativeRead) { c2 = document.createElement('canvas'); c2.width = W; c2.height = H; g = c2.getContext('2d', { willReadFrequently: true }); }
  const lumaOf = d => { const L = new Float32Array(d.length / 4); for (let i = 0; i < L.length; i++) L[i] = (0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]) / 255; return L; };
  const sampleNative = (sx, sy, sw, sh, dw, dh) => {
    const px = R.readPixels(), fw = R.domElement.width || R.domElement.clientWidth || sw, fh = R.domElement.height || R.domElement.clientHeight || sh;
    const out = new Uint8Array(dw * dh * 4);
    for (let y = 0; y < dh; y++) {
      const py = Math.min(fh - 1, sy + ((y * sh / dh) | 0));
      for (let x = 0; x < dw; x++) {
        const si = (py * fw + Math.min(fw - 1, sx + ((x * sw / dw) | 0))) * 4, di = (y * dw + x) * 4;
        out[di] = px[si]; out[di + 1] = px[si + 1]; out[di + 2] = px[si + 2]; out[di + 3] = px[si + 3];
      }
    }
    return out;
  };
  const grab = (hooks = false) => {
    e._tools.render(0, hooks);
    if (nativeRead) return lumaOf(c.raw = sampleNative(0, 0, R.domElement.width || W, R.domElement.height || H, W, H));
    g.drawImage(R.domElement, 0, 0, W, H); return lumaOf(c.raw = g.getImageData(0, 0, W, H).data);
  };
  // near-white pixels of the last grab (HOT in numbers.mjs, passed in: this runs in the page)
  const clipped = L => { const m = new Uint8Array(L.length); for (let i = 0; i < L.length; i++) m[i] = Math.max(c.raw[i * 4], c.raw[i * 4 + 1], c.raw[i * 4 + 2]) >= hot.channel && L[i] >= hot.luma ? 1 : 0; return m; };
  const mean = L => { let s = 0; for (const v of L) s += v; return s / L.length; };
  return Object.assign(c, { lumaOf, grab, sampleNative: nativeRead ? sampleNative : null, clipped, mean });
}

/** The lights the hints talk about and the values they quote: c.pic, key, sun, hemi, mine, params, and c.out, the result */
export function probeSettings(c) {
  const { e, R, scene } = c;
  // describe().picture is what three.js holds now, whoever wrote it: every value below goes by its three.js name
  const desc = e.describe?.({ only: ['picture', 'render', 'owned', 'time'] }), pic = desc?.picture ?? {}, fo = desc?.owned?.['shadow.follow'];
  // the key and fill lights: the engine's sun when it is in the scene, else the game's own strongest DirectionalLight; the game's strongest HemisphereLight
  // (the engine's own fill is its ambient map, params.env). Why: with createEngine({ lights: false }) the engine sun still exists outside the scene, and the hints
  // named its values for a picture the game lights itself
  const inScene = o => { for (let p = o; p; p = p.parent) if (p === scene) return true; return false; };
  // the engine's extra cascade lights copy the light they serve: never a key of their own (csm.light is that light, csm.lights holds it and the copies)
  const copies = new Set((e.gfx.shadows?.csm?.lights ?? []).filter(l => l !== e.gfx.shadows.csm.light));
  const pickLight = (eng, is) => {
    if (eng && eng.visible && inScene(eng)) return { light: eng, engine: true };
    let best = null; scene.traverse(o => { if (is(o) && o.visible && !copies.has(o) && (!best || o.intensity > best.intensity)) best = o; });
    return best && { light: best, engine: false };
  };
  const key = pickLight(e.gfx.lights?.sun, o => o.isDirectionalLight), fill = pickLight(null, o => o.isHemisphereLight);
  const sun = key?.light, hemi = fill?.light, csm = e.gfx.shadows?.csm;
  // the cascade lights are the engine's, not the game's (lightsInReach skips them). Only the sun is ever turned off: on WebGL the extra cascades copy its
  // intensity in every render (render/cascades.tsl.js frame()), and on WebGPU the cascade lights are shadow-only copies, so turning them off left the sun lighting
  const cascadeLights = csm?.light && csm.light === sun && Array.isArray(csm.lights) ? csm.lights : [];
  const lightName = k => (k.engine ? 'engine.gfx.lights.sun' : `${k.light.type} '${k.light.name || k.light.uuid.slice(0, 8)}'`);
  const lightParam = k => ({ name: `${lightName(k)} intensity`, value: k.light.intensity });
  let ambient = 0; scene.traverse(o => { if (o.isAmbientLight && o.visible) ambient += o.intensity; });
  const shadowParam = (what, value) => (sun ? { name: `${lightName(key)} shadow.${what}`, value } : null);
  const params = {
    exposure: { name: 'renderer.toneMappingExposure', value: pic.exposure ?? R.toneMappingExposure }, toneMapping: pic.toneMapping ? { name: 'renderer.toneMapping', value: pic.toneMapping } : null,
    sun: key ? lightParam(key) : null, hemi: fill ? lightParam(fill) : null,
    env: pic.environment?.present ? { name: 'scene.environmentIntensity', value: pic.environment.intensity } : null,
    ambient: ambient ? { name: 'AmbientLight intensity (sum)', value: ambient } : null,
    // a cascaded sun's bias is what its nearest cascade's map carries (the engine writes it from meters each frame), set through the cascades handle, not by writing sun.shadow.bias
    bias: cascadeLights[0] ? { name: "engine.gfx.shadows cascades handle bias: { depth } (meters at the nearest cascade)", value: -cascadeLights[0].shadow.bias * (cascadeLights[0].shadow.camera.far - cascadeLights[0].shadow.camera.near) } : shadowParam('bias', sun?.shadow.bias), normalBias: shadowParam('normalBias', sun?.shadow.normalBias),
    extent: sun?.shadow.camera.isOrthographicCamera ? { name: `${lightName(key)} shadow camera half width`, value: (sun.shadow.camera.right - sun.shadow.camera.left) / 2 } : null,
    mapSize: shadowParam('mapSize', sun?.shadow.mapSize.x),
    follow: fo ? { name: 'shadow box follow', value: fo.writer === 'engine' ? 'on' : 'off' } : null,
    shadowIntensity: shadowParam('intensity', sun?.shadow.intensity),
    fog: fogLever(e, scene) ? { name: scene.fog ? 'scene.fog' : 'engine.gfx.fog', value: fogLever(e, scene).setting } : null,
    post: desc?.render?.post?.length ? { name: 'engine.gfx.post', value: desc.render.post.filter(x => x.on).map(x => x.name).join(' ') } : null,
  };
  for (const k in params) if (!params[k]) delete params[k];
  Object.assign(c, { pic, key, sun, hemi, params, cascadeLights, mine: new Set([sun, ...cascadeLights, hemi].filter(Boolean)) });
  // the engine's combination checks (core/inspect/pictureChecks.js), read here so shot prints the same sentences describe does
  c.out = { params, isDay: desc?.time?.isDay ?? null, shadows: null, time: null, lights: [], checks: desc?.render?.checks ?? [] };
}
