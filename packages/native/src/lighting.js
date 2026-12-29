// NativeLighting: which of the scene's lights take which road. It is three's Lighting (mounted as renderer.lighting, like ClusteredLighting),
// and ClusteredLightsNode already does the plain split (shadowless point/spot -> clusters, everything else -> the normal per-light nodes).
// This adds the tier knob on top: only the best `analyticSlots` shadow-casting lights keep their shadow and exact per-light shading;
// the other shadow casters are shaded as clustered lights without a shadow (and, being clustered, never render a shadow map).
// The exact road reads its lights from SLOTS, not from the scene's lights: a slot is a stand-in point / spot light that lives as long as the node and has a fixed id.
// Which real light fills it is copied in every frame (position, colour, cone, shadow settings). three hashes the ids of the per-light lights into every material's shader
// cache key, so scoring lights by the camera's distance and handing a slot to another light costs a few uniform writes instead of recompiling every lit material
// each time the view moves to another room (villa dusk: 17 lights, 22 s of pipeline builds per camera move on medium).
// ReSTIR (restir.js) plugs in at two switches. `restirCompiled` (fixed at prepare, like the ray code): the shaders carry the per-light and clustered roads either way.
// `restir` (runtime, set by the tier): while true, point/spot lights leave both roads and are lit from the reservoirs instead. The clustered road is emptied
// through its light count (the count is a uniform and the lights live in a data texture, so no recompile), the per-light road is skipped by an If on a uniform.
// Except on surfaces ReSTIR never sees (offGBuffer: blended without depth writes, so the pixel's depth and guides stay the surface's behind it): they keep both roads,
// and once such a material has compiled the clustered grid is built under ReSTIR too (opaque materials skip its lights by the same If).
import { NormalBlending } from 'three/src/constants.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { PointLight } from 'three/src/lights/PointLight.js';
import { SpotLight } from 'three/src/lights/SpotLight.js';
import { If, uniform } from 'three/tsl';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import ClusteredLightsNode from 'three/addons/tsl/lighting/ClusteredLightsNode.js';
import { score } from '../../engine/modules/lights/slots.js';

const _p = new Vector3();

/** Whether a material is drawn outside the G-buffer ReSTIR shades: blended (transparent, or transmission) and not writing depth. The scene pass leaves that pixel's depth
 *  and guides to the surface behind (NativeBackend: guide attachments of a pass marked opaqueGuides skip such draws), so ReSTIR lights that surface, never this one. */
export const offGBuffer = m => !!m && (m.transparent === true || m.transmission > 0) && m.depthWrite === false;

// A smooth zero-thickness sheet has no refracted offset. Composite its reflection directly
// over the scene instead of sampling a copy of the noisy, pre-reconstruction color buffer.
// three clamps smooth surfaces to 0.045 in getRoughness. Keep the whole plateau on one path.
export const smoothSheet = m => m.isMeshPhysicalMaterial === true &&
  m.transmission > 0 && !m.transmissionMap && m.thickness === 0 && !m.thicknessMap &&
  m.roughness <= 0.045 && !m.roughnessMap && m.metalness === 0 && !m.metalnessMap &&
  m.blending === NormalBlending && !m.transparent && !m.map && !m.alphaTest;
export const thinSheet = (m, mrt) => mrt?.raySheets === true && smoothSheet(m);

/** How much a light deserves an exact shadow right now: slots.score (the lightPool's choice score) with the light's luminance as its brightness and priority 1. */
const shadowScore = (light, focus, held) => {
  const lum = 0.2126 * light.color.r + 0.7152 * light.color.g + 0.0722 * light.color.b;
  return score(light.intensity * lum, 1, light.distance, _p.setFromMatrixPosition(light.matrixWorld).distanceToSquared(focus), held);
};

/** One exact-shading slot: a stand-in light (fixed id, never in the scene graph) plus the real light it currently shows. `on` is the uniform that skips the slot's shading
 *  and shadow ray while it is empty or the tier allows fewer exact lights than there are slots. */
class Slot {
  constructor(spot) {
    this.light = spot ? new SpotLight() : new PointLight();
    this.light.castShadow = true;
    this.light.matrixAutoUpdate = this.light.matrixWorldAutoUpdate = false;
    if (spot) this.light.target.matrixAutoUpdate = this.light.target.matrixWorldAutoUpdate = false;
    this.on = this.light.userData.slotOn = uniform(0, 'int');
    this.source = null;
    this.mapPending = false;   // the slot's shadow map has not been drawn for its current light yet
  }

  /** Copy the source's light and shadow state into the stand-in. `mapsRead`: the shadow maps are what shadows the pixel now (ray shadows are off on this tier). */
  sync(mapsRead) {
    const p = this.light, s = this.source, ps = p.shadow;
    this.on.value = s ? 1 : 0;
    if (!s) { ps.autoUpdate = false; ps.needsUpdate = false; return; }
    p.color.copy(s.color); p.intensity = s.intensity; p.distance = s.distance; p.decay = s.decay;
    p.matrixWorld.copy(s.matrixWorld);
    const ss = s.shadow;
    ps.camera.layers.mask = ss.camera.layers.mask;
    ps.bias = ss.bias; ps.normalBias = ss.normalBias; ps.radius = ss.radius; ps.blurSamples = ss.blurSamples; ps.intensity = ss.intensity;
    if (!ps.mapSize.equals(ss.mapSize)) ps.mapSize.copy(ss.mapSize);
    if (ps.camera.near !== ss.camera.near || ps.camera.far !== ss.camera.far) { ps.camera.near = ss.camera.near; ps.camera.far = ss.camera.far; ps.camera.updateProjectionMatrix(); }
    if (s.isSpotLight) { p.angle = s.angle; p.penumbra = s.penumbra; ps.focus = ss.focus; ps.aspect = ss.aspect; p.target.matrixWorld.copy(s.target.matrixWorld); }
    // the owner of the real light's shadow settings (Quality, or the game for a static map) writes them on the real light: autoUpdate is read as it is, a one-shot needsUpdate
    // is consumed here (nothing else would clear it: the real light has no shadow node). A freshly given light needs one map draw as soon as maps matter.
    ps.autoUpdate = ss.autoUpdate;
    let draw = ss.needsUpdate; ss.needsUpdate = false;
    if (this.mapPending && mapsRead) { draw = true; this.mapPending = false; }
    if (draw) ps.needsUpdate = true;   // (not assigned false otherwise: a later scene render of the same frame may be the one whose shadow node draws it)
  }
}

class NativeLightsNode extends ClusteredLightsNode {
  constructor(lighting, ...args) {
    super(...args);
    this.nativeLighting = lighting;
    this._emptyClusters = [];
    this.analytic = new Set();   // real shadow-casting lights that keep their shadow this frame (each one shown by a slot)
    this.slots = [];             // Slot[]: a slot's kind never changes (the node class is part of the shader); the list only grows
    this.stats = { analytic: 0, clustered: 0, other: 0 };
  }

  /** Can a stand-in copy this light? three's own clustering predicate (plain point / spot node, no colorNode, no projected map) read as if the light cast no shadow. */
  _isSlotLight(light) {
    return (light.isPointLight || light.isSpotLight) && super._isClusteredLight(Object.create(light, { castShadow: { value: false } }));
  }

  setLights(lights) {
    const nl = this.nativeLighting;
    const cands = [];
    for (const l of lights) if (l.castShadow && this._isSlotLight(l)) cands.push(l);
    // (finishRender() puts the empty pre-render list back each frame: that call keeps the slots, it must not clear what the frame chose)
    if (!lights.length) return super.setLights(lights);
    cands.sort((a, b) => shadowScore(b, nl.focus, this.analytic.has(b)) - shadowScore(a, nl.focus, this.analytic.has(a)));
    this.analytic = new Set(cands.slice(0, nl.analyticSlots));
    this._fillSlots(cands);
    const r = super.setLights(lights);   // the chosen real lights land in materialLights (they cast shadows): below they are swapped for their slots
    const ml = this.materialLights, own = ml.filter(l => !this.analytic.has(l));
    ml.length = 0;
    for (const l of own) ml.push(l);
    for (const sl of this.slots) { sl.sync(!nl.rayShadows); ml.push(sl.light); }
    this.stats = { analytic: this.analytic.size, clustered: this.clusteredLights.length, other: own.length };
    return r;
  }

  /** Give every chosen light a slot of its kind, keeping the one it already had (its shadow map stays valid), and grow the slot list when the scene has more
   *  slot-eligible casters of a kind than slots (min(tier slots, casters): a scene with 3 spot lights compiles 3 spot slots, however far the camera goes). */
  _fillSlots(cands) {
    const cap = this.nativeLighting.maxSlots;
    for (const spot of [false, true]) {
      const have = this.slots.filter(sl => !!sl.light.isSpotLight === spot);
      const want = Math.min(cap, cands.filter(l => !!l.isSpotLight === spot).length);
      for (let i = have.length; i < want; i++) { const sl = new Slot(spot); this.slots.push(sl); have.push(sl); }
      const chosen = [...this.analytic].filter(l => !!l.isSpotLight === spot), held = new Set();
      for (const sl of have) { if (sl.source && chosen.includes(sl.source)) held.add(sl.source); else sl.source = null; }
      for (const l of chosen) {
        if (held.has(l)) continue;
        const sl = have.find(x => !x.source);
        sl.source = l; sl.mapPending = true;
      }
    }
  }

  // ReSTIR active: the cluster grid is built from an empty list (count 0), so the clustered road adds nothing; the lights are still compiled in
  // Borrow an empty list for the update. Truncating the original and restoring
  // its length leaves holes when the same node draws another view.
  updateBefore(frame) {
    this.lastFrame = frame.frameId;   // describe() reads only the nodes the last frame used: a replaced node (the light list changed) lives on until the GC
    if (!this.nativeLighting.restir || this.nativeLighting.offGBufferLit) return super.updateBefore(frame);   // a material off the G-buffer reads the grid
    const kept = this.clusteredLights;
    this.clusteredLights = this._emptyClusters;
    try { return super.updateBefore(frame); } finally { this.clusteredLights = kept; }
  }

  // shortcut: frees the cluster grid's GPU resources through ClusteredLightsNode's private fields (its compute, the light-index buffer and the two data textures: three has no
  // dispose for them, and replaced Quality instances leaked ~1 MB each); three upgrade: re-check the field names, or use a dispose hook when three has one
  dispose() {
    this._compute?.dispose();
    this._lightIndexes?.value.dispose();
    this._lightsTexture.dispose();
    this._zSliceRangesTexture.dispose();
    this._compute = this._lightIndexes = null;
    for (const sl of this.slots) sl.light.shadow.dispose();   // the slots' shadow maps (the real lights have none: they never had a shadow node)
    super.dispose();
  }

  // per-light road: a slot skips its shading (and shadow ray, raytracing.js setupRayShadow) while it holds no light; point / spot lights (and the clustered road's lights,
  // whose calls come with lightNode = this node) also skip their lighting model call while ReSTIR is active (only compiled in when the scene was prepared with ReSTIR),
  // except on a material off the G-buffer (offGBuffer): ReSTIR does not light it, so it keeps both roads
  setupDirectLight(builder, lightNode, lightData) {
    const nl = this.nativeLighting, light = lightNode.light, slotOn = light?.userData.slotOn;
    const local = light?.isPointLight || light?.isSpotLight || lightNode === this;
    let run = () => { super.setupDirectLight(builder, lightNode, lightData); };
    if (nl.restirCompiled && local) {
      if (offGBuffer(builder.material) || thinSheet(builder.material, builder.renderer.getMRT())) { if (lightNode === this) nl.offGBufferLit = true; }
      else { const inner = run; run = () => { If(nl.localOn.equal(1), inner); }; }
    }
    if (slotOn) { const inner = run; run = () => { If(slotOn.equal(1), inner); }; }
    run();
  }

  // A shadow caster outside the analytic slots is shaded as a clustered light without its shadow: ask three's own predicate about a view of the light whose castShadow reads
  // false (Object.create: every other field is the light's own through the prototype), so the game's light is never written to.
  // shortcut: overrides three's private _isClusteredLight (the decision is private there); on a three upgrade re-check its name and what it reads, long term ask three for a public per-light hook
  _isClusteredLight(light) {
    if (light.castShadow !== true || this.analytic.has(light)) return super._isClusteredLight(light);
    return super._isClusteredLight(Object.create(light, { castShadow: { value: false } }));
  }
}

export class NativeLighting extends ClusteredLighting {
  /**
   * @param {object} [o]
   * @param {number} [o.analyticSlots=4] - Shadow-casting local lights that keep exact shading + shadow (the tier's `lights`); a runtime lever.
   * @param {number} [o.maxSlots=analyticSlots] - Slots the shaders carry per light kind: the most `analyticSlots` ever gets (the best tier's), fixed at compile time.
   * @param {Vector3} [o.focus] - Where scores are measured from (the camera position); the owner updates it.
   */
  constructor({ analyticSlots = 4, maxSlots = analyticSlots, focus = new Vector3(), ...cluster } = {}) {
    super(cluster.maxLights, cluster.tileSize, cluster.zSlices, cluster.maxLightsPerCluster);
    this.analyticSlots = analyticSlots;
    this.maxSlots = maxSlots;
    this.rayShadows = false;   // the tier shadows lights with rays: the slots' shadow maps are not read, so they are not drawn (Quality sets it per tier)
    this.focus = focus;
    this.restirCompiled = false;   // the scene was prepared with the ReSTIR path: shaders get the runtime switch below (set by Quality before the first frame, never changes after)
    this._restir = false;
    this.localOn = uniform(1, 'int');   // 0 while ReSTIR lights the local lights
    this.offGBufferLit = false;   // a material off the G-buffer (offGBuffer) has compiled the clustered road: the grid is built under ReSTIR too
    this._nodes = new Set();
  }

  /** true: point/spot lights come from the ReSTIR reservoirs instead of the two roads (the tier's switch, free to flip every frame) */
  get restir() { return this._restir; }
  set restir(on) { this._restir = !!on; this.localOn.value = on ? 0 : 1; }

  createNode(lights = []) {
    const node = new NativeLightsNode(this, this.maxLights, this.tileSize, this.zSlices, this.maxLightsPerCluster).setLights(lights);
    this._nodes.add(new WeakRef(node));
    return node;
  }

  /** Free the GPU resources of every node this made (the owner, Quality, calls it when it lets go of the lighting). */
  dispose() {
    for (const ref of this._nodes) ref.deref()?.dispose();
    this._nodes.clear();
  }

  /** The nodes the last frame drew with: one per render list (the scene pass and the AO pre-pass each have one); a replaced node lives on until the GC. @returns {NativeLightsNode[]} */
  _lastNodes() {
    let last = -1;
    const live = [];
    for (const ref of this._nodes) {
      const n = ref.deref();
      if (!n) { this._nodes.delete(ref); continue; }
      live.push(n); last = Math.max(last, n.lastFrame ?? -1);
    }
    return live.filter(n => (n.lastFrame ?? -1) === last);
  }

  /** The LightShadow that holds a light's drawn shadow map, for a pass that samples shadow maps itself (the volumetric fog). A slot-eligible caster is drawn through a slot's
   *  stand-in: its slot's shadow once that slot drew a map for it (in the render list whose pass draws shadows), else null (no slot this frame, or one still
   *  pending, whose map shows its previous light). Any other light is three's own per-light road and keeps its own shadow. Nothing is written back to the light. */
  shadowFor(light) {
    for (const n of this._lastNodes()) {
      if (!n._isSlotLight(light)) return light.shadow;
      for (const sl of n.slots) if (sl.source === light && !sl.mapPending && sl.light.shadow.map) return sl.light.shadow;
    }
    return null;
  }

  /** What the last frame did with the lights: analytic (shadowed, per-light) / clustered / the rest of the scene. */
  describe() {
    let analytic = 0, clustered = 0, other = 0;
    for (const n of this._lastNodes()) {
      // scene pass and AO pre-pass each have a node with the same split: report one, not the sum
      analytic = Math.max(analytic, n.stats.analytic);
      clustered = Math.max(clustered, n.stats.clustered);
      other = Math.max(other, n.stats.other);
    }
    if (this.restir) analytic = clustered = other = 0;   // the stats are those of the last frame that used the roads
    return { analyticSlots: this.analyticSlots, analytic, clustered, other, restir: this.restir, restirCompiled: this.restirCompiled };
  }
}
