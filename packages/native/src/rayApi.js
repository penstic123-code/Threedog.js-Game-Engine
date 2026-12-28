import './register.js';
const ray = await import('./raytracing.js');
export const { syncRayMaterial, describeRayDiagnostics } = ray;
