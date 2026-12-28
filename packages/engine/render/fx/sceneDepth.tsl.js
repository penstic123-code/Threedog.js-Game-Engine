// The depth drawn so far, in [0, 1] linear from near to far: what soft particles and light shafts fade against. One node for every effect that reads it,
// so three copies the depth buffer once per render however many materials use it.
// Why not three's viewportLinearDepth: three copies into a DepthTexture it types UnsignedIntType (depth24plus) on every renderer. The copy is refused
// ("formats do not match") whenever the depth drawn into is depth32float: a WebGPURenderer with reversedDepthBuffer (the engine's) types its canvas and target
// depth FloatType, and a PassNode's depth texture is FloatType. Typing three's shared texture instead would break every other renderer on the page.
// Here the copy of each render target or canvas takes that target's depth type when it is made, per renderer.
import { ViewportDepthTextureNode, DepthTexture, FloatType, UnsignedIntType, UnsignedInt248Type, DepthFormat, DepthStencilFormat } from 'three/webgpu';
import { linearDepth, screenUV, viewportSharedTexture, cameraNear, cameraFar, clamp, max, select, vec2, float, Fn, positionViewDirection } from 'three/tsl';

/** The depth type three draws into for this target. A render target's is its own depth texture's, else the one three makes for it (Textures.js: float under reversed depth on any backend, 24+8 with stencil, else 24-bit). The canvas is float only on WebGPU: the WebGL2 default framebuffer stays 24-bit even with reversed depth (EXT_clip_control changes the range, not the buffer). @param {any} r @param {any} target */
function depthTypeOf(r, target) {
  if (target?.isRenderTarget) {
    if (target.depthTexture) return target.depthTexture.type;
    return r.reversedDepthBuffer ? FloatType : target.stencilBuffer ? UnsignedInt248Type : UnsignedIntType;
  }
  return r.backend?.isWebGPUBackend && r.reversedDepthBuffer ? FloatType : UnsignedIntType;
}

class SceneDepthNode extends ViewportDepthTextureNode {
  constructor() { super(screenUV, null, new DepthTexture()); }
  /** the copy for the target this render draws into, typed like that target's depth before three binds or fills it @param {any} r */
  _match(r) {
    const target = r.getRenderTarget() ?? r.getCanvasTarget();
    const tex = this.getTextureForReference(target), type = depthTypeOf(r, target);
    if (tex.type !== type) {
      tex.type = type;
      // a 24+8 type is only valid with the depth-stencil format, as three makes it for a stencil target
      tex.format = type === UnsignedInt248Type ? DepthStencilFormat : DepthFormat;
      tex.needsUpdate = true;
    }
  }
  /** @param {any} frame */
  updateReference(frame) { this._match(frame.renderer); return super.updateReference(frame); }
  /** @param {any} frame */
  updateBefore(frame) { this._match(frame.renderer); return super.updateBefore(frame); }
}

const _sceneDepthNode = new SceneDepthNode();

// three's linearDepth(raw) decodes reversed perspective, but returns the raw sample for orthographic cameras.
const linearSceneSample = Fn(([raw], { camera, renderer }) =>
  camera.isOrthographicCamera && renderer.reversedDepthBuffer ? float(1).sub(raw) : linearDepth(raw));

/** Linear depth [0, 1] (near to far) of what is drawn behind this pixel, from the one shared copy */
export const sceneLinearDepth = linearSceneSample(_sceneDepthNode.r);

/**
 * Reversed-depth-safe view-Z gap in meters between this transparent pixel and the depth already drawn behind it,
 * clamped to `[0, maxDistance]`. Useful for liquid depth absorption, glass thickness, energy shields, and soft fog cards.
 * @param {any} [maxDistance=100] maximum gap returned in meters
 */
export function sceneDepthGap(maxDistance = 100) {
  const gapMeters = max(sceneLinearDepth.sub(linearDepth()), float(0)).mul(cameraFar.sub(cameraNear));
  return clamp(gapMeters, float(0), float(maxDistance));
}

// Send the lack of geometry to the bounded deep fallback, even when the camera far plane is close.
const rayGap = Fn(([limit], { renderer }) => {
  const raw = _sceneDepthNode.r;
  const noHit = renderer.reversedDepthBuffer ? raw.lessThanEqual(0) : raw.greaterThanEqual(1);
  const cosine = max(positionViewDirection.z, float(1e-6));
  return select(noHit, limit, clamp(sceneDepthGap(limit).div(cosine), float(0), limit));
});

/** Distance along the current view ray in meters. Foreground clips to zero, clear depth saturates. @internal */
export const sceneRayDepthGap = rayGap;

/**
 * Screen-space background refraction using `viewportSharedTexture` with foreground depth-bleed rejection:
 * if the refracted UV lands on an object closer than this surface, it cleanly falls back to the unrefracted screen UV.
 * @param {any} offsetOrNormalView vec2 screen offset or vec3 view-space normal
 * @param {any} [strength=0.03] UV refraction scale
 */
export function screenRefract(offsetOrNormalView, strength = 0.03) {
  const offset = vec2(offsetOrNormalView.x, offsetOrNormalView.y).mul(float(strength));
  const candUV = clamp(screenUV.add(offset), vec2(0.001), vec2(0.999));
  const candDepth = linearSceneSample(_sceneDepthNode.sample(candUV).r);
  const safeUV = select(candDepth.greaterThanEqual(linearDepth()), candUV, screenUV);
  return viewportSharedTexture(safeUV);
}
