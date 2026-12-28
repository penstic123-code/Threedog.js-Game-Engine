import { codedError } from '../core/base/errorHints.js';
import { isObject } from '../core/base/util.js';
// Semantic patch slots. The one table that says where a patch's TSL code goes on a NodeMaterial (render/fx/patchNodes.tsl.js):
// `node`: { prop } a node property, { setup } code run inside that three setup method.
// patchNodes.tsl.js builds its slot map from this column, so the table cannot promise a mapping the code lacks.
// Why one table: patches, built-in effects (wind / cloud shadow / season / detail / lighting), error messages and the recipe 22 table all read from here.
/** @typedef {{ stage: 'vertex' | 'fragment', shadowOnly?: boolean, scope: string, meaning: string,
 *   node: { prop?: string, setup?: string }, nodeMeaning?: string }} Slot */

/** @type {Record<string, Slot>} */
export const SLOTS = {
  position:       { stage: 'vertex', node: { prop: 'positionNode' },
    scope: 'ctx.position (vec3, object space), positionGeometry, normalLocal, uv',
    meaning: "move vertices in object space, before skinning / instancing / the model matrix (a game's own positionNode still applies after it)" },
  shadowPosition: { stage: 'vertex', shadowOnly: true, node: { prop: 'castShadowPositionNode' },
    scope: 'ctx.position (vec3, object space), positionGeometry',
    meaning: 'vertex code for the shadow passes only (depth / point-light distance), replacing this patch\'s position code there' },
  clipPosition:   { stage: 'vertex', node: { prop: 'vertexNode' },
    scope: 'ctx.vertex (vec4, clip space)',
    meaning: 'after projection: snap or offset on screen' },
  map:            { stage: 'fragment', node: { prop: 'colorNode' },
    scope: 'ctx.color (vec4; the map applied, vertex colors not yet)',
    meaning: 'the base color / texture, before vertex colors and every color patch' },
  color:          { stage: 'fragment', node: { setup: 'setupDiffuseColor' },
    scope: 'ctx.color (vec4; map and vertex colors already applied)',
    meaning: 'the surface (diffuse) color before lighting' },
  normal:         { stage: 'fragment', node: { setup: 'setupNormal' },
    scope: 'ctx.normal (vec3, view space), faceDirection, positionView',
    meaning: 'the shading normal (bump, detail) after normal / bump maps' },
  roughness:      { stage: 'fragment', node: { prop: 'roughnessNode' },
    scope: 'ctx.roughness (float); MeshStandard / MeshPhysical only',
    meaning: 'roughness after the roughness map' },
  emissive:       { stage: 'fragment', node: { prop: 'emissiveNode' },
    scope: 'ctx.emissive (vec3), diffuseColor',
    meaning: 'emitted light after the emissive map' },
  lighting:       { stage: 'fragment', node: { setup: 'setupLightingModel' },
    scope: 'start, light(L, ctx) tints each light, diffuseResponse(cosine) and indirectResponse(rgb) shape diffuse, surfaceResponse(input) replaces their sum, direct(L, ctx) runs per light, after(ctx) shapes totals',
    meaning: 'shape lighting: cloud shadows, wrap, shadow tint, rim, translucency' },
  output:         { stage: 'fragment', node: { setup: 'setupOutput' },
    scope: 'ctx.output (vec4, linear lit color, before fog and tone mapping)',
    meaning: 'the final lit color, before fog and tone mapping' },
};
/** @internal Only these lighting models use a cosine-weighted diffuse term. */
export function supportsDiffuseResponse(m) {
  return !!(m.isMeshLambertNodeMaterial || m.isMeshPhongNodeMaterial || m.isMeshStandardNodeMaterial ||
    m.isMeshPhysicalNodeMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshStandardMaterial || m.isMeshPhysicalMaterial);
}

const SLOT_NAMES = Object.keys(SLOTS);
/** The lighting slot's hook names on the TSL side (render/fx/patchNodes.tsl.js) */
export const LIGHT_HOOKS = ['start', 'light', 'direct', 'diffuseResponse', 'indirectResponse', 'surfaceResponse', 'after'];

/**
 * Normalize a patch's `tsl` field to { slot: fn | hooks } and drop top-level `slot`.
 * Throws on an unknown slot.
 * @internal patches.js
 * @param {any} p
 * @returns {any} a new patch object (p itself is not changed)
 */
export function toAnchors(p) {
  if (!p || typeof p !== 'object') return p;
  if (p.tsl == null) return p;
  const { slot, ...rest } = p;
  return { ...rest, tsl: tslSlots(p) };
}

/**
 * A patch's tsl field as { slot: code } (render/fx/patchNodes.tsl.js applies it): tsl: (ctx) => node goes to the patch's
 * slot; tsl: { position: fn, color: fn } names several. Throws on an unknown slot.
 * @param {any} p
 * @returns {Record<string, any>}
 */
function tslSlots(p) {
  // slot: 'lighting' + tsl: { start, light, direct, after } is that slot's hook object, not a slot map (no slot has those names)
  const hooks = isObject(p.tsl) && p.slot != null && Object.keys(p.tsl).length > 0 && Object.keys(p.tsl).every(k => LIGHT_HOOKS.includes(k));
  const by = typeof p.tsl === 'function' || hooks ? (p.slot != null ? { [p.slot]: p.tsl } : null) : isObject(p.tsl) ? p.tsl : undefined;
  if (by === null) throw codedError('shader-patch', `[threedog] patch '${p.name}' has a tsl function but no slot; add slot: ${SLOT_NAMES.join(' | ')}, or write tsl: { <slot>: (ctx) => node }`);
  if (by === undefined) throw codedError('shader-patch', `[threedog] patch '${p.name}': tsl is (ctx) => node with slot:, or { <slot>: (ctx) => node }; got ${typeof p.tsl}`);
  for (const name of Object.keys(by)) {
    if (name === 'lightsPars') throw codedError('shader-patch', `[threedog] patch '${p.name}': slot 'lightsPars' does not exist in TSL; read the light's direction and shadow in the lighting slot's direct hook: tsl: { lighting: { direct(light, ctx) { ... }, after(ctx) { ... } } }`);
    if (!SLOTS[name]) throw codedError('shader-patch', `[threedog] patch '${p.name}': unknown tsl slot '${name}'; use ${SLOT_NAMES.join(' | ')}`);
  }
  return by;
}

/** The node column as text: the property or the setup method the code runs in @param {Slot} s */
const nodeText = s => s.node.prop ? `\`${s.node.prop}\`` : `inside \`${s.node.setup}\``;
/** The slot table as a markdown table; recipe 22 holds a copy that threedog check R42 compares (it imports this) @internal */
export const slotTable = () => ['| slot | NodeMaterial | in scope | meaning |', '|---|---|---|---|',
  ...SLOT_NAMES.map(n => { const s = SLOTS[n]; return `| \`${n}\` | ${nodeText(s)} | ${s.scope} | ${s.meaning} |`; })].join('\n');
