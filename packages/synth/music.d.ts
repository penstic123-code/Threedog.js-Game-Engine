export type MusicMood = 'calm' | 'explore' | 'tension' | 'combat';

export interface AdaptiveMusicOptions {
  mood?: MusicMood;
  intensity?: number;
  bpm?: number;
  seed?: number;
  volume?: number;
  bus?: string;
}

export interface AdaptiveMusicState {
  mood: MusicMood;
  intensity: number;
  bpm: number;
  volume: number;
  bus: string;
  playing: boolean;
  disposed: boolean;
}

export interface AdaptiveMusicAttachHandle {
  remove(): void;
}

export interface AdaptiveMusicHandle {
  start(): boolean;
  stop(): void;
  setMood(mood: MusicMood): void;
  setIntensity(level: number): void;
  setBpm(bpm: number | null | undefined): void;
  setVolume(volume: number): void;
  isPlaying(): boolean;
  getState(): AdaptiveMusicState;
  getRawAudioContext(): AudioContext | null;
  attachToEngine(engine: any, opts?: { bus?: string; autoStart?: boolean } | null): AdaptiveMusicAttachHandle;
  remove(): void;
  dispose(): void;
}

export declare const MUSIC_MOODS: readonly MusicMood[];

export declare function createAdaptiveMusic(
  engine: any,
  opts?: AdaptiveMusicOptions | null,
): AdaptiveMusicHandle;
