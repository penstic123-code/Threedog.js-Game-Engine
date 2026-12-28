// @threedog/synth root barrel: procedural SFX (zzfx model) + zero-dependency WebAudio footsteps & weather ambience.
// Deliberately does NOT import ./music.js or 'tone' so adaptive music stays strictly opt-in via '@threedog/synth/music'.
export {
  SFX_PRESETS,
  listSfxPresets,
  synthSfxSamples,
  synthSfx,
  registerSfx,
  registerDefaultSfx,
} from './sfx.js';

export {
  FOOTSTEP_SURFACES,
  synthFootstepSamples,
  createFootstepSynth,
  createWeatherAmbience,
} from './foley.js';
