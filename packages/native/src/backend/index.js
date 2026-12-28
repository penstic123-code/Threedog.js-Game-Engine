// Layer 2 (native-backend): stable NVRHI D3D12 raster backend and generic raytracing interface.
// Strictly decoupled from quality.js and all pluggable/experimental GI passes.
export { default as NativeRenderer } from '../NativeRenderer.js';
export { default as NativeBackend, routeWindowEvent } from '../NativeBackend.js';
export { CommandStream } from '../CommandStream.js';
export { default as HLSLNodeBuilder } from '../HLSLNodeBuilder.js';
export { NativeLighting } from '../lighting.js';
export { NativeFrameGen } from '../framegen.js';
export { getRTUniforms, rtSegmentShadow } from '../rtNodes.js';
export { updateRaytracingScene, disposeRaytracing } from '../raytracing.js';

export { defaultRays } from '../quality/options.js';
