// Guide buffers DLSS Ray Reconstruction needs besides color / depth / motion vectors, written by the scene pass as extra MRT outputs:
// diffuse albedo, specular albedo (split-sum environment BRDF, Karis' analytic fit) and world normal with roughness in w.
// shortcut: no specular hit distance guide (reflection reprojection is a little worse), add when rtSpecular can return its hit distance
import { mrt, output, velocity, vec4, float, vec2, normalWorld, normalView, diffuseColor, metalness, roughness, specularColorBlended, positionViewDirection, Fn } from 'three/tsl';

export const RR_GUIDES = ['albedo', 'specularAlbedo', 'normalRoughness'];

/** extra: 场景通道额外要写的 MRT 输出（AO / SSGI 读的法线等）。 */
export function rrGuideMRT(extra = {}) {
  const NoV = normalView.dot(positionViewDirection).max(1e-3);
  // Karis 2014 mobile EnvBRDF fit: AB = (scale, bias) applied to F0
  const c0 = vec4(-1, -0.0275, -0.572, 0.022);
  const c1 = vec4(1, 0.0425, 1.04, -0.04);
  const r = roughness.mul(c0).add(c1);
  const a004 = r.x.mul(r.x).min(NoV.mul(-9.28).exp2()).mul(r.x).add(r.y);
  const AB = vec2(-1.04, 1.04).mul(a004).add(r.zw);
  const specularAlbedo = specularColorBlended.mul(AB.x).add(AB.y);
  // With ReSTIR the spare alpha channels carry two components of local light
  // transmission. The third is in f0.a (quality.js).
  const alpha = channel => extra.f0 ? Fn(builder => builder.material.isSheetFilter ? output[channel] : output.a)() : 1;
  return mrt({
    output,
    velocity,
    albedo: vec4(diffuseColor.rgb.mul(float(1).sub(metalness)), alpha('r')),
    specularAlbedo: vec4(specularAlbedo, alpha('g')),
    normalRoughness: vec4(normalWorld, roughness),
    ...extra,
  });
}
