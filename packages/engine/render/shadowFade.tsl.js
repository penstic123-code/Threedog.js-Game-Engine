// One shadow map whose box follows something (the engine sun, engine.gfx.shadows.add({ kind: 'box' })): the shadow fades out over the box's outer edge instead of
// stopping at it. Why: three's ShadowNode returns "lit" past the frustum at once, so a moving box drew a hard line where shadows end; cascades fade their last
// map themselves (CSMShadowNode fade), this is the same for the one-map case.
// Why a ShadowNode subclass and not light.shadow.filterNode: the filter is the game's (pcss from threedog/tsl, its own), and the default filter changes with
// renderer.shadowMap.type, which only the node can ask for. The subclass wraps whatever filter three picked, so both stay as they are.
import { ShadowNode } from 'three/webgpu';
import { float, max, abs, smoothstep, mix } from 'three/tsl';
import { rebuildShadow } from './backend.js';

/** Share of the box's half size, at its outer edge, over which the shadow fades to lit: wide enough that the end reads as a fade, narrow enough to keep the box's reach */
const SHADOW_FADE = 0.1;
const Base = /** @type {any} */ (ShadowNode);   // @types/three declares none of the methods a shadow node subclass overrides

/** How far into the fade a point of the box is: 0 inside, 1 at the edge. The ground's fade (FadeShadowNode) and the fog's sun test (fx/sunVisibility.tsl.js) share it,
 *  so the air and the ground lose their shadow along the same line @param {any} uv the point's 0-1 coordinate across the box @returns {any} */
export const boxFade = uv => smoothstep(float(1 - SHADOW_FADE), float(1), max(abs(uv.x.mul(2).sub(1)), abs(uv.y.mul(2).sub(1))));

/** Whether a light's shadow fades at the box edge: it carries a fading node (not one built with fade = false) @param {any} shadow a LightShadow */
export const fadesAtEdge = shadow => !!shadow.shadowNode?.isFadeShadowNode && shadow.shadowNode._fade;

export class FadeShadowNode extends Base {
  /** @param {any} light @param {boolean} [fade] false: a plain map (render/shadowCache.tsl.js builds on this class and fades only on a light that already had a fading node) */
  constructor(light, fade = true) {
    super(light);
    this.isFadeShadowNode = true;
    this._fade = fade;   // underscore: three walks a node's public fields looking for child nodes
  }
  setupShadowFilter(builder, inputs) {
    const lit = super.setupShadowFilter(builder, inputs);
    if (!this._fade) return lit;
    // shadowCoord xy is 0-1 across the box; 1 at the edge of the square, 1 - SHADOW_FADE where the fade starts
    return mix(lit, float(1), boxFade(inputs.shadowCoord));
  }
}

/** Put a fading node on a light that has none (Three r188 initializes this slot to null), so a cascade, a cache or a game's own node is never replaced @param {any} light @returns {boolean} mounted */
export function mountShadowFade(light) {
  if (light.shadow.shadowNode != null) return false;
  light.shadow.shadowNode = new FadeShadowNode(light);
  rebuildShadow(light);
  return true;
}

/** Take the fading node off again, only if it is still the one mountShadowFade put there @param {any} light */
export function dropShadowFade(light) {
  const n = light.shadow.shadowNode;
  if (!n?.isFadeShadowNode || n.isCachedShadowNode) return;
  light.shadow.shadowNode = null;
  n.dispose();
  rebuildShadow(light);
}
