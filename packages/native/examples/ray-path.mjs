// Quality's ray path needs both RayQuery and DLSS-RR. Do not count an unprobed adapter or a failed pipeline as unsupported.
export function raySkipReason(renderer) {
  const b = renderer.backend;
  if (b.raytracingSupported === false) return 'no RayQuery';
  if (b.raytracingSupported !== true) throw new Error('RayQuery not probed');
  const { dlssRR } = b.probeUpscale({ dlssRR: true });
  if (dlssRR === false) return 'no DLSS-RR';
  if (dlssRR !== true) throw new Error('DLSS-RR not probed');
  return null;
}

// Only use with explicit rt:true. The caller disposes the engine even on skip.
export async function startRays(engine) {
  await engine.start();
  const reason = raySkipReason(engine.renderer);
  if (reason) { console.log('skip: ' + reason); return false; }
  if (engine.quality.caps.path !== 'rays') throw new Error('requested ray path did not activate');
  return true;
}
