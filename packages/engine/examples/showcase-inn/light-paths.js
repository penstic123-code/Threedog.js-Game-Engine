// @ts-check
// Which path each kind of light takes at the current preset, read from the engine's own describe() sections (render, renderer), never written down here:
// the page is a ruler for the presets (design 2.3), so what a preset does must come from the engine or the readout would only repeat what we hoped.

/**
 * One row per path: the diffuse indirect method (sky environment, probe grid, GI volumes), probe sets, reflection probes, the ambient-occlusion effect, the sun's shadow map,
 * and every post effect with its state ('on', 'off' or 'held: <why>', e.g. low presets hold some back). `backend` is the draw backend that the preset runs on.
 * @param {any} engine
 */
export function lightPaths(engine) {
  const d = engine.describe(['render', 'renderer']), r = d.render, gi = r?.gi;
  if (!gi) return { preset: engine.settings.values.quality, backend: d.renderer?.backend ?? null, note: 'describe().render not ready yet' };
  const state = (/** @type {any} */ p) => (p.held ? `held: ${p.held}` : p.on ? 'on' : 'off');
  return {
    // the preset the current settings match (a preset applied on a device whose pixel ratio differs can read back as the next one down) and the preset the device itself calls for
    preset: engine.settings.values.quality, devicePreset: engine.gfx.quality.devicePreset,
    backend: d.renderer?.backend ?? null,
    backendReason: d.renderer?.reason ?? null,
    diffuse: { method: gi.method, from: gi.from, environment: gi.environment, volumes: gi.volumes.map((/** @type {any} */ v) => `${v.name}: ${v.state}`), probes: (r.probes ?? []).map((/** @type {any} */ p) => `${p.count} from ${p.source}`) },
    reflectionProbes: (r.reflectionProbes ?? []).length,
    ao: gi.ao.on ? `${gi.ao.effect} r${gi.ao.radius}` : gi.ao.held ? `held: ${gi.ao.held}` : 'off',
    sunShadow: gi.sunShadow?.on ? `${gi.sunShadow.mapSize} px` : 'off',
    post: Object.fromEntries((r.post ?? []).map((/** @type {any} */ p) => [p.name, state(p)])),
  };
}
