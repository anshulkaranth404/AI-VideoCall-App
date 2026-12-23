import crypto from 'node:crypto';
import type { types as mediasoupTypes } from 'mediasoup';
import { AI_PEER_ID, resolveUniquePeerLabels } from '../ai/AiAgentManager.js';
import { AudioBridge } from '../ai/AudioBridge.js';
import { OpusAudioCodec, type IOpusCodec } from '../ai/OpusAudioCodec.js';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type { RoomManager } from '../mediasoup/RoomManager.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import {
  encodePcm16kWav,
  GeminiFlashTranscriber,
  type ITranscriber,
} from './GeminiFlashTranscriber.js';
import { VadUtteranceSegmenter, type CompletedUtterance } from './VadUtteranceSegmenter.js';

export interface RoomTranscriptionServiceDeps {
  roomId: string;
  config: AppConfig;
  roomManager: RoomManager;
  sessionManager: SessionManager;
  transcriber?: ITranscriber;
  codecFactory?: () => IOpusCodec;
  logger?: AppLogger;
}

interface TapConsumerEntry {
  consumer: mediasoupTypes.Consumer;
  peerId: string;
  ssrc?: number;
}

/**
 * Room-scoped always-on participant transcription service.
 * Captures per-SSRC 16 kHz PCM via a dedicated inbound PlainTransport + AudioBridge,
 * segments utterances via RMS VAD, and transcribes them with Gemini Flash.
 */
export class RoomTranscriptionService {
  private readonly rootLogger: AppLogger;
  private readonly log: AppLogger;
  private readonly codecFactory: () => IOpusCodec;
  private readonly transcriber: ITranscriber | null;
  private readonly segmenter: VadUtteranceSegmenter;

  private bridge: AudioBridge | null = null;
  private inboundTransport: mediasoupTypes.PlainTransport | null = null;
  private hangoverTimer: NodeJS.Timeout | null = null;
  private readonly consumers = new Map<string, TapConsumerEntry>();
  private readonly pendingProducers = new Set<string>();
  private readonly ssrcToPeerId = new Map<number, string>();
  private readonly ssrcToFallbackLabel = new Map<number, string>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private readonly abortController = new AbortController();

  private started = false;
  private paused = false;
  private closed = false;

  constructor(private readonly deps: RoomTranscriptionServiceDeps) {
    this.rootLogger = deps.logger ?? createSilentLogger();
    this.log = createComponentLogger(this.rootLogger, 'session.store');
    this.codecFactory = deps.codecFactory ?? (() => new OpusAudioCodec(this.rootLogger));
    this.segmenter = new VadUtteranceSegmenter({
      sampleRate: 16000,
      rmsThreshold: deps.config.TRANSCRIPTION_VAD_RMS_THRESHOLD,
      silenceHangoverMs: deps.config.TRANSCRIPTION_SILENCE_HANGOVER_MS,
      maxUtteranceMs: deps.config.TRANSCRIPTION_MAX_UTTERANCE_MS,
      minUtteranceMs: deps.config.TRANSCRIPTION_MIN_UTTERANCE_MS,
    });

    if (deps.transcriber) {
      this.transcriber = deps.transcriber;
    } else if (deps.config.TRANSCRIPTION_ENABLED && deps.config.GEMINI_API_KEY) {
      this.transcriber = new GeminiFlashTranscriber({
        apiKey: deps.config.GEMINI_API_KEY,
        model: deps.config.GEMINI_TRANSCRIPTION_MODEL,
        languageCode: deps.config.GEMINI_LANGUAGE_CODE,
        logger: this.rootLogger,
      });
    } else {
      this.transcriber = null;
    }
  }

  isEnabled(): boolean {
    return this.deps.config.TRANSCRIPTION_ENABLED && this.transcriber !== null;
  }

  async start(): Promise<void> {
    if (this.closed || this.started || !this.isEnabled()) return;
    this.started = true;

    const router = await this.deps.roomManager.getRouter();
    const bridge = new AudioBridge(
      this.codecFactory(),
      {
        onPcm16k: () => undefined,
        onSsrcPcm16k: (ssrc, pcm16k) => {
          this.handlePcmFrame(ssrc, pcm16k);
        },
        onDrained: () => undefined,
      },
      {
        inboundCodecFactory: this.codecFactory,
        logger: this.rootLogger,
      },
    );

    await bridge.start();
    const inboundTransport = await router.createPlainTransport({
      listenIp: { ip: '127.0.0.1' },
      rtcpMux: true,
      comedia: false,
    });
    await inboundTransport.connect({
      ip: '127.0.0.1',
      port: bridge.inboundPort,
    });

    if (this.closed) {
      if (!inboundTransport.closed) inboundTransport.close();
      await bridge.close();
      return;
    }

    this.bridge = bridge;
    this.inboundTransport = inboundTransport;

    this.hangoverTimer = setInterval(() => {
      if (this.closed || this.paused) return;
      for (const utterance of this.segmenter.flushExpired()) {
        this.dispatchUtterance(utterance);
      }
    }, 250);

    const producers = await this.deps.roomManager.store.listProducers();
    const humanAudioProducers = producers.filter(
      (p) => p.kind === 'audio' && p.peerId !== AI_PEER_ID,
    );
    await Promise.all(humanAudioProducers.map((p) => this.subscribeProducer(p.producerId)));
  }

  handleProducerNew(peerId: string, producerId: string, kind: 'audio' | 'video'): void {
    if (this.closed || !this.started || kind !== 'audio' || peerId === AI_PEER_ID) return;
    void this.subscribeProducer(producerId).catch((err) => {
      this.log.warn({ err, roomId: this.deps.roomId, producerId }, 'Failed subscribing audio tap');
    });
  }

  async handleProducerClosed(producerId: string): Promise<void> {
    this.pendingProducers.delete(producerId);
    const entry = this.consumers.get(producerId);
    if (!entry) return;
    this.consumers.delete(producerId);

    if (typeof entry.ssrc === 'number') {
      const flushed = this.segmenter.flushSsrc(entry.ssrc);
      if (flushed && !this.paused) {
        this.dispatchUtterance(flushed, this.ssrcToFallbackLabel.get(entry.ssrc));
      }
      this.segmenter.clearSsrc(entry.ssrc);
      this.bridge?.unregisterInboundSsrc(entry.ssrc);
      this.ssrcToPeerId.delete(entry.ssrc);
    }

    if (!entry.consumer.closed) {
      entry.consumer.close();
    }
  }

  async setPaused(paused: boolean): Promise<void> {
    if (this.closed || this.paused === paused) return;
    if (paused) {
      for (const utterance of this.segmenter.flushAll()) {
        this.dispatchUtterance(utterance);
      }
    }
    this.paused = paused;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.hangoverTimer) {
      clearInterval(this.hangoverTimer);
      this.hangoverTimer = null;
    }

    for (const utterance of this.segmenter.flushAll()) {
      if (!this.paused) {
        this.dispatchUtterance(utterance);
      }
    }

    this.abortController.abort();
    this.pendingProducers.clear();

    for (const entry of this.consumers.values()) {
      if (!entry.consumer.closed) entry.consumer.close();
      if (typeof entry.ssrc === 'number') {
        this.bridge?.unregisterInboundSsrc(entry.ssrc);
      }
    }
    this.consumers.clear();
    this.ssrcToPeerId.clear();

    if (this.inboundTransport && !this.inboundTransport.closed) {
      this.inboundTransport.close();
    }
    this.inboundTransport = null;

    if (this.bridge) {
      await this.bridge.close();
      this.bridge = null;
    }
  }

  /** Exposed for deterministic unit testing without UDP RTP sockets. */
  ingestPcmFrameForTest(ssrc: number, pcm16k: Int16Array, nowMs?: number): void {
    this.handlePcmFrame(ssrc, pcm16k, nowMs);
  }

  /** Exposed for deterministic unit testing. */
  async waitForIdleForTest(): Promise<void> {
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks]);
    }
  }

  private handlePcmFrame(ssrc: number, pcm16k: Int16Array, nowMs?: number): void {
    if (this.closed || this.paused || !this.transcriber) return;
    const completed = this.segmenter.pushFrame(ssrc, pcm16k, nowMs);
    for (const utterance of completed) {
      this.dispatchUtterance(utterance);
    }
  }

  private dispatchUtterance(utterance: CompletedUtterance, fallbackLabel?: string): void {
    if (this.closed || !this.transcriber) return;
    const transcriber = this.transcriber;
    const cachedLabel = fallbackLabel ?? this.ssrcToFallbackLabel.get(utterance.ssrc);

    const task = (async () => {
      try {
        const wav = encodePcm16kWav(utterance.pcm16k);
        const text = (await transcriber.transcribe(wav, this.abortController.signal)).trim();
        if (!text || this.closed) return;

        const speaker = await this.resolveSpeakerLabel(utterance.ssrc, cachedLabel);
        if (this.closed) return;

        await this.deps.sessionManager.addTranscriptEntry(
          {
            id: crypto.randomUUID(),
            speaker,
            role: 'user',
            text,
            timestamp: utterance.startedAtMs,
            final: true,
          },
          this.deps.roomId,
        );
      } catch (err) {
        this.log.warn(
          { err, roomId: this.deps.roomId, ssrc: utterance.ssrc },
          'Failed transcribing participant utterance',
        );
      }
    })();

    this.inFlightTasks.add(task);
    void task.finally(() => {
      this.inFlightTasks.delete(task);
    });
  }

  private async resolveSpeakerLabel(ssrc: number, cachedLabel?: string): Promise<string> {
    const peerId = this.ssrcToPeerId.get(ssrc);
    if (peerId) {
      const peers = await this.deps.roomManager.store.listPeers();
      const labels = resolveUniquePeerLabels(peers);
      const liveLabel = labels.get(peerId);
      if (liveLabel) {
        this.ssrcToFallbackLabel.set(ssrc, liveLabel);
        return liveLabel;
      }
    }
    return cachedLabel ?? 'Participant';
  }

  private async subscribeProducer(producerId: string): Promise<void> {
    if (
      this.closed ||
      !this.inboundTransport ||
      !this.bridge ||
      this.consumers.has(producerId) ||
      this.pendingProducers.has(producerId)
    ) {
      return;
    }

    this.pendingProducers.add(producerId);
    try {
      const storedProducer = await this.deps.roomManager.store.getProducer(producerId);
      if (
        !storedProducer ||
        storedProducer.kind !== 'audio' ||
        storedProducer.peerId === AI_PEER_ID
      ) {
        return;
      }

      const router = await this.deps.roomManager.getRouter();
      const consumer = await this.inboundTransport.consume({
        producerId,
        rtpCapabilities: router.rtpCapabilities,
        paused: false,
      });

      const ssrc = consumer.rtpParameters.encodings?.[0]?.ssrc;

      if (this.closed || !this.bridge) {
        if (!consumer.closed) consumer.close();
        return;
      }

      if (typeof ssrc === 'number') {
        this.ssrcToPeerId.set(ssrc, storedProducer.peerId);
        this.bridge.registerInboundSsrc(ssrc);
        const peers = await this.deps.roomManager.store.listPeers();
        const label = resolveUniquePeerLabels(peers).get(storedProducer.peerId);
        if (label) {
          this.ssrcToFallbackLabel.set(ssrc, label);
        }
      }

      const entry: TapConsumerEntry = { consumer, peerId: storedProducer.peerId, ssrc };
      this.consumers.set(producerId, entry);
      consumer.on('producerclose', () => {
        void this.handleProducerClosed(producerId);
      });
      await consumer.resume();
    } finally {
      this.pendingProducers.delete(producerId);
    }
  }
}
