import OpusScript from 'opusscript';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

export const OPUS_48K_FRAME_SAMPLES = 960; // 20 ms at 48 kHz

export interface IOpusCodec {
  decodeOpusTo16k(opusPayload: Buffer): Int16Array | null;
  encode48kFrame(pcm48k: Int16Array): Buffer | null;
  dispose(): void;
}

/**
 * Linearly upsamples 24 kHz mono 16-bit PCM 2x to 48 kHz mono 16-bit PCM.
 */
export function upsample24kTo48k(pcm24k: Int16Array): Int16Array {
  if (pcm24k.length === 0) return new Int16Array(0);
  const out = new Int16Array(pcm24k.length * 2);
  for (let i = 0; i < pcm24k.length; i++) {
    const current = pcm24k[i];
    const next = i + 1 < pcm24k.length ? pcm24k[i + 1] : current;
    out[i * 2] = current;
    out[i * 2 + 1] = Math.round((current + next) / 2);
  }
  return out;
}

/**
 * Bridges RTP Opus (48 kHz WebRTC clock) to 16 kHz PCM for Gemini Live
 * using libopus direct 16 kHz decoding, and encodes 48 kHz 20 ms Opus frames
 * for outbound RTP playback.
 */
export class OpusAudioCodec implements IOpusCodec {
  private decoder16k: OpusScript | null;
  private encoder48k: OpusScript | null;
  private readonly log: AppLogger;
  private disposed = false;
  private decodedFrames = 0;
  private encodedFrames = 0;
  private decodeErrors = 0;

  constructor(logger: AppLogger = createSilentLogger()) {
    this.log = createComponentLogger(logger, 'ai.opus-codec');
    this.decoder16k = new OpusScript(16000, 1, OpusScript.Application.VOIP);
    this.encoder48k = new OpusScript(48000, 1, OpusScript.Application.AUDIO);
    this.log.debug({ decodeRateHz: 16000, encodeRateHz: 48000 }, 'Opus audio codec initialized');
  }

  decodeOpusTo16k(opusPayload: Buffer): Int16Array | null {
    if (this.disposed || !this.decoder16k || opusPayload.length === 0) return null;
    try {
      const decoded = this.decoder16k.decode(opusPayload);
      const sampleCount = Math.floor(decoded.byteLength / 2);
      const out = new Int16Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        out[i] = decoded.readInt16LE(i * 2);
      }
      this.decodedFrames++;
      return out;
    } catch (err) {
      this.decodeErrors++;
      if (this.decodeErrors <= 5 || this.decodeErrors % 100 === 0) {
        this.log.warn(
          { err, payloadBytes: opusPayload.length, decodeErrors: this.decodeErrors },
          'Opus decode failed for RTP frame',
        );
      }
      return null;
    }
  }

  encode48kFrame(pcm48k: Int16Array): Buffer | null {
    if (this.disposed || !this.encoder48k || pcm48k.length !== OPUS_48K_FRAME_SAMPLES) {
      return null;
    }
    try {
      const raw = Buffer.from(pcm48k.buffer, pcm48k.byteOffset, pcm48k.byteLength);
      const encoded = this.encoder48k.encode(raw, OPUS_48K_FRAME_SAMPLES);
      this.encodedFrames++;
      return encoded;
    } catch (err) {
      this.log.warn({ err, samples: pcm48k.length }, 'Opus encode failed');
      return null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.decoder16k?.delete();
    this.encoder48k?.delete();
    this.decoder16k = null;
    this.encoder48k = null;
    this.log.debug(
      {
        decodedFrames: this.decodedFrames,
        encodedFrames: this.encodedFrames,
        decodeErrors: this.decodeErrors,
      },
      'Disposed Opus audio codec',
    );
  }
}
