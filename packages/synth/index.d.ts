export {
  SFX_PRESETS,
  listSfxPresets,
  synthSfxSamples,
  synthSfx,
  registerSfx,
  registerDefaultSfx,
} from './sfx.js';

export type {
  SfxPresetName,
  ZzfxParamsTuple,
  SfxParamObject,
  SfxSpec,
  SynthSfxSamplesOptions,
  SynthSfxSamplesResult,
  SynthSfxOptions,
  RegisterSfxOptions,
  RegisteredSfxPlayOptions,
  RegisteredSfxHandle,
} from './sfx.js';

export {
  FOOTSTEP_SURFACES,
  synthFootstepSamples,
  createFootstepSynth,
  createWeatherAmbience,
} from './foley.js';

export type {
  FootstepSurface,
  SynthFootstepSamplesOptions,
  SynthFootstepSamplesResult,
  FootstepSynthOptions,
  FootstepPlayOptions,
  FootstepVoiceHandle,
  AttachHandle,
  FootstepSynthHandle,
  WeatherAmbienceOptions,
  WeatherAmbienceState,
  WeatherAmbienceHandle,
} from './foley.js';
