export interface VadSegmenterConfig {
  sampleRate: number;
  rmsThreshold: number;
  silenceHangoverMs: number;
  maxUtteranceMs: number;
  minUtteranceMs: number;
  preRollMs?: number;
}

export interface CompletedUtterance {
  ssrc: number;
  pcm16k: Int16Array;
  startedAtMs: number;
  endedAtMs: number;
}

interface PreRollFrame {
  pcm16k: Int16Array;
  timestampMs: number;
}

interface SsrcVadState {
  preRoll: PreRollFrame[];
  preRollSamples: number;
  active: boolean;
  frames: Int16Array[];
  totalSamples: number;
  speechSamples: number;
  startedAtMs: number;
  lastSpeechAtMs: number;
  lastFrameAtMs: number;
}

function computeFrameRms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

function concatFrames(frames: Int16Array[], totalSamples: number): Int16Array {
  const out = new Int16Array(totalSamples);
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.length;
  }
  return out;
}

/**
 * Per-SSRC RMS-based VAD segmenter that buffers pre-roll, detects speech onset,
 * finalizes utterances after silence hangover or max duration, and drops short bursts.
 */
export class VadUtteranceSegmenter {
  private readonly states = new Map<number, SsrcVadState>();
  private readonly maxPreRollSamples: number;
  private readonly minSpeechSamples: number;
  private readonly maxUtteranceSamples: number;

  constructor(private readonly config: VadSegmenterConfig) {
    const preRollMs = Math.max(0, config.preRollMs ?? 200);
    this.maxPreRollSamples = Math.round((preRollMs / 1000) * config.sampleRate);
    this.minSpeechSamples = Math.round((config.minUtteranceMs / 1000) * config.sampleRate);
    this.maxUtteranceSamples = Math.round((config.maxUtteranceMs / 1000) * config.sampleRate);
  }

  pushFrame(ssrc: number, pcm16k: Int16Array, nowMs = Date.now()): CompletedUtterance[] {
    if (pcm16k.length === 0) return [];
    const copy = new Int16Array(pcm16k);
    const state = this.getOrCreateState(ssrc);
    const isSpeech = computeFrameRms(copy) >= this.config.rmsThreshold;
    const completed: CompletedUtterance[] = [];

    if (!state.active) {
      if (!isSpeech) {
        this.pushPreRoll(state, copy, nowMs);
        return completed;
      }

      // Speech onset: seed utterance with pre-roll frames.
      state.active = true;
      state.frames = [];
      state.totalSamples = 0;
      state.speechSamples = 0;
      state.startedAtMs = state.preRoll.length > 0 ? state.preRoll[0].timestampMs : nowMs;
      for (const pre of state.preRoll) {
        state.frames.push(pre.pcm16k);
        state.totalSamples += pre.pcm16k.length;
      }
      state.preRoll = [];
      state.preRollSamples = 0;
    }

    state.frames.push(copy);
    state.totalSamples += copy.length;
    state.lastFrameAtMs = nowMs;

    if (isSpeech) {
      state.speechSamples += copy.length;
      state.lastSpeechAtMs = nowMs;
    }

    const reachedMax = state.totalSamples >= this.maxUtteranceSamples;
    const reachedHangover = !isSpeech && nowMs - state.lastSpeechAtMs >= this.config.silenceHangoverMs;

    if (reachedMax || reachedHangover) {
      const finalized = this.finalizeState(ssrc, state, nowMs);
      if (finalized) {
        completed.push(finalized);
      }
    }

    return completed;
  }

  flushExpired(nowMs = Date.now()): CompletedUtterance[] {
    const completed: CompletedUtterance[] = [];
    for (const [ssrc, state] of this.states.entries()) {
      if (!state.active) continue;
      if (nowMs - state.lastSpeechAtMs >= this.config.silenceHangoverMs) {
        const finalized = this.finalizeState(ssrc, state, state.lastFrameAtMs || nowMs);
        if (finalized) completed.push(finalized);
      }
    }
    return completed;
  }

  flushSsrc(ssrc: number, nowMs = Date.now()): CompletedUtterance | null {
    const state = this.states.get(ssrc);
    if (!state || !state.active) return null;
    return this.finalizeState(ssrc, state, nowMs);
  }

  flushAll(nowMs = Date.now()): CompletedUtterance[] {
    const completed: CompletedUtterance[] = [];
    for (const [ssrc, state] of this.states.entries()) {
      if (!state.active) continue;
      const finalized = this.finalizeState(ssrc, state, nowMs);
      if (finalized) completed.push(finalized);
    }
    return completed;
  }

  clearSsrc(ssrc: number): void {
    this.states.delete(ssrc);
  }

  private getOrCreateState(ssrc: number): SsrcVadState {
    let state = this.states.get(ssrc);
    if (!state) {
      state = {
        preRoll: [],
        preRollSamples: 0,
        active: false,
        frames: [],
        totalSamples: 0,
        speechSamples: 0,
        startedAtMs: 0,
        lastSpeechAtMs: 0,
        lastFrameAtMs: 0,
      };
      this.states.set(ssrc, state);
    }
    return state;
  }

  private pushPreRoll(state: SsrcVadState, frame: Int16Array, timestampMs: number): void {
    if (this.maxPreRollSamples <= 0) return;
    state.preRoll.push({ pcm16k: frame, timestampMs });
    state.preRollSamples += frame.length;
    while (state.preRollSamples > this.maxPreRollSamples && state.preRoll.length > 0) {
      const removed = state.preRoll.shift()!;
      state.preRollSamples -= removed.pcm16k.length;
    }
  }

  private finalizeState(ssrc: number, state: SsrcVadState, endedAtMs: number): CompletedUtterance | null {
    const hasEnoughSpeech = state.speechSamples >= this.minSpeechSamples;
    const result: CompletedUtterance | null = hasEnoughSpeech
      ? {
          ssrc,
          pcm16k: concatFrames(state.frames, state.totalSamples),
          startedAtMs: state.startedAtMs,
          endedAtMs,
        }
      : null;

    state.active = false;
    state.frames = [];
    state.totalSamples = 0;
    state.speechSamples = 0;
    state.startedAtMs = 0;
    state.lastSpeechAtMs = 0;
    state.lastFrameAtMs = 0;
    return result;
  }
}
