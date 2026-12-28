export type FootstepSurface = 'grass' | 'stone' | 'wood' | 'water' | 'snow' | 'metal' | 'sand';

export interface SynthFootstepSamplesOptions {
  sampleRate?: number;
  seed?: number;
  intensity?: number;
  pitch?: number;
  duration?: number;
}

export interface SynthFootstepSamplesResult {
  samples: Float32Array;
  sampleRate: number;
  duration: number;
  surface: FootstepSurface;
}

export interface FootstepSynthOptions {
  bus?: string;
  volume?: number;
  variants?: number;
  seed?: number;
}

export interface FootstepPlayOptions {
  bus?: string;
  volume?: number;
  pitch?: number;
  pitchJitter?: number;
}

export interface FootstepVoiceHandle {
  readonly surface: FootstepSurface;
  readonly duration: number;
  stop(): void;
  remove(): void;
}

export interface AttachHandle {
  remove(): void;
}

export interface FootstepSynthHandle {
  play(groundType?: FootstepSurface | null, opts?: FootstepPlayOptions | null): FootstepVoiceHandle | null;
  step(groundType?: FootstepSurface | null, opts?: FootstepPlayOptions | null): FootstepVoiceHandle | null;
  clearCache(): void;
  attachToEngine(engine: any, opts?: { bus?: string; volume?: number } | null): AttachHandle;
  getRawAudioContext(): AudioContext | null;
  remove(): void;
  dispose(): void;
}

export interface WeatherAmbienceOptions {
  bus?: string;
  wind?: number;
  rain?: number;
  volume?: number;
  seed?: number;
}

export interface WeatherAmbienceState {
  running: boolean;
  wind: number;
  rain: number;
  volume: number;
  bus: string;
  attached: boolean;
  disposed: boolean;
}

export interface WeatherAmbienceHandle {
  start(): boolean;
  stop(): void;
  setWind(level: number, opts?: { fade?: number } | null): void;
  setRain(level: number, opts?: { fade?: number } | null): void;
  setVolume(level: number, opts?: { fade?: number } | null): void;
  getState(): WeatherAmbienceState;
  isRunning(): boolean;
  getRawAudioContext(): AudioContext | null;
  attachToEngine(engine: any, opts?: { bus?: string; autoStart?: boolean } | null): AttachHandle;
  remove(): void;
  dispose(): void;
}

export declare const FOOTSTEP_SURFACES: readonly FootstepSurface[];

export declare function synthFootstepSamples(
  groundType?: FootstepSurface | null,
  opts?: SynthFootstepSamplesOptions | null,
): SynthFootstepSamplesResult;

export declare function createFootstepSynth(
  engine: any,
  opts?: FootstepSynthOptions | null,
): FootstepSynthHandle;

export declare function createWeatherAmbience(
  engine: any,
  opts?: WeatherAmbienceOptions | null,
): WeatherAmbienceHandle;
