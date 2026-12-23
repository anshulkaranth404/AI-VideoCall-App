export type SoundEffectType =
  | 'join'
  | 'leave'
  | 'mute'
  | 'unmute'
  | 'videoOff'
  | 'videoOn'
  | 'screenShareStart'
  | 'screenShareStop';

export interface SoundToneStep {
  frequency: number;
  durationMs: number;
  delayMs: number;
  waveform: OscillatorType;
  gain: number;
}

export const SOUND_SIGNATURES: Record<SoundEffectType, readonly SoundToneStep[]> = {
  join: [
    { frequency: 523.25, durationMs: 110, delayMs: 0, waveform: 'sine', gain: 0.08 },
    { frequency: 659.25, durationMs: 115, delayMs: 75, waveform: 'sine', gain: 0.085 },
    { frequency: 783.99, durationMs: 170, delayMs: 150, waveform: 'sine', gain: 0.09 },
  ],
  leave: [
    { frequency: 587.33, durationMs: 120, delayMs: 0, waveform: 'sine', gain: 0.08 },
    { frequency: 392.0, durationMs: 185, delayMs: 95, waveform: 'sine', gain: 0.07 },
  ],
  mute: [
    { frequency: 440.0, durationMs: 70, delayMs: 0, waveform: 'sine', gain: 0.075 },
    { frequency: 311.13, durationMs: 95, delayMs: 45, waveform: 'sine', gain: 0.065 },
  ],
  unmute: [
    { frequency: 349.23, durationMs: 70, delayMs: 0, waveform: 'sine', gain: 0.065 },
    { frequency: 493.88, durationMs: 105, delayMs: 45, waveform: 'sine', gain: 0.08 },
  ],
  videoOff: [
    { frequency: 392.0, durationMs: 80, delayMs: 0, waveform: 'triangle', gain: 0.06 },
    { frequency: 261.63, durationMs: 110, delayMs: 55, waveform: 'triangle', gain: 0.05 },
  ],
  videoOn: [
    { frequency: 293.66, durationMs: 80, delayMs: 0, waveform: 'triangle', gain: 0.055 },
    { frequency: 440.0, durationMs: 115, delayMs: 55, waveform: 'triangle', gain: 0.065 },
  ],
  screenShareStart: [
    { frequency: 659.25, durationMs: 85, delayMs: 0, waveform: 'triangle', gain: 0.065 },
    { frequency: 880.0, durationMs: 95, delayMs: 65, waveform: 'sine', gain: 0.075 },
    { frequency: 1046.5, durationMs: 150, delayMs: 130, waveform: 'sine', gain: 0.08 },
  ],
  screenShareStop: [
    { frequency: 880.0, durationMs: 85, delayMs: 0, waveform: 'triangle', gain: 0.065 },
    { frequency: 587.33, durationMs: 135, delayMs: 70, waveform: 'sine', gain: 0.06 },
  ],
};

export interface SoundEffectsLike {
  play(effect: SoundEffectType): void;
  dispose(): void;
}

/**
 * Synthesizes subtle client-only UI sound cues via Web Audio API without mixing
 * into outbound WebRTC tracks.
 */
export class SoundEffectsPlayer implements SoundEffectsLike {
  private ctx: AudioContext | null = null;
  private disposed = false;

  constructor(private readonly createAudioContext?: () => AudioContext) {}

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.ctx) return this.ctx;

    try {
      if (this.createAudioContext) {
        this.ctx = this.createAudioContext();
        return this.ctx;
      }
      if (typeof AudioContext === 'undefined') {
        return null;
      }
      this.ctx = new AudioContext();
      return this.ctx;
    } catch {
      return null;
    }
  }

  play(effect: SoundEffectType): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      if (ctx.state === 'suspended') {
        void Promise.resolve(ctx.resume()).catch(() => undefined);
      }

      const steps = SOUND_SIGNATURES[effect];
      const baseTime = ctx.currentTime;

      for (const step of steps) {
        const start = baseTime + step.delayMs / 1000;
        const durationSec = step.durationMs / 1000;
        const attackSec = Math.min(0.012, durationSec * 0.25);
        const end = start + durationSec;

        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();

        osc.type = step.waveform;
        osc.frequency.setValueAtTime(step.frequency, start);

        gainNode.gain.setValueAtTime(0.0001, start);
        gainNode.gain.linearRampToValueAtTime(step.gain, start + attackSec);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, end);

        osc.connect(gainNode);
        gainNode.connect(ctx.destination);

        osc.start(start);
        osc.stop(end + 0.01);
      }
    } catch {
      // Ignore Web Audio scheduling errors in restricted environments
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.ctx) {
      void Promise.resolve(this.ctx.close()).catch(() => undefined);
      this.ctx = null;
    }
  }
}
