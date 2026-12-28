/**
 * Explicit Native platform mapping for every kind in metadata.hints.
 * status:
 *   'available'   - Always available in Native core or pre-installed pure packages.
 *   'conditional' - Available in Native only when all `requires` (service:* / module:*) are confirmed enabled.
 *   'web-only'    - Targets browser DOM / web-only APIs; never auto-recommended for Native.
 *   'unconfirmed' - Not yet verified on Native; never auto-recommended.
 */
export const NATIVE_HINT_PLATFORM = Object.freeze({
  animation:   { status: 'available',   requires: [],                                            schemaRef: 'services.assets', autoSuggest: true },
  audio:       { status: 'conditional', requires: ['service:audio'],                             schemaRef: 'ecosystem.packages.@threedog/synth', autoSuggest: true },
  audiochain:  { status: 'conditional', requires: ['service:audio'],                             schemaRef: 'ecosystem.packages.@threedog/synth', autoSuggest: true },
  bump:        { status: 'available',   requires: [],                                            schemaRef: 'material.effects', autoSuggest: true },
  collision:   { status: 'conditional', requires: ['module:colliders'],                          schemaRef: 'modules.colliders', autoSuggest: true },
  dialogue:    { status: 'conditional', requires: ['module:dialogue', 'service:gameplay'],       schemaRef: 'ecosystem.kits.@threedog/kits/rpg', autoSuggest: false },
  floraTree:   { status: 'available',   requires: [],                                            schemaRef: 'geometry.generators', autoSuggest: false },
  follow:      { status: 'conditional', requires: ['service:cameras', 'module:followRig'],       schemaRef: 'services.gameplay', autoSuggest: false },
  grid:        { status: 'available',   requires: [],                                            schemaRef: 'ground', autoSuggest: true },
  hud:         { status: 'web-only',    requires: [],                                            schemaRef: 'ui', autoSuggest: false, note: 'Native Node runs without DOM; use engine.ui.load() for custom WebView2 HUD' },
  impostor:    { status: 'conditional', requires: ['service:streaming', 'module:vegetation'],    schemaRef: 'services.stream', autoSuggest: false },
  inventory:   { status: 'conditional', requires: ['module:inventory', 'service:state'],         schemaRef: 'ecosystem.kits.@threedog/kits/rpg', autoSuggest: false },
  keys:        { status: 'available',   requires: [],                                            schemaRef: 'input.action', autoSuggest: true },
  language:    { status: 'available',   requires: [],                                            schemaRef: 'services.loop', autoSuggest: true },
  loading:     { status: 'available',   requires: [],                                            schemaRef: 'services.assets', autoSuggest: true },
  lock:        { status: 'available',   requires: [],                                            schemaRef: 'input.action', autoSuggest: true },
  loop:        { status: 'available',   requires: [],                                            schemaRef: 'services.loop', autoSuggest: true },
  meshloop:    { status: 'conditional', requires: ['service:threads'],                           schemaRef: 'services.jobs', autoSuggest: true },
  particles:   { status: 'conditional', requires: ['module:particles'],                          schemaRef: 'modules.particles', autoSuggest: true },
  pause:       { status: 'conditional', requires: ['module:settings', 'service:state'],          schemaRef: 'services.state', autoSuggest: false },
  physics:     { status: 'conditional', requires: ['module:rigid'],                              schemaRef: 'modules.rigid', autoSuggest: true },
  picking:     { status: 'conditional', requires: ['service:rays'],                              schemaRef: 'services.rays', autoSuggest: true },
  plants:      { status: 'conditional', requires: ['service:streaming', 'module:vegetation'],    schemaRef: 'services.stream', autoSuggest: false },
  pool:        { status: 'conditional', requires: ['module:swarm'],                              schemaRef: 'modules.swarm', autoSuggest: true },
  post:        { status: 'available',   requires: [],                                            schemaRef: 'post.add', autoSuggest: false },
  quality:     { status: 'conditional', requires: ['module:settings'],                           schemaRef: 'quality.usage', autoSuggest: false },
  quests:      { status: 'conditional', requires: ['module:quests', 'service:state'],            schemaRef: 'ecosystem.kits.@threedog/kits/rpg', autoSuggest: false },
  random:      { status: 'available',   requires: [],                                            schemaRef: 'services.loop', autoSuggest: false, note: 'Silent in auto-suggest unless reproducible randomness is known to be required' },
  reach:       { status: 'conditional', requires: ['module:interactions', 'service:gameplay'],   schemaRef: 'ecosystem.kits.@threedog/kits/rpg', autoSuggest: false },
  ready:       { status: 'available',   requires: [],                                            schemaRef: 'services.assets', autoSuggest: true },
  save:        { status: 'conditional', requires: ['service:state'],                             schemaRef: 'services.state', autoSuggest: true },
  settings:    { status: 'conditional', requires: ['module:settings', 'service:state'],          schemaRef: 'services.state', autoSuggest: false },
  shaderNoise: { status: 'available',   requires: [],                                            schemaRef: 'ecosystem.packages.@threedog/shaders', autoSuggest: false },
  sounds:      { status: 'conditional', requires: ['service:audio'],                             schemaRef: 'ecosystem.packages.@threedog/synth', autoSuggest: true },
  synthSfx:    { status: 'available',   requires: [],                                            schemaRef: 'ecosystem.packages.@threedog/synth', autoSuggest: false },
  timers:      { status: 'available',   requires: [],                                            schemaRef: 'services.loop', autoSuggest: true },
  tween:       { status: 'conditional', requires: ['module:timeline'],                           schemaRef: 'modules.timeline', autoSuggest: false },
  vertexao:    { status: 'available',   requires: [],                                            schemaRef: 'geometry.bakeVertexAO', autoSuggest: true },
});

/**
 * Filter R40 findings for Native platform availability and confirmed prerequisites.
 * @param {ReturnType<typeof import('../rules/R40-bypass-hints.mjs').scanText>} findings
 * @param {{ enabledServices?: Set<string> | string[] | null, installedModules?: Set<string> | string[] | null, mode?: 'auto' | 'check' }} [opts]
 */
export function filterNativeHints(findings, { enabledServices = null, installedModules = null, mode = 'auto' } = {}) {
  const svcSet = enabledServices ? new Set(enabledServices) : null;
  const modSet = installedModules ? new Set(installedModules) : null;

  const satisfied = req => {
    if (req.startsWith('service:')) return svcSet ? svcSet.has(req.slice('service:'.length)) : false;
    if (req.startsWith('module:')) return modSet ? modSet.has(req.slice('module:'.length)) : false;
    return false;
  };

  const kept = [];
  for (const item of findings) {
    if (item.kind === 'switch') {
      kept.push({ ...item, platformStatus: 'available', requires: [], schemaRef: null });
      continue;
    }
    const info = NATIVE_HINT_PLATFORM[item.kind];
    if (!info) continue;
    if (info.status === 'web-only' || info.status === 'unconfirmed') continue;
    if (info.status === 'conditional' && !info.requires.every(satisfied)) continue;
    if (mode === 'auto' && !info.autoSuggest) continue;
    kept.push({ ...item, platformStatus: info.status, requires: info.requires, schemaRef: info.schemaRef });
  }
  return kept;
}
