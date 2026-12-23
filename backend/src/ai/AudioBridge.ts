import dgram from 'node:dgram';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import {
  OPUS_48K_FRAME_SAMPLES,
  upsample24kTo48k,
  type IOpusCodec,
} from './OpusAudioCodec.js';
import { parseRtpPacket, RtpPacketizer } from './RtpPacket.js';

export const INBOUND_MIX_FRAME_SAMPLES = 320; // 20 ms at 16 kHz
export const SPEECH_RMS_FLOOR = 50;
const MAX_PENDING_16K_SAMPLES = 1600; // 100 ms drift cap per speaker
const OUTBOUND_FRAME_DURATION_NS = 20_000_000n; // 20 ms per 960-sample 48 kHz Opus frame
const PACER_EARLY_TOLERANCE_NS = 4_000_000n; // 4 ms early send window to track monotonic grid
const MAX_PACER_CATCHUP_LAG_NS = 200_000_000n; // clamp stall recovery to avoid large packet bursts
const TALKSPURT_GAP_THRESHOLD_NS = 60_000_000n; // >= 60 ms idle gap advances RTP timestamp & sets M=1
const DEFAULT_OUTBOUND_PREBUFFER_FRAMES = 2; // 40 ms startup jitter buffer

export interface InboundAudioMeta {
  dominantSsrc: number | null;
  ssrcRms: ReadonlyMap<number, number>;
}

export interface AudioBridgeCallbacks {
  onPcm16k: (pcm16k: Int16Array, meta?: InboundAudioMeta) => void;
  onSsrcPcm16k?: (ssrc: number, pcm16k: Int16Array) => void;
  onDrained: () => void;
}

function computeRms(samples: Int16Array, length = samples.length): number {
  const count = Math.min(samples.length, length);
  if (count <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / count);
}

export interface AudioBridgeOptions {
  payloadType?: number;
  ssrc?: number;
  outboundPrebufferFrames?: number;
  inboundCodecFactory?: () => IOpusCodec;
  mixIntervalMs?: number;
  activeStreamWindowMs?: number;
  inboundSilenceThresholdMs?: number;
  inboundSilenceKeepaliveMaxMs?: number;
  inboundKeepaliveIntervalMs?: number;
  logger?: AppLogger;
}

function computeNextMonotonicDelayMs(nextDueNs: bigint): number {
  const remainingMs = Number(nextDueNs - process.hrtime.bigint()) / 1e6;
  return Math.max(1, Math.floor(remainingMs - 4));
}

interface InboundStreamState {
  ssrc: number;
  codec: IOpusCodec;
  ownsCodec: boolean;
  pending: Int16Array;
  lastPacketAt: number;
  packetCount: number;
}

/**
 * UDP RTP <-> Opus <-> PCM bridge connecting MediaSoup PlainTransports to
 * Gemini Live (16 kHz inbound, per-SSRC decoded & mixed across participants;
 * 24 kHz -> 48 kHz outbound RTP).
 */
export class AudioBridge {
  private inboundSocket: dgram.Socket | null = null;
  private outboundSocket: dgram.Socket | null = null;
  private _inboundPort = 0;

  private targetIp: string | null = null;
  private targetPort: number | null = null;

  private readonly packetizer: RtpPacketizer;
  private readonly outboundPrebufferFrames: number;
  private readonly inboundCodecFactory?: () => IOpusCodec;
  private readonly mixIntervalMs: number;
  private readonly activeStreamWindowMs: number;
  private readonly inboundSilenceThresholdMs: number;
  private readonly inboundSilenceKeepaliveMaxMs: number;
  private readonly inboundKeepaliveIntervalMs: number;
  private readonly log: AppLogger;
  private readonly registeredSsrcs = new Set<number>();
  private readonly inboundStreams = new Map<number, InboundStreamState>();
  private inboundMixTimer: NodeJS.Timeout | null = null;
  private nextInboundMixDueNs: bigint | null = null;
  private inboundKeepaliveTimer: NodeJS.Timeout | null = null;
  private nextInboundKeepaliveDueNs: bigint | null = null;
  private lastInboundPacketAt = 0;
  private keepaliveEmittedMs = 0;
  private outbound48kBuffer = new Int16Array(0);
  private readonly outboundOpusQueue: Buffer[] = [];
  private pacerTimer: NodeJS.Timeout | null = null;
  private nextPacerDueNs: bigint | null = null;
  private lastOutboundSentNs: bigint | null = null;
  private waitingForRebuffer = false;
  private turnCompleted = false;
  private isFirstPacketOfTurn = true;
  private closed = false;

  private inboundPackets = 0;
  private outboundPackets = 0;
  private outboundUnderruns = 0;
  private droppedRtpPackets = 0;

  constructor(
    private readonly codec: IOpusCodec,
    private readonly callbacks: AudioBridgeCallbacks,
    options: AudioBridgeOptions = {},
  ) {
    const rootLogger = options.logger ?? createSilentLogger();
    this.log = createComponentLogger(rootLogger, 'ai.audio-bridge');
    this.packetizer = new RtpPacketizer({
      payloadType: options.payloadType ?? 111,
      ssrc: options.ssrc ?? 0x22223333,
      logger: rootLogger,
    });
    this.outboundPrebufferFrames = Math.max(
      1,
      options.outboundPrebufferFrames ?? DEFAULT_OUTBOUND_PREBUFFER_FRAMES,
    );
    this.inboundCodecFactory = options.inboundCodecFactory;
    this.mixIntervalMs = options.mixIntervalMs ?? 20;
    this.activeStreamWindowMs = options.activeStreamWindowMs ?? 250;
    this.inboundSilenceThresholdMs = options.inboundSilenceThresholdMs ?? 400;
    this.inboundSilenceKeepaliveMaxMs = options.inboundSilenceKeepaliveMaxMs ?? 1500;
    this.inboundKeepaliveIntervalMs = options.inboundKeepaliveIntervalMs ?? 20;
  }

  get inboundPort(): number {
    return this._inboundPort;
  }

  registerInboundSsrc(ssrc: number): void {
    this.registeredSsrcs.add(ssrc);
  }

  unregisterInboundSsrc(ssrc: number): void {
    this.registeredSsrcs.delete(ssrc);
    const stream = this.inboundStreams.get(ssrc);
    if (!stream) return;
    this.inboundStreams.delete(ssrc);
    if (this.inboundStreams.size === 0) {
      this.stopInboundKeepalive();
    }
    if (stream.ownsCodec && stream.codec !== this.codec) {
      stream.codec.dispose();
    }
  }

  async start(): Promise<void> {
    if (this.closed || this.inboundSocket) return;

    this.inboundSocket = dgram.createSocket('udp4');
    this.outboundSocket = dgram.createSocket('udp4');

    this.inboundSocket.on('error', (err) => {
      this.log.error({ err }, 'AudioBridge inbound UDP socket error');
    });
    this.outboundSocket.on('error', (err) => {
      this.log.error({ err }, 'AudioBridge outbound UDP socket error');
    });

    this.inboundSocket.on('message', (msg) => {
      if (this.closed) return;
      const rtp = parseRtpPacket(msg);
      if (!rtp || rtp.payload.length === 0) {
        this.droppedRtpPackets++;
        return;
      }

      const stream = this.getOrCreateInboundStream(rtp.ssrc);
      const pcm16k = stream.codec.decodeOpusTo16k(rtp.payload);
      if (!pcm16k || pcm16k.length === 0) {
        return;
      }

      const now = Date.now();
      this.inboundPackets++;
      stream.packetCount++;
      stream.lastPacketAt = now;
      this.lastInboundPacketAt = now;
      this.keepaliveEmittedMs = 0;
      this.scheduleInboundKeepalive();

      if (stream.packetCount === 1) {
        this.log.info(
          {
            ssrc: rtp.ssrc,
            payloadType: rtp.payloadType,
            samples16k: pcm16k.length,
            activeInboundStreams: this.inboundStreams.size,
          },
          'AudioBridge receiving inbound RTP stream',
        );
      }

      this.callbacks.onSsrcPcm16k?.(rtp.ssrc, pcm16k);

      if (this.shouldUseDirectInboundPath(now)) {
        const rms = computeRms(pcm16k);
        this.callbacks.onPcm16k(pcm16k, {
          dominantSsrc: rms >= SPEECH_RMS_FLOOR ? rtp.ssrc : null,
          ssrcRms: new Map([[rtp.ssrc, rms]]),
        });
        return;
      }

      this.appendInboundSamples(stream, pcm16k);
      this.ensureInboundMixerRunning();
    });

    await new Promise<void>((resolve, reject) => {
      this.inboundSocket!.once('error', reject);
      this.inboundSocket!.bind(0, '127.0.0.1', () => {
        const addr = this.inboundSocket!.address();
        this._inboundPort = addr.port;
        this.log.info(
          { inboundPort: this._inboundPort },
          'AudioBridge UDP sockets started',
        );
        resolve();
      });
    });
  }

  setOutboundTarget(ip: string, port: number): void {
    this.targetIp = ip;
    this.targetPort = port;
    this.log.debug({ targetIp: ip, targetPort: port }, 'Configured AudioBridge outbound RTP target');
  }

  enqueuePcm24k(pcm24k: Int16Array): void {
    if (this.closed || pcm24k.length === 0) return;
    this.turnCompleted = false;

    const pcm48k = upsample24kTo48k(pcm24k);
    const combined = new Int16Array(this.outbound48kBuffer.length + pcm48k.length);
    combined.set(this.outbound48kBuffer, 0);
    combined.set(pcm48k, this.outbound48kBuffer.length);

    let offset = 0;
    while (offset + OPUS_48K_FRAME_SAMPLES <= combined.length) {
      const frame = combined.subarray(offset, offset + OPUS_48K_FRAME_SAMPLES);
      offset += OPUS_48K_FRAME_SAMPLES;
      this.pushEncodedFrame(frame);
    }

    this.outbound48kBuffer = combined.slice(offset);
    this.ensurePacerRunning();
  }

  markTurnComplete(): void {
    if (this.closed) return;
    this.turnCompleted = true;

    // Flush trailing partial samples padded with silence so final words are not clipped
    if (this.outbound48kBuffer.length > 0) {
      const padded = new Int16Array(OPUS_48K_FRAME_SAMPLES);
      padded.set(this.outbound48kBuffer, 0);
      this.outbound48kBuffer = new Int16Array(0);
      this.pushEncodedFrame(padded);
    }

    if (this.outboundOpusQueue.length === 0) {
      this.stopPacer();
      this.turnCompleted = false;
      this.isFirstPacketOfTurn = true;
      this.waitingForRebuffer = false;
      this.log.debug('AudioBridge outbound queue already drained on turnComplete');
      this.callbacks.onDrained();
    } else {
      this.ensurePacerRunning();
    }
  }

  interruptOutbound(): void {
    if (this.closed) return;
    this.stopPacer();
    this.outboundOpusQueue.length = 0;
    this.outbound48kBuffer = new Int16Array(0);
    this.turnCompleted = false;
    this.waitingForRebuffer = false;
    this.isFirstPacketOfTurn = true;
    this.log.info('Interrupted and cleared AudioBridge outbound queue');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPacer();
    this.stopInboundMixer();
    this.stopInboundKeepalive();
    this.outboundOpusQueue.length = 0;
    this.outbound48kBuffer = new Int16Array(0);

    const closeSocket = (sock: dgram.Socket | null) =>
      new Promise<void>((resolve) => {
        if (!sock) return resolve();
        try {
          sock.close(() => resolve());
        } catch {
          resolve();
        }
      });

    await Promise.all([closeSocket(this.inboundSocket), closeSocket(this.outboundSocket)]);
    this.inboundSocket = null;
    this.outboundSocket = null;

    const codecsToDispose = new Set<IOpusCodec>([this.codec]);
    for (const stream of this.inboundStreams.values()) {
      if (stream.ownsCodec) {
        codecsToDispose.add(stream.codec);
      }
    }
    this.inboundStreams.clear();
    this.registeredSsrcs.clear();
    for (const codecInstance of codecsToDispose) {
      codecInstance.dispose();
    }

    this.log.info(
      {
        inboundPackets: this.inboundPackets,
        outboundPackets: this.outboundPackets,
        outboundUnderruns: this.outboundUnderruns,
        droppedRtpPackets: this.droppedRtpPackets,
      },
      'Closed AudioBridge',
    );
  }

  private getOrCreateInboundStream(ssrc: number): InboundStreamState {
    let stream = this.inboundStreams.get(ssrc);
    if (!stream) {
      const createdCodec = this.inboundCodecFactory ? this.inboundCodecFactory() : this.codec;
      stream = {
        ssrc,
        codec: createdCodec,
        ownsCodec: Boolean(this.inboundCodecFactory) && createdCodec !== this.codec,
        pending: new Int16Array(0),
        lastPacketAt: Date.now(),
        packetCount: 0,
      };
      this.inboundStreams.set(ssrc, stream);
    }
    return stream;
  }

  private shouldUseDirectInboundPath(now: number): boolean {
    if (this.registeredSsrcs.size > 1 || this.inboundMixTimer) {
      return false;
    }
    let activeCount = 0;
    for (const stream of this.inboundStreams.values()) {
      if (now - stream.lastPacketAt <= this.activeStreamWindowMs || stream.pending.length > 0) {
        activeCount++;
        if (activeCount > 1) return false;
      }
    }
    return true;
  }

  private appendInboundSamples(stream: InboundStreamState, chunk: Int16Array): void {
    const merged = new Int16Array(stream.pending.length + chunk.length);
    merged.set(stream.pending, 0);
    merged.set(chunk, stream.pending.length);
    stream.pending =
      merged.length > MAX_PENDING_16K_SAMPLES
        ? merged.slice(merged.length - MAX_PENDING_16K_SAMPLES)
        : merged;
  }

  private ensureInboundMixerRunning(): void {
    if (this.inboundMixTimer || this.closed) return;
    const intervalNs = BigInt(Math.max(1, this.mixIntervalMs)) * 1_000_000n;
    this.nextInboundMixDueNs = process.hrtime.bigint() + intervalNs;
    const initialDelay = Math.max(1, this.mixIntervalMs - 4);
    this.inboundMixTimer = setTimeout(() => this.runInboundMixTick(), initialDelay);
  }

  private runInboundMixTick(): void {
    this.inboundMixTimer = null;
    if (this.closed) {
      this.stopInboundMixer();
      return;
    }

    const intervalNs = BigInt(Math.max(1, this.mixIntervalMs)) * 1_000_000n;
    const now = process.hrtime.bigint();
    if (this.nextInboundMixDueNs === null) {
      this.nextInboundMixDueNs = now;
    }
    if (now - this.nextInboundMixDueNs > MAX_PACER_CATCHUP_LAG_NS) {
      this.nextInboundMixDueNs = now;
    }

    while (
      !this.closed &&
      now + PACER_EARLY_TOLERANCE_NS >= this.nextInboundMixDueNs
    ) {
      const drainedAny = this.flushMixedFrame();
      this.nextInboundMixDueNs += intervalNs;
      if (!drainedAny) {
        break;
      }
    }

    if (!this.hasPendingInboundSamples()) {
      this.stopInboundMixer();
      return;
    }

    this.inboundMixTimer = setTimeout(
      () => this.runInboundMixTick(),
      computeNextMonotonicDelayMs(this.nextInboundMixDueNs),
    );
  }

  private hasPendingInboundSamples(): boolean {
    for (const stream of this.inboundStreams.values()) {
      if (stream.pending.length > 0) return true;
    }
    return false;
  }

  private stopInboundMixer(): void {
    if (this.inboundMixTimer) {
      clearTimeout(this.inboundMixTimer);
      this.inboundMixTimer = null;
    }
    this.nextInboundMixDueNs = null;
  }

  private scheduleInboundKeepalive(): void {
    this.stopInboundKeepalive();
    if (
      this.closed ||
      this.inboundSilenceThresholdMs <= 0 ||
      this.inboundSilenceKeepaliveMaxMs <= 0 ||
      this.inboundKeepaliveIntervalMs <= 0 ||
      this.inboundStreams.size === 0
    ) {
      return;
    }
    this.nextInboundKeepaliveDueNs =
      process.hrtime.bigint() + BigInt(this.inboundSilenceThresholdMs) * 1_000_000n;
    const initialDelay = Math.max(1, this.inboundSilenceThresholdMs - 4);
    this.inboundKeepaliveTimer = setTimeout(() => this.runInboundKeepaliveTick(), initialDelay);
  }

  private stopInboundKeepalive(): void {
    if (this.inboundKeepaliveTimer) {
      clearTimeout(this.inboundKeepaliveTimer);
      this.inboundKeepaliveTimer = null;
    }
    this.nextInboundKeepaliveDueNs = null;
  }

  private runInboundKeepaliveTick(): void {
    this.inboundKeepaliveTimer = null;
    if (this.closed || this.inboundStreams.size === 0) {
      this.stopInboundKeepalive();
      return;
    }
    if (this.inboundMixTimer || this.hasPendingInboundSamples()) {
      this.scheduleInboundKeepalive();
      return;
    }

    const elapsedSincePacketMs = Date.now() - this.lastInboundPacketAt;
    if (elapsedSincePacketMs < this.inboundSilenceThresholdMs) {
      const remainingMs = this.inboundSilenceThresholdMs - elapsedSincePacketMs;
      this.nextInboundKeepaliveDueNs =
        process.hrtime.bigint() + BigInt(remainingMs) * 1_000_000n;
      this.inboundKeepaliveTimer = setTimeout(
        () => this.runInboundKeepaliveTick(),
        Math.max(1, remainingMs - 2),
      );
      return;
    }

    const intervalNs = BigInt(this.inboundKeepaliveIntervalMs) * 1_000_000n;
    const nowNs = process.hrtime.bigint();
    if (this.nextInboundKeepaliveDueNs === null) {
      this.nextInboundKeepaliveDueNs = nowNs;
    }
    if (nowNs - this.nextInboundKeepaliveDueNs > MAX_PACER_CATCHUP_LAG_NS) {
      this.nextInboundKeepaliveDueNs = nowNs;
    }

    while (
      !this.closed &&
      this.inboundStreams.size > 0 &&
      this.keepaliveEmittedMs < this.inboundSilenceKeepaliveMaxMs &&
      nowNs + PACER_EARLY_TOLERANCE_NS >= this.nextInboundKeepaliveDueNs
    ) {
      this.keepaliveEmittedMs += this.inboundKeepaliveIntervalMs;
      this.nextInboundKeepaliveDueNs += intervalNs;
      this.callbacks.onPcm16k(new Int16Array(INBOUND_MIX_FRAME_SAMPLES), {
        dominantSsrc: null,
        ssrcRms: new Map(),
      });
    }

    if (
      this.closed ||
      this.inboundStreams.size === 0 ||
      this.keepaliveEmittedMs >= this.inboundSilenceKeepaliveMaxMs
    ) {
      this.stopInboundKeepalive();
      return;
    }

    this.inboundKeepaliveTimer = setTimeout(
      () => this.runInboundKeepaliveTick(),
      computeNextMonotonicDelayMs(this.nextInboundKeepaliveDueNs),
    );
  }

  private flushMixedFrame(): boolean {
    if (this.closed) {
      return false;
    }

    const withData: InboundStreamState[] = [];
    let maxPending = 0;
    let newestPacketAt = 0;

    for (const stream of this.inboundStreams.values()) {
      if (stream.pending.length > 0) {
        withData.push(stream);
        if (stream.pending.length > maxPending) maxPending = stream.pending.length;
        if (stream.lastPacketAt > newestPacketAt) newestPacketAt = stream.lastPacketAt;
      }
    }

    if (withData.length === 0) {
      return false;
    }

    const now = Date.now();
    const frameSamples =
      maxPending >= INBOUND_MIX_FRAME_SAMPLES
        ? INBOUND_MIX_FRAME_SAMPLES
        : now - newestPacketAt >= this.mixIntervalMs * 2
          ? maxPending
          : 0;

    if (frameSamples === 0) {
      return false;
    }

    const mixed = new Int16Array(frameSamples);
    for (let i = 0; i < frameSamples; i++) {
      let sum = 0;
      for (const stream of withData) {
        if (i < stream.pending.length) {
          sum += stream.pending[i];
        }
      }
      mixed[i] = sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum;
    }

    const ssrcRms = new Map<number, number>();
    let dominantSsrc: number | null = null;
    let bestRms = -1;
    for (const stream of withData) {
      const rms = computeRms(stream.pending, frameSamples);
      ssrcRms.set(stream.ssrc, rms);
      if (rms >= SPEECH_RMS_FLOOR && rms > bestRms) {
        bestRms = rms;
        dominantSsrc = stream.ssrc;
      }
    }

    for (const stream of withData) {
      stream.pending =
        stream.pending.length > frameSamples ? stream.pending.slice(frameSamples) : new Int16Array(0);
    }

    this.lastInboundPacketAt = now;
    this.keepaliveEmittedMs = 0;
    this.scheduleInboundKeepalive();
    this.callbacks.onPcm16k(mixed, { dominantSsrc, ssrcRms });
    return true;
  }

  private pushEncodedFrame(frame: Int16Array): void {
    const opus = this.codec.encode48kFrame(frame);
    if (!opus) return;
    if (this.isFirstPacketOfTurn && this.outboundOpusQueue.length === 0) {
      this.log.info(
        {
          targetIp: this.targetIp,
          targetPort: this.targetPort,
          opusBytes: opus.length,
          prebufferFrames: this.outboundPrebufferFrames,
        },
        'Queuing AI outbound RTP turn',
      );
    }
    this.outboundOpusQueue.push(opus);
  }

  private ensurePacerRunning(): void {
    if (this.closed || this.pacerTimer || this.outboundOpusQueue.length === 0) return;

    if (!this.turnCompleted) {
      if (this.isFirstPacketOfTurn && this.outboundOpusQueue.length < this.outboundPrebufferFrames) {
        return;
      }
      if (
        this.waitingForRebuffer &&
        this.outboundOpusQueue.length < Math.min(2, this.outboundPrebufferFrames)
      ) {
        return;
      }
    }

    this.waitingForRebuffer = false;
    this.nextPacerDueNs = process.hrtime.bigint();
    this.runPacerTick();
  }

  private runPacerTick(): void {
    this.pacerTimer = null;
    if (this.closed) {
      this.stopPacer();
      return;
    }

    const now = process.hrtime.bigint();
    if (this.nextPacerDueNs === null) {
      this.nextPacerDueNs = now;
    }
    if (now - this.nextPacerDueNs > MAX_PACER_CATCHUP_LAG_NS) {
      this.nextPacerDueNs = now;
    }

    while (
      this.outboundOpusQueue.length > 0 &&
      now + PACER_EARLY_TOLERANCE_NS >= this.nextPacerDueNs
    ) {
      const opus = this.outboundOpusQueue.shift()!;
      const sendNow = process.hrtime.bigint();
      let marker = this.isFirstPacketOfTurn;

      if (this.lastOutboundSentNs !== null) {
        const gapNs = sendNow - this.lastOutboundSentNs;
        if (gapNs >= TALKSPURT_GAP_THRESHOLD_NS) {
          marker = true;
          const elapsedSamples48k = Math.round((Number(gapNs) / 1e9) * 48000);
          const extraSamples = elapsedSamples48k - OPUS_48K_FRAME_SAMPLES;
          if (extraSamples > 0) {
            this.packetizer.advanceTimestamp(extraSamples);
          }
        }
      }

      const packet = this.packetizer.createPacket(opus, marker);
      this.isFirstPacketOfTurn = false;
      if (this.outboundSocket && this.targetIp && this.targetPort) {
        this.outboundSocket.send(packet, this.targetPort, this.targetIp);
        this.outboundPackets++;
      }
      this.lastOutboundSentNs = sendNow;
      this.nextPacerDueNs += OUTBOUND_FRAME_DURATION_NS;
    }

    if (this.outboundOpusQueue.length === 0) {
      this.stopPacer();
      if (this.turnCompleted) {
        this.turnCompleted = false;
        this.isFirstPacketOfTurn = true;
        this.waitingForRebuffer = false;
        this.log.info(
          { outboundPackets: this.outboundPackets, outboundUnderruns: this.outboundUnderruns },
          'AudioBridge outbound turn drained',
        );
        this.callbacks.onDrained();
      } else {
        this.outboundUnderruns++;
        this.waitingForRebuffer = true;
        this.log.debug(
          { outboundUnderruns: this.outboundUnderruns },
          'AudioBridge outbound queue underrun mid-turn; re-buffering',
        );
      }
      return;
    }

    this.pacerTimer = setTimeout(
      () => this.runPacerTick(),
      computeNextMonotonicDelayMs(this.nextPacerDueNs),
    );
  }

  private stopPacer(): void {
    if (this.pacerTimer) {
      clearTimeout(this.pacerTimer);
      this.pacerTimer = null;
    }
    this.nextPacerDueNs = null;
  }
}
