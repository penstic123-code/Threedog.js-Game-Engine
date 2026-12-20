// Per-pixel raytraced diffuse GI, the indirect light of every tier on the ray path (one algorithm, the tiers change only its precision: render resolution through the
// upscale preset): one cosine-weighted ray per pixel per frame, one traced bounce and the radiance cache behind it, SM 6.6 inline RayQuery.
// The estimate itself is rtNodes.js _rtIrradiance (shared with the specular ray's reflected hits): every hit shaded by _rtTraceHit/_rtShade (sun + scene lights +
// shadow rays), the last hit adding what the surface-hashed radiance cache this wheel owns gives (radianceCache.js, NVIDIA SHaRC's scheme).
// Physically scaled like the reference path tracer (src/pathtrace.js): escaped rays see the sky, hits get no ambient fill.
// It replaces every unoccluded stand-in for indirect light on the material (scene.environment diffuse, hemisphere / ambient lights; see raytracing.js).
// The result is noisy by design: it is meant to go through DLSS Ray Reconstruction (upscale(pass, { mode: 'dlss-rr' })).
// Use: renderer.engineGI.perPixel = createRTGI() (Quality._setupGI); the lighting model in raytracing.js adds gi.irradiance(position, normal).
import { Node } from 'three/src/nodes/Nodes.js';
import { uniform } from 'three/src/nodes/core/UniformNode.js';
import { renderGroup } from 'three/src/nodes/core/UniformGroupNode.js';
import { nodeObject } from 'three/src/nodes/tsl/TSLCore.js';
import { getRTUniforms, includeRTCode, rtSceneArg, rtEmitArg, RT_NO_AMBIENT } from '../rtNodes.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { createRadianceCache } from '../radianceCache.js';

class RTGINode extends Node {
  constructor(positionNode, normalNode, bounceNode) {
    super('vec3');
    this.positionNode = positionNode;
    this.normalNode = normalNode;
    // three traverses node-valued fields inside plain objects. Keep unrelated
    // controls on the wheel out of the shader graph and its render group.
    this.bounceNode = bounceNode;
  }
  generate(builder) {
    includeRTCode(builder);

    const pos = this.positionNode.build(builder, 'vec3');
    const nrm = this.normalNode.build(builder, 'vec3');
    const u = getRTUniforms();
    const args = [
      rtSceneArg(builder, RT_NO_AMBIENT), pos, nrm, `uint2( ${builder.getFragCoord()} )`,
      u.frameIndex.build(builder, 'uint'), this.bounceNode.build(builder, 'uint'), '0u', rtEmitArg(builder),
    ];
    return `_rtIrradiance( ${args.join(', ')} )`;
  }
}

// bounces 1 or 2: traced bounces before the cache takes over. 1 (Quality's, every tier): the cache is read at the GI ray's first hit, where the update paths' second
// vertex covers nearly every cell, so the "no sample yet: trace on" branch is rare. With 2 the read moves to the second hit, cells only a third path vertex reaches
// miss often, and a miss anywhere in a 32-pixel wave makes the whole wave trace the extra bounce: measured on the bedroom (RTX 5060 Laptop, high), 2 costs
// ~0.4-0.8 ms more scene pass than 1 for the same accuracy in the box room (examples/gi-room-check.mjs). cache: the radiance cache for the light past the last bounce; Quality records its
// update each frame (cache.update) and empties it when the lighting jumps (cache.clear). Without updates (a check that sets the wheel up by hand) the hook reads 0.
export function createRTGI({ bounces = 1 } = {}) {
  if (bounces !== 1 && bounces !== 2) throw codedError('native-rtgi-option', `rtGI: bounces must be 1 or 2, got ${bounces}`);
  const params = {
    bounces: uniform(bounces, 'uint').setGroup(renderGroup),
  };
  const cache = createRadianceCache();
  return {
    params,
    cache,
    irradiance: (position, normal) => nodeObject(new RTGINode(nodeObject(position), nodeObject(normal), params.bounces)),
    /** Free the GPU side (the radiance cache's buffers and passes). Whoever built the wheel calls it when it drops the wheel (Quality: _setupGI, dispose). */
    dispose() { cache.dispose(); },
  };
}
