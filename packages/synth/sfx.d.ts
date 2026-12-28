export type SfxPresetName =
  | 'jump'
  | 'hit'
  | 'coin'
  | 'explosion'
  | 'uiClick'
  | 'laser'
  | 'pickup'
  | 'powerup'
  | 'hurt'
  | 'step'
  | 'blip'
  | 'swoosh';

export type ZzfxParamsTuple = readonly (number | undefined)[];

export interface SfxParamObject {
  preset?: SfxPresetName;
  volume?: number;
  randomness?: number;
  frequency?: number;
  attack?: number;
  sustain?: number;
  release?: number;
  shape?: number;
  shapeCurve?: number;
  slide?: number;
  deltaSlide?: number;
  pitchJump?: number;
  pitchJumpTime?: number;
  repeatTime?: number;
  noise?: number;
  modulation?: number;
  bitCrush?: number;
  delay?: number;
  sustainVolume?: number;
  decay?: number;
  tremolo?: number;
  filter?: number;
}

export type SfxSpec = SfxPresetName | ZzfxParamsTuple | SfxParamObject;

export interface SynthSfxSamplesOptions extends SfxParamObject {
  sampleRate?: number;
  seed?: number;
  volumeScale?: number;
  pitch?: number;
  maxDuration?: number;
}

export interface SynthSfxSamplesResult {
  samples: Float32Array;
  sampleRate: number;
  duration: number;
}

export interface SynthSfxOptions extends SynthSfxSamplesOptions {
  context?: AudioContext;
  ctx?: AudioContext;
  engine?: { audio?: any };
  audio?: any;
}

export interface RegisterSfxOptions extends SynthSfxSamplesOptions {
  bus?: string;
  manifestName?: string;
}

export interface RegisteredSfxPlayOptions {
  volume?: number;
  pitch?: number;
  bus?: string;
  loop?: boolean;
  at?: any;
  fadeIn?: number;
}

export interface RegisteredSfxHandle {
  readonly names: readonly string[];
  play(nameOrOpts?: string | RegisteredSfxPlayOptions | null, opts?: RegisteredSfxPlayOptions | null): any;
  getBuffer(name?: string): AudioBuffer | null;
  remove(): void;
  dispose(): void;
}

export declare const SFX_PRESETS: Readonly<Record<SfxPresetName, readonly number[]>>;

export declare function listSfxPresets(): SfxPresetName[];

export declare function synthSfxSamples(
  presetOrParams: SfxSpec,
  opts?: SynthSfxSamplesOptions | null,
): SynthSfxSamplesResult;

export declare function synthSfx(
  presetOrParams: SfxSpec,
  opts?: SynthSfxOptions | AudioContext | { audio?: any } | null,
): AudioBuffer;

export declare function registerSfx(
  engine: any,
  name: string,
  presetOrParams: SfxSpec,
  opts?: RegisterSfxOptions | null,
): RegisteredSfxHandle;

export declare function registerDefaultSfx(
  engine: any,
  names?: readonly SfxPresetName[] | null,
  opts?: RegisterSfxOptions | null,
): RegisteredSfxHandle;
