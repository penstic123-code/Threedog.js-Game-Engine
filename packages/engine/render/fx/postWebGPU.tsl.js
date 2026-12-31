// Post chain on WebGPURenderer (RenderPipeline); render/PostFX.js holds the list and calls the exported functions here with itself as `post`.
// The chain is one node graph: scenePass = pass(scene, camera, { samples }) -> each hdr effect's node() -> renderOutput() (tone mapping + output
// color space, placed by hand: outputColorTransform = false) -> resolve (the engine's fxaa, upscale) -> ldr -> final. Neighbouring effects are just nested
// node calls, so three compiles them into one fullscreen pass.
// Render resolution: the scene pass draws the drawing buffer times s (post.sceneScale, core/scene/pixelRatio.js). Everything up to the upscale point is at that
// size: the point is the temporal antialias effect when one is on (TAAU upscales there), else the resolve slot's upscale. That definition does not move with s,
// so a stage's textures follow s (display.texture registers them) whether s is 1 now or not, and only crossing 1 rebuilds anything.
// Only three/webgpu, three/tsl and three's TSL display nodes are imported: this file must never pull EffectComposer or other WebGL code.
import { RenderPipeline, UnsignedByteType, NodeMaterial, DoubleSide } from 'three/webgpu';
import * as TSL from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { sharpen } from 'three/addons/tsl/display/SharpenNode.js';
import { fsr1 } from 'three/addons/tsl/display/FSR1Node.js';
import { taau } from 'three/addons/tsl/display/TAAUNode.js';
import { coded, codedError } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
import { indirectAO, extraPass } from '../aoCore.js';
import { restorePostEffects } from '../postSwap.js';
import { OUTPUT_TWICE } from '../postRuns.js';
import './compareLevel.tsl.js';   // a side effect on three's WGSL builder: a shadow compare inside a loop (pcss) must compile under FXC (the file says why)
import { MSAA_SAMPLES, borrowRenderer } from '../backend.js';
import { setFramePass, registerGuide, retirePass } from '../passCompile.js';
import * as FX from './library.tsl.js';
import { nameNodeBuild, lostStatements } from './nodeErrors.tsl.js';

const { pass, renderOutput, uniform, screenUV, screenSize, mod, convertToTexture, rtt, mrt, output, normalView, diffuseColor, velocity, metalness, roughness, vec2, vec4 } = TSL;

// What PostEffect.needsBuffers can ask of the scene render. Raw, not packed into other encodings: display nodes read them as they are.
// diffuse and metalRough fit in 8-bit targets (rgba8unorm, 4 bytes per sample vs 8 for half-float), halving MRT bandwidth and byte budget
const BUFFERS = { normal: normalView, diffuse: diffuseColor, velocity, metalRough: vec2(metalness, roughness) };
const BYTE_BUFFERS = ['diffuse', 'metalRough'];
// velocity fills only xy of its target: with both asked, metalRough rides in its zw, one target fewer (output + normal + diffuse + velocity fits WebGPU's default ceiling)
const VELOCITY_METAL_ROUGH = vec4(/** @type {any} */ (velocity), BUFFERS.metalRough);   // three types the velocity node as no vec2
const NO_ROOM = Object.freeze({ attachments: Infinity, bytes: Infinity });

/** Resolve static or param-dependent needsBuffers on an effect handle */
const buffersOf = (e, external = false, params = e.params) => {
  const b = e._def.needsBuffers;
  const names = (typeof b === 'function' ? b(params) : b) ?? [];
  if (!Array.isArray(names) || names.some(name => !POST_BUFFER_NAMES.includes(name)))
    throw codedError(external ? 'native-post-conflict' : 'post-effect',
      `post effect '${e.name}': invalid needsBuffers (${String(names)}). Expected an array of ${POST_BUFFER_NAMES.join(', ')}.`);
  return names;
};

/** How many scene targets and per-pixel bytes the device takes (output/normal/velocity = 8 B, BYTE_BUFFERS = 4 B); Infinity before the device exists */
function roomOf(r) {
  const be = r.backend, l = be?.device?.limits, gl = be?.gl; if (!l && !gl) return NO_ROOM;
  // read once per backend: render() asks every frame, and a GL query there would be a sync call each frame
  if (!rooms.has(be)) rooms.set(be, Object.freeze(l
    ? { attachments: l.maxColorAttachments, bytes: l.maxColorAttachmentBytesPerSample }
    : { attachments: gl.getParameter(gl.MAX_DRAW_BUFFERS), bytes: Infinity }));
  return rooms.get(be);
}
const rooms = new WeakMap();

/** Which uniform a param value makes: 'number' (numbers, booleans as 0 / 1), a color or vector kind, or null: anything else rebuilds the chain when it changes */
const kindOf = v => (typeof v === 'number' || typeof v === 'boolean' ? 'number' : v?.isColor ? 'color' : v?.isVector2 ? 'vec2' : v?.isVector3 ? 'vec3' : v?.isVector4 ? 'vec4' : null);
/** Live uniform for a param value, or null when it has no live kind */
function liveUniform(v) {
  const kind = kindOf(v);
  return kind === null ? null : uniform(kind === 'number' ? +v : v.clone());
}
/** Can this uniform take the value as a plain write? A color uniform also takes what Color.set takes (0xffcc66, 'red'). A number uniform never takes a color: its type is fixed in the graph */
const fits = (u, v) => !!u && (kindOf(u.value) === kindOf(v) ? kindOf(v) !== null : kindOf(u.value) === 'color' && (typeof v === 'number' || typeof v === 'string'));
function writeUniform(u, v) {
  if (u.value?.isColor) u.value.set(v);
  else if (typeof u.value === 'number') u.value = +v;
  else u.value.copy(v);
}
function snapshotUniformValue(v) {
  return typeof v === 'number' ? v : v.clone();
}
function cloneUniformMap(prevU, nextParams) {
  const nextU = {};
  for (const [k, v] of Object.entries(nextParams)) {
    const prev = prevU?.[k];
    if (prev && fits(prev, v)) {
      if (prev.value?.isColor) nextU[k] = uniform(prev.value.clone().set(v));
      else if (typeof prev.value === 'number') nextU[k] = uniform(+v);
      else nextU[k] = uniform(v.clone());
    } else {
      const u = liveUniform(v);
      if (u) nextU[k] = u;
    }
  }
  return nextU;
}
/** The effect's uniform nodes by param name, made once per effect and kept across chain rebuilds (so set() keeps working on the same nodes) */
function uniformsOf(h) {
  if (!h._u) { h._u = {}; for (const [k, v] of Object.entries(h.params)) { const u = liveUniform(v); if (u) h._u[k] = u; } }
  return h._u;
}

/**
 * Pure read-only classifier for a param patch: evaluates candidate needsBuffers without mutating h.params or h._u.
 * Returns 'uniform' (live uniform write), 'graph' (effect node rebuild, same scene buffers), or 'layout' (scene attachment change).
 */
function planParamChange(h, patch) {
  const nextParams = { ...h.params, ...patch };
  const hasFn = typeof h._def.needsBuffers === 'function';
  const nextBufKey = hasFn ? buffersOf(h, false, nextParams).join(',') : (h._bufKey ?? '');
  if (hasFn && nextBufKey !== (h._bufKey ?? '')) return { kind: 'layout', nextParams, nextBufKey };
  const uniformOnly = Object.entries(patch).every(([k, v]) => fits(h._u?.[k], v) && !h._read?.has(k));
  return { kind: uniformOnly ? 'uniform' : 'graph', nextParams, nextBufKey };
}

/**
 * ctx.params for node(): the effect's live params, noting which keys are read while the node is built. Such a key went into the graph
 * as a plain number, so set() of it rebuilds (WebGL rebuilds an effect without update() the same way); keys read only through ctx.p stay
 * uniform writes. A read after the build (an onRenderUpdate callback, outline's color) sees the current value each time and is not noted.
 */
function paramsOf(h) {
  return h._paramsProxy ??= new Proxy(h.params, { get(t, k) { if (h._building && typeof k === 'string') h._read.add(k); return t[k]; } });
}

/**
 * Display nodes handed to effects as ctx.display, each call recorded so the effect's nodes are disposed when the chain is rebuilt.
 * Why handed in and not imported by the effect: the main entry of @threedog/post-effects is also loaded by WebGL games; importing three/webgpu there would grow their bundles.
 */
function displayFor(made, scenePass, scene, camera, post = null) {
  const rec = f => (...a) => { const n = f(...a); made.push(n); return n; };
  // pass: an extra scene render (outline's normal / mask views); texture: the color so far as a texture, for effects that sample it at other
  // uvs (dof). Both own render targets, so they go through the recorder too; a node that already is a texture comes back as is and is not ours to dispose.
  // post given: this stage is in the render-resolution part, so its texture is drawn at s and follows it (post._followers, left when the stage is disposed);
  // convertToTexture would make it the drawing buffer's size, and the upscaler would read a picture already stretched
  const texture = n => {
    if (!post) { const t = convertToTexture(n); if (t !== n) made.push(t); return t; }
    if (n.isTextureNode || n.isPassNode) return n;
    const t = rtt(n, null, null, { resolutionScale: post.sceneScale });
    post._followers.add(t);
    made.push(t, { dispose: () => post._followers.delete(t) });
    return t;
  };
  // three's fxaa() / sharpen() / denoise() / fsr1() / taau() wrap an input that is not a texture in a render target of their own (convertToTexture) that their dispose()
  // leaves behind, two textures per chain rebuild. owned() makes that target here through texture(), so it is recorded and freed with the chain, and in the render-resolution
  // part of the chain it is drawn at s like every other texture there (an effect calls display.fxaa(input) without caring where in the chain it stands)
  const owned = f => (n, ...a) => rec(f)(texture(n), ...a);
  // post given: a node drawn at a share of the buffer (bloom's mips, an extra scene pass) follows s too, or it would cost what the full buffer costs while the scene is drawn smaller
  // and (the extra pass) not share the scene depth's texels. set(s) is its own scale call; it is let go with its stage
  const follow = (n, set) => {
    if (!post) return n;
    const f = { setResolutionScale: set };
    set(post.sceneScale);
    post._followers.add(f);
    made.push({ dispose: () => post._followers.delete(f) });
    return n;
  };
  return { bloom: (...a) => { const n = rec(bloom)(...a), own = n.getResolutionScale(); return follow(n, s => n.setResolutionScale(own * s)); },
    denoise: owned(denoise), fxaa: owned(fxaa), sharpen: owned(sharpen), fsr1: owned(fsr1), taau: owned(taau), pass: (...a) => { const n = rec((...p) => extraPass(pass, ...p))(...a); return follow(n, s => n.setResolutionScale(s)); }, texture, own: n => { made.push(n); return n; },
    indirectSpecular: (source, guide) => {
      if (guide) made.push(registerGuide(scenePass, guide));
      useLighting(made, scenePass, TSL.builtinIndirectSpecularContext(source));
    },
    indirectAO: strength => aoOnScenePass(made, scenePass, scene, camera, strength, post) };
}

/**
 * Ambient occlusion on the indirect light only (aoCore.js says why): the scene pass draws its materials with the AO context while the effect is built,
 * and without it again once the effect's nodes are disposed (removed, turned off, rebuilt). Returns aoCore's handles (gtao for its radius / resolutionScale).
 */
function aoOnScenePass(made, scenePass, scene, camera, strength, post) {
  // Browser probe volumes can join an existing chain without a pipeline rebuild.
  const a = indirectAO(scene, camera, { tsl: TSL, three: { NodeMaterial, DoubleSide }, pass, gtao: ao, denoise, strength, bentNormals: !!post?.engine?.gfx?.gi });
  made.push(...a.nodes, registerGuide(scenePass, a.prePass));
  // the AO is drawn at the scene pass's pixels: it follows s (aoCore's setScale: prepass and denoised map; GTAO's own getter reads a.scale) and leaves with its stage
  if (post) {
    const f = { setResolutionScale: s => a.setScale(s) };
    a.setScale(post.sceneScale);
    post._followers.add(f);
    made.push({ dispose: () => post._followers.delete(f) });
  }
  useLighting(made, scenePass, a.context);
  return a;
}

// Keep the host's context and the contributions of surviving stages when a rebuild
// rolls back or a stage is removed. Never install a second lighting model on a material.
const passLighting = new WeakMap();
export function useLighting(made, pass, contribution) {
  let state = passLighting.get(pass);
  if (!state || state.node !== pass.contextNode) {
    const base = pass.contextNode;
    if (!base) pass.contextNode = TSL.context({});
    state = { base, node: pass.contextNode, initial: pass.contextNode.value, active: new Map() };
    passLighting.set(pass, state);
  }
  const sync = () => {
    const { base, node, initial, active } = state;
    // A retired graph can release its effects after the host has replaced or disposed the pass.
    if (node !== pass.contextNode || passLighting.get(pass) !== state) return;
    node.value = active.size ? Object.assign({}, initial, ...active.values()) : initial;
    if (!active.size) {
      if (!base) pass.contextNode = null;
      passLighting.delete(pass);
    }
    pass.needsUpdate = true;
  };
  state.active.set(contribution, contribution.getFlowContextData());
  sync();
  made.push({ dispose() { if (state.active.delete(contribution)) sync(); } });
}

/** Shared stage build wrapper so both syncChain and external hosts attribute node errors and warn on duplicate renderOutput(). */
function buildEffectNode(e, color, ctxOf, declared) {
  const label = `[threedog] post effect '${e.name}'`;
  return nameNodeBuild(lostStatements(label, () => {
    const made = [];
    e._impl = { nodes: made, dispose(final = false) {
      // Cleanup is irreversible. A faulty owner must not undo a committed graph or mask a build failure.
      for (const n of made.splice(0)) {
        try { if (n.isPassNode) retirePass(n, final); else n.dispose?.(final); }
        catch (error) {
          // A cleanup warning must not count as a failed draw in the host's failure streak.
          warnOnce(coded('post-effect', label + ': dispose failed, check display.own() cleanup: ' + String(error)), 'post-dispose:' + e.name);
        }
      }
    } };
    e._read = new Set(); e._building = true;
    try {
      const ctx = ctxOf(e, made);
      const read = ctx.buffer;
      ctx.buffer = name => {
        if (!POST_BUFFER_NAMES.includes(name)) throw codedError('post-effect',
          `${label}: unknown buffer '${name}'. Use ${POST_BUFFER_NAMES.join(', ')} or ctx.scenePass.getLinearDepthNode() for depth.`);
        if (!declared.includes(name)) throw codedError('post-effect',
          `${label}: buffer('${name}') requires needsBuffers: ${JSON.stringify([...declared, name])} on this effect.`);
        return read(name);
      };
      attachViewSampling(ctx, () => ctx.display.texture(color));
      const out = e._def.node(color, ctx);
      // a node that calls renderOutput() itself is tone mapped a second time by the engine's own output stage: said once, never guessed away
      if (e.slot !== 'tone' && out?.traverse) {
        const had = new Set(); color.traverse(x => x.isRenderOutputNode && had.add(x));
        let again = false; out.traverse(x => { if (x.isRenderOutputNode && !had.has(x)) again = true; });
        if (again) warnOnce(OUTPUT_TWICE(e.name));
      }
      // Self-heal vec3 / float returns from custom post effects (e.g. lut3d() or color.rgb.mul(...)):
      // render targets expect vec4, so promote smoothly using the incoming alpha while printing a one-line hint.
      if (out && typeof out === 'object' && out.isNode && !out.isTextureNode && !out.isPassNode && !out.isRenderOutputNode) {
        // Keep the expression in the graph for traversal, ownership and diagnostics.
        return TSL.Fn(([value], builder) => {
          const t = value.getNodeType?.(builder);
          if (t === 'vec3') {
            warnOnce(`[threedog] post effect '${e.name}': node() returned vec3; auto-wrapping as vec4(out, input.a). Return vec4(..., input.a) directly to silence this note.`, `post-vec3:${e.name}`);
            return vec4(value, color.a);
          }
          if (t === 'float') {
            warnOnce(`[threedog] post effect '${e.name}': node() returned float; auto-wrapping as vec4(vec3(out), input.a).`, `post-float:${e.name}`);
            return vec4(value, value, value, color.a);
          }
          return value;
        })(out);
      }
      return out;
    } finally { e._building = false; }
  }), label, color);
}

const SCENE = 'scene render', OUTPUT = 'output (tone mapping)';   // the engine's own stages in P.stages and post.order

/**
 * Apply a pre-planned param change without mutating old objects when a rebuild is required.
 * Uniform-only changes validate and write in place with full batch rollback on throw; graph/layout changes stage independent candidate
 * params/uniforms and defer retiring the previous impl until the caller commits the rebuilt chain.
 */
export function stageParamChange(post, h, patch) {
  const plan = planParamChange(h, patch);
  if (plan.kind === 'uniform') {
    const entries = Object.entries(patch);
    const saved = entries.map(([k]) => [k, snapshotUniformValue(h._u[k].value)]);
    try {
      for (const [k, v] of entries) writeUniform(h._u[k], v);
    } catch (err) {
      for (const [k, prev] of saved) writeUniform(h._u[k], prev);
      throw err;
    }
    Object.assign(h.params, patch);
    h._swaps = undefined;
    return { rebuild: false, kind: plan.kind };
  }
  const nextU = cloneUniformMap(h._u, plan.nextParams);
  if (!h.enabled || !post._own.on) {
    h.params = plan.nextParams;
    h._u = nextU;
    h._paramsProxy = null;
    h._swaps = undefined;
    return { rebuild: false, kind: plan.kind };
  }
  const prev = {
    params: h.params,
    u: h._u,
    proxy: h._paramsProxy,
    impl: h._impl,
    read: h._read,
    bufKey: h._bufKey,
    swaps: h._swaps,
    pipeKey: post._pipe?.key,
  };
  h.params = plan.nextParams;
  h._u = nextU;
  h._paramsProxy = null;
  h._impl = null;
  h._swaps = undefined;
  if (post._pipe) post._pipe.key = null;
  return {
    rebuild: true,
    kind: plan.kind,
    commit() {
      if (prev.impl && prev.impl !== h._impl) prev.impl.dispose?.(false);
    },
    rollback() {
      if (h._impl && h._impl !== prev.impl) h._impl.dispose?.(false);
      h.params = prev.params;
      h._u = prev.u;
      h._paramsProxy = prev.proxy;
      h._impl = prev.impl;
      h._read = prev.read;
      h._bufKey = prev.bufKey;
      h._swaps = prev.swaps;
      if (post._pipe) post._pipe.key = prev.pipeKey;
    },
  };
}
export const chainSamples = post => (post.active ? post._pipe?.samples ?? (post._msaa ? MSAA_SAMPLES : 0) : post.engine.renderer.samples);
export function syncChain(post) {
  const { renderer, scene, camera } = post.engine;
  const on = post._sorted().filter(e => e.enabled);
  // nothing on: the frame goes straight to the canvas, so the scene pass's color, depth and MSAA targets are freed now, not at engine.dispose
  // (the next effect builds a new pipeline) (GPT review l2-render 6)
  if (!on.length) {
    retireAll(post);
    disposeChain(post);
    return;
  }
  // the union over the effects that are on, in one fixed order: one setMRT for all of them, and none at all (no extra targets) when nobody asks
  const { buffers, requests } = planBuffers(on);
  const packed = buffers.includes('velocity') && buffers.includes('metalRough'), room = roomOf(renderer);
  const targets = Object.fromEntries(buffers.filter(b => !(packed && b === 'metalRough')).map(b => [b, packed && b === 'velocity' ? VELOCITY_METAL_ROUGH : BUFFERS[b]]));
  const targetNames = Object.keys(targets);
  // over the device's limit three's pipeline validation fails naming no effect; checked before anything is torn down, so add() rolls back cleanly
  const n = 1 + targetNames.length;
  const bytes = 8 + targetNames.reduce((sum, b) => sum + (BYTE_BUFFERS.includes(b) ? 4 : 8), 0);
  if (n > room.attachments || bytes > room.bytes) {
    const needBytes = Number.isFinite(room.bytes) ? bytes : n * 8;
    const maxBytes = Number.isFinite(room.bytes) ? room.bytes : room.attachments * 8;
    throw codedError('post-effect', `[threedog] post effects ${on.filter(e => requests.get(e).length).map(e => `${e.name} (${requests.get(e).join(', ')})`).join(', ')} ` +
      `need ${n} scene targets (${needBytes} bytes per pixel), this device takes ${room.attachments} (${maxBytes} bytes): turn off the one that matters least`);
  }
  // velocity means a temporal resolve follows: it is the antialiasing, and MSAA under it would only cost
  const samples = post._msaa && !buffers.includes('velocity') ? MSAA_SAMPLES : 0;
  // An upscale reader depends on the mode captured by its own build.
  const up = post.sceneScale < 1 ? post._upscaleHow() : null;
  const key = `${samples}|${buffers}|${room.attachments}:${room.bytes}|${up}|${on.map(e => e.name).join(',')}`;
  if (post._pipe?.key === key && post._pipe.camera === camera && post._pipe.scene === scene) return;
  let P = post._pipe;
  if (!P) P = post._pipe = { pipeline: new RenderPipeline(renderer), scenePass: null, samples: -1, buffers: '', key: null, order: [] };
  const prevPass = P.scenePass, prevSamples = P.samples, prevBuffers = P.buffers, prevCamera = P.camera, prevScene = P.scene, prevRoom = P.room, prevPacked = P.packed, prevKey = P.key;
  const needNewPass = P.samples !== samples || P.buffers !== `${buffers}` || P.camera !== camera || P.scene !== scene;
  let nextPass = prevPass;
  if (needNewPass) {
    nextPass = pass(scene, camera, { samples });
    nextPass.setResolutionScale(post.sceneScale);
    if (buffers.length) nextPass.setMRT(mrt({ output, ...targets }));
    for (const b of targetNames) if (BYTE_BUFFERS.includes(b)) nextPass.getTexture(b).type = UnsignedByteType;
  }
  const size = post._size();
  const effectTime = mod(post.engine.gfx.uniforms.uTime, 64);
  const slot = s => on.filter(e => e.slot === s);
  // the chain as stages: an effect handle, or the engine's own 'scene render' / 'output (tone mapping)' (a game's tone stage replaces renderOutput)
  const want = [slot('scene')[0] ?? SCENE, ...slot('hdr'), slot('tone')[0] ?? OUTPUT, ...slot('resolve'), ...slot('ldr'), ...slot('final')];
  // the upscale point (file head): the temporal antialias effect's stage, else the resolve slot. Stages up to it draw their textures at s
  const temporal = post._taauEffect(), at = temporal ? want.indexOf(temporal) : -1;
  const low = new Set(want.filter((w, i) => typeof w !== 'string' && (at >= 0 ? i <= at : w.slot !== 'ldr' && w.slot !== 'final')));
  const ctxOf = (e, made, impl = e._impl) => ({ engine: post.engine, scene, camera, width: size.x, height: size.y, params: paramsOf(e), scenePass: nextPass,
    get upscaled() { impl.upscaled = up; return up; },
    buffer: b => (b === 'metalRough' && packed ? nextPass.getTextureNode('velocity').zw : buffers.includes(b) ? nextPass.getTextureNode(b) : null), tsl: TSL, fx: FX, time: effectTime, display: displayFor(made, nextPass, scene, camera, low.has(e) ? post : null), p: uniformsOf(e), borrowRenderer });
  const run = (e, color) => buildEffectNode(e, color, ctxOf, requests.get(e));
  // Why stages are kept: an effect's input is the node before it, so only what follows the first changed stage has to be rebuilt. Toggling a
  // cheap final effect left voxel GI re-voxelising and TRAA / reflections losing their history (GPT review l2-render 5). A stage is the same when
  // it is the same effect at the same place and still holds the nodes it was built with (set() of a baked-in param or freeImpl dropped them)
  const pending = [];
  const prevStages = P.stages ?? [];
  const stages = retainStages(post, on, want, needNewPass ? [] : prevStages, pending, up);
  const k = stages.length;
  let color = k ? stages[k - 1].out : nextPass.getTextureNode();
  try {
    for (const w of want.slice(k)) {
      if (w === OUTPUT) color = renderOutput(color);
      else if (w !== SCENE) color = run(w, color);
      stages.push({ e: w, impl: typeof w === 'string' ? null : w._impl, out: color });
    }
  } catch (error) {
    restorePostEffects(pending);
    if (needNewPass && nextPass && nextPass !== prevPass) retirePass(nextPass);
    P.scenePass = prevPass; P.samples = prevSamples; P.buffers = prevBuffers; P.camera = prevCamera; P.scene = prevScene;
    P.room = prevRoom; P.packed = prevPacked; P.stages = prevStages; P.key = prevKey;
    throw error;
  }
  if (needNewPass) {
    retirePass(prevPass);
    post.engine.gfx.forgetCompiled();
    P.scenePass = nextPass; P.samples = samples; P.buffers = `${buffers}`; P.camera = camera; P.scene = scene;
    setFramePass(renderer, P.scenePass);
  }
  for (const e of on) e._bufKey = requests.get(e).join(',');
  P.room = room; P.packed = packed;
  retireStages(post, pending);
  P.stages = stages;
  const order = stages.map(s => (typeof s.e === 'string' ? s.e : s.e.name));
  P.pipeline.outputColorTransform = false;
  P.pipeline.outputNode = color; P.pipeline.needsUpdate = true;
  P.output = color; P.order = order; P.key = key;
}

function retireStages(post, pending) {
  if (Array.isArray(post._stagingRetire)) post._stagingRetire.push(...pending);
  else for (const { impl, final } of pending) impl?.dispose?.(final);
}

function retireAll(post) {
  const pending = [];
  for (const e of post._list) if (e._impl) {
    pending.push({ e, impl: e._impl, read: e._read, bufKey: e._bufKey, final: true });
    e._impl = null;
  }
  retireStages(post, pending);
}

// Only the unchanged prefix can keep its input nodes and temporal resources.
function retainStages(post, on, want, was, pending, up = null) {
  let k = 0;
  while (k < want.length && k < was.length && was[k].e === want[k]) {
    const { e, impl } = was[k];
    if (typeof e !== 'string' && e._impl !== impl) break;
    if (impl?.upscaled !== undefined && impl.upscaled !== up) break;
    k++;
  }
  const stages = was.slice(0, k);
  const kept = new Set(stages.map(s => s.e)), onSet = new Set(on);
  for (const e of post._list) if (!kept.has(e)) {
    const final = !onSet.has(e);
    pending.push({ e, impl: e._impl, read: e._read, bufKey: e._bufKey, final });
    e._impl = null;
  }
  return stages;
}
const POST_BUFFER_NAMES = Object.keys(BUFFERS);

// One snapshot per graph plan. The layout is shared, permission to read it belongs to each effect.
function planBuffers(on, external = false, allowBuffers = true) {
  const requests = new Map();
  for (const e of on) {
    const label = `post effect '${e.name}'`;
    if (external && e.slot === 'scene') throw codedError('native-post-conflict',
      `${label}: Quality owns slot 'scene'. Use quality.sceneColor before exposure and upscaling, or slot 'hdr' afterwards.`);
    const names = buffersOf(e, external);
    if (names.length && !allowBuffers) throw codedError('native-post-conflict',
      `${label}: needsBuffers (${names.join(', ')}) disabled. Set quality.postBuffers: true to keep the managed pipeline.`);
    requests.set(e, [...names]);
  }
  const buffers = POST_BUFFER_NAMES.filter(b => on.some(e => requests.get(e).includes(b)));
  return { requests, buffers };
}
/**
 * Host boundary. Effects and private handles stay in core. Snapshot one ordered
 * list for both attachment allocation and graph compilation.
 * @param {any} post
 * @param {string[]} roles stages already rendered by the host
 */
export function externalPost(post, roles) {
  const driven = h => roles.includes(h._def.about?.acts);
  return {
    attach: driver => post._attachDriver(driver),
    detach: () => post._detachPipeline(),
    refresh: () => post._sync(),
    held: () => !post._own.on,
    plan(allowBuffers) {
      const effects = post._sorted().filter(h => h.enabled && !driven(h));
      const { buffers, requests } = planBuffers(effects, true, allowBuffers);
      return {
        buffers, samples: post._msaa ? MSAA_SAMPLES : 0,
        build: (base, ctx) => buildExternalChain(post, base, { ...ctx, allowBuffers }, requests),
      };
    },
  };
}

/**
 * Build PostFX hdr / tone / ldr / final stages onto an external pipeline's linear baseNode (used by native Quality).
 * @param {any} post @param {any} baseNode @param {{ scenePass: any, scene: any, camera: any, driven?: (e: any) => boolean, allowBuffers?: boolean, buffer?: ((name: string) => any) | null }} ctx
 * @param {Map<any, string[]>} [planned] already validated effects
 * @returns {{ outputNode: any, hdrNode: any, stages: any[] } | null}
 */
export function buildExternalChain(post, baseNode, { scenePass, scene, camera, driven = () => false, allowBuffers = false, buffer = null }, planned) {
  const on = planned ? [...planned.keys()] : post._sorted().filter(e => e.enabled && !driven(e));
  if (!on.length) {
    retireAll(post);
    return null;
  }
  const requests = planned ?? planBuffers(on, true, allowBuffers).requests;
  const size = post._size(), effectTime = mod(post.engine.gfx.uniforms.uTime, 64);
  // native: the host's upscaler owns the resolution, s stays 1 and nothing follows it
  const ctxOf = (e, made) => ({ engine: post.engine, scene, camera, width: size.x, height: size.y, params: paramsOf(e), scenePass, upscaled: null,
    buffer: b => (buffer ? buffer(b) : null), tsl: TSL, fx: FX, time: effectTime, display: displayFor(made, scenePass, scene, camera), p: uniformsOf(e), borrowRenderer });
  const slot = s => on.filter(e => e.slot === s);
  const want = [...slot('hdr'), slot('tone')[0] ?? OUTPUT, ...slot('resolve'), ...slot('ldr'), ...slot('final')];
  const was = post._pipe?.stages ?? [], prev = was[0]?.source;
  const width = size.x, height = size.y;
  const source = { baseNode, scenePass, scene, camera, width, height };
  const same = prev && Object.keys(source).every(key => prev[key] === source[key]);
  // External hosts may reject a scene swap. Retain the old graph until every node accepts the replacement.
  const pending = [];
  const stages = retainStages(post, on, want, same ? was : [], pending);
  let color = stages.at(-1)?.out ?? baseNode;
  try {
    for (const w of want.slice(stages.length)) {
      if (w === OUTPUT) color = renderOutput(color);
      else {
        w._bufKey = requests.get(w).join(',');
        color = buildEffectNode(w, color, ctxOf, requests.get(w));
      }
      stages.push({ e: w, impl: typeof w === 'string' ? null : w._impl, out: color });
    }
  } catch (error) {
    restorePostEffects(pending);
    throw error;
  }
  retireStages(post, pending);
  stages[0].source = source;
  const outputIndex = want.indexOf(OUTPUT);
  const hdrNode = outputIndex > 0 ? stages[outputIndex - 1].out : baseNode;
  return { outputNode: color, hdrNode, stages };
}
/**
 * The effect whose own pass draws with this material, or null: a display node keeps its fullscreen materials as plain fields (three's GTAO, bloom,
 * godrays, SSR ...). Stages in chain order, each read through the node it handed back: an effect's output contains the stages before it, so the
 * first stage that has the material owns it. An effect that is only an expression is compiled into the next pass with its neighbors and owns none.
 */
export function chainOwner(post, id) {
  const is = m => m?.isMaterial && m.id === id, has = n => Object.values(n).some(v => (Array.isArray(v) ? v.some(is) : is(v)));
  for (const s of post._pipe?.stages ?? []) {
    if (typeof s.e === 'string') continue;
    let found = !!s.impl?.nodes.some(has);
    if (!found) s.out?.traverse?.(n => { found ||= has(n); });
    if (found) return s.e;
  }
  return null;
}
export function disposeChain(post) {
  if (post._pipeOut) { post._pipeOut.scenePass.dispose(); post._pipeOut.pipeline.dispose(); post._pipeOut = null; }
  const P = post._pipe;
  if (!P) return;
  retirePass(P.scenePass); P.pipeline.dispose(); post._pipe = null;
  setFramePass(post.engine.renderer, null);
}
// target: the pipeline's last quad draws into the renderer's current target (pass() nodes put it back after their own renders)
export function renderChain(post, dt, target = null) {
  // a chain built before start() had no device to check against: the first frame after it rebuilds once and checks (sync's key holds the room)
  if (!post._pipe || post._pipe.room !== roomOf(post.engine.renderer)) post._sync();
  try { onTarget(post.engine.renderer, target, () => post._pipe.pipeline.render()); }
  finally { post.engine.gfx.occlusion?._sceneDrawn(); }
}
/**
 * Straight to the canvas. No tone-mapped background quad is needed: with tone mapping or an sRGB output, WebGPURenderer draws the scene (clear included) into its own
 * half-float frame-buffer target and tone-maps the whole image in one output pass, so a clear is tone-mapped like every mesh
 * (tests/specs/post-webgpu.mjs: Color, HDR Color and clear-color backgrounds equal WebGL's to the pixel). An sRGB texture background is
 * tone-mapped here too (tests/specs/engine-webgpu.mjs colorSpots).
 * MSAA: the renderer's own samples (made with the default antialias), so an effect-free frame needs no pipeline; a runtime switch away from
 * them runs the pipeline with pass() samples (PostFX active).
 */
export function drawDirect(post, target = null) {
  const { renderer, scene, camera } = post.engine;
  if (!target) {
    try { renderer.render(scene, camera); }
    finally { post.engine.gfx.occlusion?._sceneDrawn(); }
    if (post._pipeOut && ++post._pipeOutIdle >= 120) {
      post._pipeOut.scenePass.dispose(); post._pipeOut.pipeline.dispose(); post._pipeOut = null; post._pipeOutIdle = 0;
    }
    return;
  }
  post._pipeOutIdle = 0;
  // a target gets the canvas's pixels too (tone mapped, output color space): three's plain draw into a target is linear. A small pipeline, scene pass -> renderOutput,
  // kept for the next call (a minimap asks every frame) and freed with the chain
  let O = post._pipeOut;
  if (!O || O.camera !== camera || O.scene !== scene) {   // engine.scene / engine.camera can be replaced: the pass node holds the ones it was made with
    O?.scenePass.dispose(); O?.pipeline.dispose();
    const scenePass = pass(scene, camera, { samples: 0 }), pipeline = new RenderPipeline(renderer);
    pipeline.outputColorTransform = false; pipeline.outputNode = renderOutput(scenePass.getTextureNode());
    O = post._pipeOut = { pipeline, scenePass, camera, scene };
  }
  onTarget(renderer, target, () => O.pipeline.render());
}

/** Run draw with target set (null: as it is, the canvas), the renderer borrowed and given back */
function onTarget(r, target, draw) {
  if (!target) { draw(); return; }
  borrowRenderer(r, () => { r.setRenderTarget(target); draw(); });
}


/** @internal The stage supplies the texture and owns its lifetime. Screen units are live pass pixels.
 * @param {any} ctx @param {() => any} texture */
export function attachViewSampling(ctx, texture) {
  // One managed snapshot per effect, only if another coordinate is read.
  // Offsets use this pass's live viewport, including after resize.
  let source;
  ctx.uv = screenUV;
  ctx.pixelSize = screenSize.reciprocal();
  ctx.sample = uv => (source ??= texture()).sample(uv);
  ctx.sampleOffset = (x, y) => ctx.sample(screenUV.add(vec2(x, y).mul(ctx.pixelSize)));
  // A fullscreen pass has its own camera. Bind the scene lens and pose instead.
  ctx.projectWorld = point => {
    const view = TSL.uniform(ctx.camera.matrixWorldInverse).mul(TSL.vec4(point, 1));
    const clip = TSL.uniform(ctx.camera.projectionMatrix).mul(view);
    const uv = clip.xy.div(clip.w.max(1e-7)).mul(vec2(0.5, -0.5)).add(0.5);
    const depth = view.z.negate();
    const near = TSL.reference('near', 'float', ctx.camera);
    const far = TSL.reference('far', 'float', ctx.camera);
    const onScreen = depth.greaterThanEqual(near).and(depth.lessThanEqual(far))
      .and(uv.x.greaterThanEqual(0)).and(uv.x.lessThanEqual(1))
      .and(uv.y.greaterThanEqual(0)).and(uv.y.lessThanEqual(1));
    return { uv, depth, onScreen };
  };
  return ctx;
}
