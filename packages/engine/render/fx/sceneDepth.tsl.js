// The depth drawn so far, in [0, 1] linear from near to far: what soft particles and light shafts fade against. One node for every effect that reads it,
// so three copies the depth buffer once per render however many materials use it.
// Why not three's viewportLinearDepth: three copies into a DepthTexture it types UnsignedIntType (depth24plus) on every renderer. The copy is refused
// ("formats do not match") whenever the depth drawn into is depth32float: a WebGPURenderer with reversedDepthBuffer (the engine's) types its canvas and target
// depth FloatType, and a PassNode's depth texture is FloatType. Typing three's shared texture instead would break every other renderer on the page.
// Here the copy of each render target or canvas takes that target's depth type when it is made, per renderer.
import { ViewportDepthTextureNode, DepthTexture, FloatType, UnsignedIntType, UnsignedInt248Type, DepthFormat, DepthStencilFormat } from 'three/webgpu';
import { linearDepth, screenUV } from 'three/tsl';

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

/** Linear depth [0, 1] (near to far) of what is drawn behind this pixel, from the one shared copy */
export const sceneLinearDepth = linearDepth(new SceneDepthNode());
