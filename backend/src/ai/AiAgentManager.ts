import crypto from 'node:crypto';
import type { types as mediasoupTypes } from 'mediasoup';
import type { AgentVoice } from '../agents/types.js';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import { RoomError, type RoomManager } from '../mediasoup/RoomManager.js';
import type {
  AiAgentState,
  MediaSourceKind,
  StoredPeer,
  StoredProducer,
} from '../mediasoup/RoomStore.js';
import type { VideoFramePayload } from '../signaling/SignalingServer.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import type { ToolStatusEvent, TranscriptEntry } from '../sessions/types.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import { AudioBridge, SPEECH_RMS_FLOOR, type InboundAudioMeta } from './AudioBridge.js';
import {
  GeminiLiveAgent,
  GoogleGenAiLiveSessionFactory,
  type IGeminiSessionFactory,
} from './GeminiLiveAgent.js';
import { OpusAudioCodec, type IOpusCodec } from './OpusAudioCodec.js';
import type { RoomSpeakingCoordinator } from './RoomSpeakingCoordinator.js';
import { VideoCompositor, type VideoFeedSource } from './VideoCompositor.js';

export const AI_PEER_ID = 'ai-agent';
export const AI_AUDIO_PAYLOAD_TYPE = 111;
export const AI_AUDIO_SSRC = 0x22223333;
const DEFAULT_VIDEO_COMPOSITE_INTERVAL_MS = 1000;
const SPEAKER_ENERGY_WINDOW_MS = 1500;

export function resolveUniquePeerLabels(peers: StoredPeer[]): Map<string, string> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  const used = new Set<string>();

  for (const peer of peers) {
    const base = peer.displayName.trim() || 'Participant';
    const seen = (counts.get(base) ?? 0) + 1;
    counts.set(base, seen);
    let candidate = seen === 1 ? base : `${base} (${seen})`;
    let suffix = seen;
    while (used.has(candidate)) {
      suffix++;
      candidate = `${base} (${suffix})`;
    }
    used.add(candidate);
    labels.set(peer.peerId, candidate);
  }

  return labels;
}

export interface AiAgentManagerCallbacks {
  onStateChange: (state: AiAgentState, message?: string) => void;
  onAiProducerNew: (producer: StoredProducer) => void;
  onAiProducerClosed: (producerId: string, peerId: string) => void;
  onToolStatus?: (event: ToolStatusEvent) => void;
}

export interface AiAgentManagerDeps {
  config: AppConfig;
  roomManager: RoomManager;
  roomId?: string;
  logger?: AppLogger;
  toolRegistry?: ToolRegistry;
  sessionManager?: SessionManager;
  agentId?: string;
  agentName?: string;
  peerId?: string;
  audioSsrc?: number;
  customPrompt?: string;
  voice?: AgentVoice;
  otherActiveAgentNames?: string[];
  speakingCoordinator?: RoomSpeakingCoordinator;
  onAgentTranscript?: (speaker: string, text: string) => void;
  geminiSessionFactoryFactory?: (apiKey: string) => IGeminiSessionFactory;
  codecFactory?: () => IOpusCodec;
  greetingDelayMs?: number;
  videoCompositeIntervalMs?: number;
  inputTranscriptGapMs?: number;
  callbacks: AiAgentManagerCallbacks;
}

export interface SpeakerSummary {
  peerId: string | null;
  label: string | null;
}

interface PendingTranscript {
  id: string;
  speaker: string;
  role: 'user' | 'ai';
  text: string;
  timestamp: number;
  lastUpdatedAt: number;
}

interface InputConsumerEntry {
  consumer: mediasoupTypes.Consumer;
  ssrc?: number;
  peerId?: string;
}

interface SpeakerEnergySample {
  timestamp: number;
  peerEnergies: Map<string, number>;
}

interface ActiveAiResources {
  bridge: AudioBridge;
  agent: GeminiLiveAgent;
  compositor: VideoCompositor;
  compositeTimer: NodeJS.Timeout | null;
  inboundTransport: mediasoupTypes.PlainTransport;
  outboundTransport: mediasoupTypes.PlainTransport;
  outputProducer: mediasoupTypes.Producer;
  inputConsumers: Map<string, InputConsumerEntry>;
  ssrcToPeerId: Map<number, string>;
  recentSpeakerSamples: SpeakerEnergySample[];
  lastSpeakerSummary: SpeakerSummary;
  feedEpoch: Map<string, number>;
  knownVideoProducers: Map<string, { peerId: string; source: VideoFeedSource }>;
  pausedVideoProducers: Set<string>;
  hadActiveVideoFeeds: boolean;
  pendingAllCamerasOffFlush: boolean;
  lastActiveSpeakerPeerId: string | null;
  pendingInputTranscript: PendingTranscript | null;
  pendingOutputTranscript: PendingTranscript | null;
}

/**
 * Coordinates lazy allocation, concurrency locking, simultaneous multi-participant
 * audio subscription, multi-candidate video compositing, entry greeting, and deterministic teardown.
 */
export class AiAgentManager {
  private readonly rootLogger: AppLogger;
  private readonly log: AppLogger;
  private readonly geminiSessionFactoryFactory: (apiKey: string) => IGeminiSessionFactory;
  private readonly codecFactory: () => IOpusCodec;
  private readonly peerId: string;
  private readonly audioSsrc: number;
  private readonly agentName: string;

  private active: ActiveAiResources | null = null;
  private invitePromise: Promise<AiAgentState> | null = null;
  private pendingInputProducers = new Set<string>();
  private cancellingInvite = false;
  private resolveGreetingDelay: (() => void) | null = null;
  private contextSyncChain: Promise<void> = Promise.resolve();
  private compositeFlushChain: Promise<void> = Promise.resolve();
  private transcriptChain: Promise<void> = Promise.resolve();
  private speakerListenerAttached = false;
  private bargeInEnabled = false;

  constructor(private readonly deps: AiAgentManagerDeps) {
    this.rootLogger = deps.logger ?? createSilentLogger();
    this.log = createComponentLogger(this.rootLogger, 'ai.manager');
    this.geminiSessionFactoryFactory =
      deps.geminiSessionFactoryFactory ?? ((apiKey) => new GoogleGenAiLiveSessionFactory(apiKey));
    this.codecFactory = deps.codecFactory ?? (() => new OpusAudioCodec(this.rootLogger));
    this.peerId = deps.peerId ?? AI_PEER_ID;
    this.audioSsrc = deps.audioSsrc ?? AI_AUDIO_SSRC;
    this.agentName = deps.agentName?.trim() || 'AI Assistant';
  }

  sendMeetingContextUpdate(context: string): void {
    this.active?.agent.sendContextUpdate(context);
  }

  async invite(): Promise<AiAgentState> {
    if (this.active) {
      const currentState = this.active.agent.getState();
      this.log.debug({ currentState }, 'AI agent already active; returning current state');
      return currentState;
    }
    if (this.invitePromise) {
      this.log.debug('AI agent invite already in flight; reusing mutex promise');
      return this.invitePromise;
    }

    this.log.info('Inviting Gemini Live AI agent into room');
    this.cancellingInvite = false;
    this.invitePromise = this.spawnAgent().finally(() => {
      this.invitePromise = null;
    });
    return this.invitePromise;
  }

  async remove(): Promise<AiAgentState> {
    this.log.info('Removing Gemini Live AI agent from room');
    this.cancellingInvite = true;
    this.resolveGreetingDelay?.();
    if (this.invitePromise) {
      await this.invitePromise.catch(() => undefined);
    }
    await this.teardown('absent');
    this.cancellingInvite = false;
    return 'absent';
  }

  async handleRoomEmpty(): Promise<void> {
    if (this.active || this.invitePromise) {
      this.log.info('Room empty; tearing down active AI agent');
      await this.remove();
    }
  }

  handleHumanAudioProducer(producerId: string): void {
    if (!this.active) return;
    if (producerId === this.active.outputProducer.id) return;
    this.log.debug({ producerId }, 'Subscribing newly created human audio producer');
    void this.subscribeInputProducer(producerId).catch((err) => {
      this.log.error({ err, producerId }, 'Failed to subscribe human audio producer');
    });
  }

  handleProducerPaused(peerId: string, producerId: string): void {
    const current = this.active;
    if (!current) return;
    current.pausedVideoProducers.add(producerId);

    const known = current.knownVideoProducers.get(producerId);
    if (known) {
      this.evictFeedAndFlush(current, known.peerId, known.source);
      return;
    }

    this.compositeFlushChain = this.compositeFlushChain
      .then(async () => {
        if (this.active !== current || this.cancellingInvite) return;
        const prod = await this.deps.roomManager.store.getProducer(producerId);
        if (!prod || prod.kind !== 'video') return;
        const src = prod.appData.source;
        if (src !== 'webcam' && src !== 'screen') return;
        current.knownVideoProducers.set(producerId, { peerId: prod.peerId, source: src });
        this.evictFeedNow(current, peerId, src);
        await this.doFlushCompositeFrame();
      })
      .catch((err) => {
        this.log.error({ err, peerId, producerId }, 'Failed evicting paused video producer');
      });
  }

  handleProducerResumed(peerId: string, producerId: string): void {
    const current = this.active;
    if (!current) return;
    current.pausedVideoProducers.delete(producerId);
    this.log.debug({ peerId, producerId }, 'Cleared paused state for video producer');
  }

  handleProducerClosed(
    producerId: string,
    peerId?: string,
    source?: MediaSourceKind,
  ): void {
    const current = this.active;
    if (!current) return;

    const entry = current.inputConsumers.get(producerId);
    if (entry) {
      if (!entry.consumer.closed) {
        entry.consumer.close();
      }
      current.inputConsumers.delete(producerId);
      if (typeof entry.ssrc === 'number') {
        current.ssrcToPeerId.delete(entry.ssrc);
        current.bridge.unregisterInboundSsrc(entry.ssrc);
      }
      const remainingInputConsumers = current.inputConsumers.size;
      this.log.info(
        { producerId, remainingInputConsumers },
        'Removed closed participant mic producer from AI input',
      );
    }

    current.pausedVideoProducers.delete(producerId);
    const known = current.knownVideoProducers.get(producerId);
    current.knownVideoProducers.delete(producerId);

    const resolvedPeerId = peerId ?? known?.peerId;
    const resolvedSource =
      source === 'webcam' || source === 'screen' ? source : known?.source;

    if (resolvedPeerId && resolvedSource) {
      this.evictFeedAndFlush(current, resolvedPeerId, resolvedSource);
    }
  }

  handlePeerLeft(peerId: string): void {
    const current = this.active;
    if (!current) return;

    if (current.lastActiveSpeakerPeerId === peerId) {
      current.lastActiveSpeakerPeerId = null;
    }
    for (const sample of current.recentSpeakerSamples) {
      sample.peerEnergies.delete(peerId);
    }
    for (const [ssrc, mappedPeerId] of current.ssrcToPeerId.entries()) {
      if (mappedPeerId === peerId) {
        current.ssrcToPeerId.delete(ssrc);
      }
    }

    this.bumpFeedEpoch(current, peerId, 'webcam');
    this.bumpFeedEpoch(current, peerId, 'screen');
    for (const [prodId, meta] of current.knownVideoProducers.entries()) {
      if (meta.peerId === peerId) {
        current.knownVideoProducers.delete(prodId);
        current.pausedVideoProducers.delete(prodId);
      }
    }

    const removed = current.compositor.evictPeer(peerId);
    if (removed) {
      if (current.compositor.getActiveEntries().length === 0 && current.hadActiveVideoFeeds) {
        current.pendingAllCamerasOffFlush = true;
      }
      this.enqueueCompositeFlush();
    }
  }

  handleVideoFrame(frame: VideoFramePayload): void {
    void this.ingestVideoFrame(frame).catch((err) => {
      this.log.error({ err, peerId: frame.peerId, source: frame.source }, 'Video frame ingestion error');
    });
  }

  async setBargeInEnabled(enabled: boolean): Promise<boolean> {
    this.bargeInEnabled = enabled;
    await this.deps.roomManager.store.setBargeInEnabled(enabled);
    this.active?.agent.setBargeInEnabled(enabled);
    this.log.info({ bargeInEnabled: enabled }, 'AI agent manager updated barge-in setting');
    return enabled;
  }

  getBargeInEnabled(): boolean {
    return this.bargeInEnabled;
  }

  isActiveOrConnecting(): boolean {
    return Boolean(this.active || this.invitePromise);
  }

  async setStandby(standby: boolean): Promise<AiAgentState> {
    const current = this.active;
    if (!current) {
      return 'absent';
    }
    if (standby) {
      current.bridge.interruptOutbound();
      current.recentSpeakerSamples.length = 0;
      const nextState = current.agent.setStandby(true);
      this.log.info({ aiState: nextState }, 'AI agent entered standby');
      return nextState;
    }
    const nextState = current.agent.setStandby(false);
    this.log.info({ aiState: nextState }, 'AI agent resumed from standby');
    return nextState;
  }

  getLastSpeakerSummary(): SpeakerSummary {
    return this.active?.lastSpeakerSummary ?? { peerId: null, label: null };
  }

  private async spawnAgent(): Promise<AiAgentState> {
    const apiKey = this.deps.config.GEMINI_API_KEY;
    if (!apiKey) {
      this.log.warn('Cannot invite AI agent: GEMINI_API_KEY missing');
      throw new RoomError(
        'AI_CONFIG_MISSING',
        'GEMINI_API_KEY is not configured on the backend server',
      );
    }

    const codec = this.codecFactory();
    const router = this.deps.roomManager.getRouter();

    let agent!: GeminiLiveAgent;
    const bridge = new AudioBridge(
      codec,
      {
        onPcm16k: (pcm16k, meta) => {
          const current = this.active;
          if (!current) return;
          const state = agent.getState();
          if (state === 'standby') return;

          const canAcceptAudio =
            state === 'listening' ||
            (this.bargeInEnabled && (state === 'thinking' || state === 'speaking'));

          if (canAcceptAudio && meta) {
            this.recordSpeakerEnergy(current, meta);
            this.enqueueSpeakerSummarySync(current);
          }

          agent.sendAudio16k(pcm16k);
        },
        onDrained: () => {
          agent?.notifyPlaybackDrained();
        },
      },
      {
        payloadType: AI_AUDIO_PAYLOAD_TYPE,
        ssrc: this.audioSsrc,
        inboundCodecFactory: this.codecFactory,
        logger: this.rootLogger,
      },
    );

    const compositor = new VideoCompositor({ logger: this.rootLogger });

    let inboundTransport: mediasoupTypes.PlainTransport | null = null;
    let outboundTransport: mediasoupTypes.PlainTransport | null = null;
    let outputProducer: mediasoupTypes.Producer | null = null;
    let compositeTimer: NodeJS.Timeout | null = null;

    try {
      await bridge.start();

      inboundTransport = await router.createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1' },
        rtcpMux: true,
        comedia: false,
      });
      await inboundTransport.connect({ ip: '127.0.0.1', port: bridge.inboundPort });

      outboundTransport = await router.createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1' },
        rtcpMux: true,
        comedia: true,
      });
      if (typeof outboundTransport.on === 'function') {
        const outId = outboundTransport.id;
        outboundTransport.on('tuple', (tuple) => {
          this.log.info(
            { outboundTransportId: outId, remoteIp: tuple.remoteIp, remotePort: tuple.remotePort },
            'AI outbound PlainTransport tuple locked (comedia)',
          );
        });
      }
      bridge.setOutboundTarget(
        outboundTransport.tuple.localIp,
        outboundTransport.tuple.localPort,
      );

      outputProducer = await outboundTransport.produce({
        kind: 'audio',
        rtpParameters: {
          codecs: [
            {
              mimeType: 'audio/opus',
              payloadType: AI_AUDIO_PAYLOAD_TYPE,
              clockRate: 48000,
              channels: 2,
              parameters: { 'sprop-stereo': 0, useinbandfec: 1 },
            },
          ],
          encodings: [{ ssrc: this.audioSsrc }],
        },
        appData: { source: 'ai-audio', peerId: this.peerId },
      });

      this.log.info(
        {
          inboundTransportId: inboundTransport.id,
          outboundTransportId: outboundTransport.id,
          outputProducerId: outputProducer.id,
          bridgeInboundPort: bridge.inboundPort,
          outboundTargetPort: outboundTransport.tuple.localPort,
        },
        'Allocated AI PlainTransports and outbound producer',
      );

      const initialBargeIn = await this.deps.roomManager.store.getBargeInEnabled();
      this.bargeInEnabled = initialBargeIn;
      const sessionFactory = this.geminiSessionFactoryFactory(apiKey);
      agent = new GeminiLiveAgent(
        this.deps.config,
        sessionFactory,
        {
          onStateChange: (state, message) => {
            void this.deps.roomManager.store.setAiState(state);
            this.deps.callbacks.onStateChange(state, message);
            if (state === 'listening' && this.active?.pendingAllCamerasOffFlush) {
              this.enqueueCompositeFlush();
            }
          },
          onModelAudio24k: (pcm24k) => {
            bridge.enqueuePcm24k(pcm24k);
          },
          onModelTurnComplete: () => {
            bridge.markTurnComplete();
            if (this.active) {
              this.enqueueTranscriptFlush(this.active, 'output');
            }
          },
          onBargeIn: () => {
            bridge.interruptOutbound();
            if (this.active) {
              this.enqueueTranscriptFlush(this.active, 'output');
            }
          },
          onFatalError: (message) => {
            void this.teardown('error', message);
          },
          onToolStatus: (event) => {
            this.deps.callbacks.onToolStatus?.({
              ...event,
              ...(this.deps.agentId ? { agentId: this.deps.agentId } : {}),
              ...(this.deps.agentName ? { agentName: this.agentName } : {}),
            });
          },
          onInputTranscript: (text, finished) => {
            if (this.active) {
              this.enqueueInputTranscript(this.active, text, finished);
            }
          },
          onOutputTranscript: (text, finished) => {
            if (this.active) {
              this.enqueueOutputTranscript(this.active, text, finished);
            }
          },
        },
        this.rootLogger,
        {
          bargeInEnabled: initialBargeIn,
          toolRegistry: this.deps.toolRegistry,
          roomId: this.deps.roomId,
          agentId: this.deps.agentId,
          agentName: this.deps.agentName,
          customPrompt: this.deps.customPrompt,
          voice: this.deps.voice,
          otherActiveAgentNames: this.deps.otherActiveAgentNames,
          speakingCoordinator: this.deps.speakingCoordinator,
        },
      );

      await agent.connect();

      const compositeIntervalMs = Math.max(
        10,
        this.deps.videoCompositeIntervalMs ?? DEFAULT_VIDEO_COMPOSITE_INTERVAL_MS,
      );
      compositeTimer = setInterval(() => {
        this.enqueueCompositeFlush();
      }, compositeIntervalMs);

      this.active = {
        bridge,
        agent,
        compositor,
        compositeTimer,
        inboundTransport,
        outboundTransport,
        outputProducer,
        inputConsumers: new Map(),
        ssrcToPeerId: new Map(),
        recentSpeakerSamples: [],
        lastSpeakerSummary: { peerId: null, label: null },
        feedEpoch: new Map(),
        knownVideoProducers: new Map(),
        pausedVideoProducers: new Set(),
        hadActiveVideoFeeds: false,
        pendingAllCamerasOffFlush: false,
        lastActiveSpeakerPeerId: null,
        pendingInputTranscript: null,
        pendingOutputTranscript: null,
      };

      const storedAiProducer: StoredProducer = {
        producerId: outputProducer.id,
        peerId: this.peerId,
        kind: 'audio',
        appData: { source: 'ai-audio' },
      };
      await this.deps.roomManager.registerExternalProducer(storedAiProducer);
      this.deps.callbacks.onAiProducerNew(storedAiProducer);

      this.attachSpeakerListener();

      const producers = await this.deps.roomManager.store.listProducers();
      for (const p of producers) {
        if (p.kind === 'video' && (p.appData.source === 'webcam' || p.appData.source === 'screen')) {
          this.active.knownVideoProducers.set(p.producerId, {
            peerId: p.peerId,
            source: p.appData.source,
          });
          if (p.paused) {
            this.active.pausedVideoProducers.add(p.producerId);
          }
        }
      }
      const humanAudioProducers = producers.filter(
        (p) => p.kind === 'audio' && p.appData.source !== 'ai-audio',
      );
      await Promise.all(humanAudioProducers.map((p) => this.subscribeInputProducer(p.producerId)));

      const delayMs = this.deps.greetingDelayMs ?? 350;
      if (delayMs > 0 && !this.cancellingInvite) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.resolveGreetingDelay = null;
            resolve();
          };
          const timer = setTimeout(done, delayMs);
          this.resolveGreetingDelay = done;
        });
      }

      if (!this.cancellingInvite && this.active?.agent === agent) {
        const greetingContext = await this.buildGreetingContext();
        if (!this.cancellingInvite && this.active?.agent === agent) {
          agent.sendGreeting(greetingContext || undefined);
        }
      }

      return agent.getState();
    } catch (err) {
      this.log.error({ err }, 'AI agent spawn failed; rolling back resources');
      if (compositeTimer) clearInterval(compositeTimer);
      compositor.clear();
      if (outputProducer && !outputProducer.closed) outputProducer.close();
      if (inboundTransport && !inboundTransport.closed) inboundTransport.close();
      if (outboundTransport && !outboundTransport.closed) outboundTransport.close();
      await bridge.close();
      await this.deps.roomManager.store.setAiState('absent');
      throw err;
    }
  }

  private attachSpeakerListener(): void {
    if (this.speakerListenerAttached) return;
    this.speakerListenerAttached = true;

    this.deps.roomManager.on('speaker:active', (peerId, producerId) => {
      if (!this.active) return;
      if (peerId && peerId !== this.peerId && !peerId.startsWith('ai-agent')) {
        this.active.lastActiveSpeakerPeerId = peerId;
      }
      if (!producerId || producerId === this.active.outputProducer.id) return;
      void this.subscribeInputProducer(producerId).catch((err) => {
        this.log.error({ err, producerId }, 'Failed subscribing speaker input producer');
      });
    });
  }

  private getFeedEpoch(current: ActiveAiResources, peerId: string, source: VideoFeedSource): number {
    return current.feedEpoch.get(`${peerId}:${source}`) ?? 0;
  }

  private bumpFeedEpoch(current: ActiveAiResources, peerId: string, source: VideoFeedSource): void {
    const key = `${peerId}:${source}`;
    current.feedEpoch.set(key, (current.feedEpoch.get(key) ?? 0) + 1);
  }

  private evictFeedNow(
    current: ActiveAiResources,
    peerId: string,
    source: VideoFeedSource,
  ): boolean {
    this.bumpFeedEpoch(current, peerId, source);
    const removed = current.compositor.evictPeerSource(peerId, source);
    if (removed && current.compositor.getActiveEntries().length === 0 && current.hadActiveVideoFeeds) {
      current.pendingAllCamerasOffFlush = true;
    }
    return removed;
  }

  private evictFeedAndFlush(
    current: ActiveAiResources,
    peerId: string,
    source: VideoFeedSource,
  ): void {
    const removed = this.evictFeedNow(current, peerId, source);
    if (removed || current.pendingAllCamerasOffFlush) {
      this.enqueueCompositeFlush();
    }
  }

  private async ingestVideoFrame(frame: VideoFramePayload): Promise<void> {
    const current = this.active;
    if (!current || this.cancellingInvite) return;
    if (current.agent.getState() === 'standby') return;
    const epochBefore = this.getFeedEpoch(current, frame.peerId, frame.source);

    const [peers, producers] = await Promise.all([
      this.deps.roomManager.store.listPeers(),
      this.deps.roomManager.store.listProducers(),
    ]);

    if (this.active !== current || this.cancellingInvite) return;
    if (this.getFeedEpoch(current, frame.peerId, frame.source) !== epochBefore) return;

    for (const prod of producers) {
      if (prod.kind === 'video' && (prod.appData.source === 'webcam' || prod.appData.source === 'screen')) {
        current.knownVideoProducers.set(prod.producerId, {
          peerId: prod.peerId,
          source: prod.appData.source,
        });
      }
    }

    const hasActiveProducer = producers.some(
      (p) =>
        p.peerId === frame.peerId &&
        p.kind === 'video' &&
        p.appData.source === frame.source &&
        !p.paused &&
        !current.pausedVideoProducers.has(p.producerId),
    );
    if (!hasActiveProducer) return;

    const labels = resolveUniquePeerLabels(peers);
    const peerLabel = labels.get(frame.peerId) ?? 'Participant';
    const tileLabel = frame.source === 'screen' ? `${peerLabel} (Screen)` : peerLabel;

    current.compositor.upsertFrame({
      peerId: frame.peerId,
      label: tileLabel,
      source: frame.source,
      jpegBase64: frame.jpegBase64,
    });
    current.pendingAllCamerasOffFlush = false;
  }

  private enqueueCompositeFlush(): void {
    this.compositeFlushChain = this.compositeFlushChain
      .then(() => this.doFlushCompositeFrame())
      .catch((err) => {
        this.log.error({ err }, 'Composite video frame flush error');
      });
  }

  private async doFlushCompositeFrame(): Promise<void> {
    const current = this.active;
    if (!current || this.cancellingInvite) return;
    const state = current.agent.getState();
    const canStreamVideo = state === 'listening' || (this.bargeInEnabled && state === 'speaking');
    if (!canStreamVideo) return;

    const [peers, producers] = await Promise.all([
      this.deps.roomManager.store.listPeers(),
      this.deps.roomManager.store.listProducers(),
    ]);

    if (this.active !== current || this.cancellingInvite) return;
    const latestState = current.agent.getState();
    if (latestState !== 'listening' && !(this.bargeInEnabled && latestState === 'speaking')) {
      return;
    }

    const labels = resolveUniquePeerLabels(peers);
    const activeWebcamPeerIds = new Set(
      producers
        .filter(
          (p) =>
            p.kind === 'video' &&
            p.appData.source === 'webcam' &&
            !p.paused &&
            !current.pausedVideoProducers.has(p.producerId),
        )
        .map((p) => p.peerId),
    );
    const cameraOffNames = peers
      .filter((p) => !activeWebcamPeerIds.has(p.peerId))
      .map((p) => labels.get(p.peerId) ?? p.displayName);

    const activeFeeds = current.compositor.getActiveEntries();
    if (activeFeeds.length > 0) {
      const speakerId = current.lastActiveSpeakerPeerId;
      const speakerName = speakerId ? (labels.get(speakerId) ?? null) : null;
      const rendered = current.compositor.renderComposite({
        activeSpeakerPeerId: speakerId,
        activeSpeakerName: speakerName,
        cameraOffNames,
      });
      if (rendered) {
        current.agent.handleVideoFrame(rendered.jpegBase64);
        current.hadActiveVideoFeeds = true;
        current.pendingAllCamerasOffFlush = false;
      }
      return;
    }

    if (current.hadActiveVideoFeeds || current.pendingAllCamerasOffFlush) {
      const offFrame = current.compositor.renderAllCamerasOffFrame(cameraOffNames);
      current.agent.handleVideoFrame(offFrame.jpegBase64);
      current.hadActiveVideoFeeds = false;
      current.pendingAllCamerasOffFlush = false;
    }
  }

  private async subscribeInputProducer(producerId: string): Promise<void> {
    if (!this.active) return;
    if (producerId === this.active.outputProducer.id) return;
    if (this.active.inputConsumers.has(producerId) || this.pendingInputProducers.has(producerId)) {
      return;
    }

    const router = this.deps.roomManager.getRouter();
    if (!router.canConsume({ producerId, rtpCapabilities: router.rtpCapabilities })) {
      this.log.warn({ producerId }, 'Router cannot consume audio producer for AI input');
      return;
    }

    this.pendingInputProducers.add(producerId);
    try {
      const currentActive = this.active;
      if (!currentActive) return;

      const storedProd = await this.deps.roomManager.store.getProducer(producerId);
      if (storedProd?.appData.source === 'ai-audio') {
        return;
      }
      const consumer = await currentActive.inboundTransport.consume({
        producerId,
        rtpCapabilities: router.rtpCapabilities,
        paused: false,
      });

      if (this.active !== currentActive || this.cancellingInvite) {
        if (!consumer.closed) consumer.close();
        return;
      }

      const ssrc = consumer.rtpParameters?.encodings?.[0]?.ssrc;
      if (typeof ssrc === 'number') {
        currentActive.bridge.registerInboundSsrc(ssrc);
        if (storedProd?.peerId) {
          currentActive.ssrcToPeerId.set(ssrc, storedProd.peerId);
        }
      }

      currentActive.inputConsumers.set(producerId, {
        consumer,
        ssrc,
        peerId: storedProd?.peerId,
      });
      this.log.info(
        {
          producerId,
          consumerId: consumer.id,
          ssrc,
          totalInputConsumers: currentActive.inputConsumers.size,
        },
        'Subscribed AI audio input to participant mic producer',
      );
    } finally {
      this.pendingInputProducers.delete(producerId);
    }
  }

  private recordSpeakerEnergy(current: ActiveAiResources, meta: InboundAudioMeta): void {
    const now = Date.now();
    if (meta.dominantSsrc != null) {
      const domPeer = current.ssrcToPeerId.get(meta.dominantSsrc);
      if (domPeer) {
        current.lastActiveSpeakerPeerId = domPeer;
      }
    }

    const peerEnergies = new Map<string, number>();
    for (const [ssrc, rms] of meta.ssrcRms.entries()) {
      if (rms < SPEECH_RMS_FLOOR) continue;
      const peerId = current.ssrcToPeerId.get(ssrc);
      if (!peerId) continue;
      peerEnergies.set(peerId, (peerEnergies.get(peerId) ?? 0) + rms);
    }

    if (peerEnergies.size > 0) {
      current.recentSpeakerSamples.push({ timestamp: now, peerEnergies });
    }

    const cutoff = now - SPEAKER_ENERGY_WINDOW_MS;
    while (current.recentSpeakerSamples.length > 0 && current.recentSpeakerSamples[0].timestamp < cutoff) {
      current.recentSpeakerSamples.shift();
    }
  }

  private enqueueSpeakerSummarySync(current: ActiveAiResources): void {
    this.contextSyncChain = this.contextSyncChain
      .then(async () => {
        if (this.active !== current || this.cancellingInvite) return;
        await this.resolveAndRecordSpeaker(current);
      })
      .catch((err) => {
        this.log.error({ err }, 'Failed syncing speaker summary');
      });
  }

  private async resolveAndRecordSpeaker(current: ActiveAiResources): Promise<SpeakerSummary> {
    const peers = await this.deps.roomManager.store.listPeers();
    const labels = resolveUniquePeerLabels(peers);

    const now = Date.now();
    const cutoff = now - SPEAKER_ENERGY_WINDOW_MS;
    const aggregated = new Map<string, number>();
    for (const sample of current.recentSpeakerSamples) {
      if (sample.timestamp < cutoff) continue;
      for (const [peerId, energy] of sample.peerEnergies.entries()) {
        if (!labels.has(peerId)) continue;
        aggregated.set(peerId, (aggregated.get(peerId) ?? 0) + energy);
      }
    }

    const ranked = Array.from(aggregated.entries())
      .filter(([, energy]) => energy > 0)
      .sort((a, b) => b[1] - a[1]);

    if (ranked.length > 0) {
      const [primaryPeerId, primaryEnergy] = ranked[0];
      const primaryLabel = labels.get(primaryPeerId) ?? 'Participant';
      const coSpeakers = ranked.filter(([, energy]) => energy >= primaryEnergy * 0.35);
      const summaryLabel =
        coSpeakers.length === 1
          ? primaryLabel
          : `${coSpeakers.map(([pid]) => labels.get(pid) ?? 'Participant').join(', ')} (primary: ${primaryLabel})`;

      current.lastActiveSpeakerPeerId = primaryPeerId;
      current.lastSpeakerSummary = { peerId: primaryPeerId, label: summaryLabel };
      return current.lastSpeakerSummary;
    }

    const fallbackPeerId =
      current.lastActiveSpeakerPeerId && labels.has(current.lastActiveSpeakerPeerId)
        ? current.lastActiveSpeakerPeerId
        : peers.length === 1
          ? peers[0].peerId
          : null;

    current.lastSpeakerSummary = {
      peerId: fallbackPeerId,
      label: fallbackPeerId ? (labels.get(fallbackPeerId) ?? null) : null,
    };
    return current.lastSpeakerSummary;
  }

  private async buildGreetingContext(): Promise<string> {
    const [peers, producers] = await Promise.all([
      this.deps.roomManager.store.listPeers(),
      this.deps.roomManager.store.listProducers(),
    ]);
    if (peers.length === 0) return '';

    const labels = resolveUniquePeerLabels(peers);
    const activeWebcamPeerIds = new Set(
      producers
        .filter((p) => p.kind === 'video' && p.appData.source === 'webcam' && !p.paused)
        .map((p) => p.peerId),
    );
    const roster = peers
      .map((p) => {
        const name = labels.get(p.peerId) ?? p.displayName;
        return `${name} (${activeWebcamPeerIds.has(p.peerId) ? 'camera ON' : 'camera OFF'})`;
      })
      .join(', ');

    return `[Meeting context] Participants in call: ${roster}.`;
  }

  private async teardown(targetState: 'absent' | 'error', message?: string): Promise<void> {
    const current = this.active;
    this.active = null;
    this.pendingInputProducers.clear();

    if (!current) {
      await this.deps.roomManager.store.setAiState(targetState);
      if (targetState === 'error') {
        this.deps.callbacks.onStateChange(targetState, message);
      }
      return;
    }

    this.log.info({ targetState, message }, 'Tearing down AI agent resources');

    await this.transcriptChain
      .then(() => this.flushPendingTranscriptNow(current, 'both'))
      .catch((err) => {
        this.log.error({ err }, 'Failed flushing pending transcript on teardown');
      });

    if (current.compositeTimer) {
      clearInterval(current.compositeTimer);
      current.compositeTimer = null;
    }
    current.compositor.clear();
    current.knownVideoProducers.clear();
    current.pausedVideoProducers.clear();
    current.feedEpoch.clear();
    current.ssrcToPeerId.clear();
    current.recentSpeakerSamples.length = 0;

    for (const entry of current.inputConsumers.values()) {
      if (!entry.consumer.closed) entry.consumer.close();
      if (typeof entry.ssrc === 'number') {
        current.bridge.unregisterInboundSsrc(entry.ssrc);
      }
    }
    current.inputConsumers.clear();

    if (!current.outputProducer.closed) {
      current.outputProducer.close();
    }
    await this.deps.roomManager.unregisterExternalProducer(current.outputProducer.id);
    this.deps.callbacks.onAiProducerClosed(current.outputProducer.id, this.peerId);

    if (!current.inboundTransport.closed) current.inboundTransport.close();
    if (!current.outboundTransport.closed) current.outboundTransport.close();

    current.agent.disconnect();
    await current.bridge.close();

    await this.deps.roomManager.store.setAiState(targetState);
    this.deps.callbacks.onStateChange(targetState, message);
  }

  private async resolveCurrentUserSpeakerLabel(current: ActiveAiResources): Promise<string> {
    if (current.lastSpeakerSummary.label) {
      return current.lastSpeakerSummary.label;
    }
    const peerId = current.lastActiveSpeakerPeerId;
    if (peerId) {
      const peers = await this.deps.roomManager.store.listPeers();
      const labels = resolveUniquePeerLabels(peers);
      const label = labels.get(peerId);
      if (label) return label;
    }
    return 'Participant';
  }

  private async applyTranscriptChunk(
    current: ActiveAiResources,
    kind: 'input' | 'output',
    text: string,
    finished: boolean,
  ): Promise<void> {
    if (kind === 'output' && current.pendingInputTranscript) {
      await this.flushPendingTranscriptNow(current, 'input');
    }

    const now = Date.now();
    if (kind === 'input') {
      await this.resolveAndRecordSpeaker(current);
    }
    const resolvedInputSpeaker =
      kind === 'input' ? await this.resolveCurrentUserSpeakerLabel(current) : null;
    let existing =
      kind === 'input' ? current.pendingInputTranscript : current.pendingOutputTranscript;

    if (kind === 'input' && existing && resolvedInputSpeaker !== null) {
      const gapMs = this.deps.inputTranscriptGapMs ?? 2500;
      if (resolvedInputSpeaker !== existing.speaker || now - existing.lastUpdatedAt >= gapMs) {
        await this.flushPendingTranscriptNow(current, 'input');
        existing = null;
      }
    }

    if (!existing) {
      if (!text.trim()) return;
      const speaker = kind === 'output' ? this.agentName : resolvedInputSpeaker!;
      const created: PendingTranscript = {
        id: crypto.randomUUID(),
        speaker,
        role: kind === 'output' ? 'ai' : 'user',
        text,
        timestamp: now,
        lastUpdatedAt: now,
      };
      if (kind === 'input') {
        current.pendingInputTranscript = created;
      } else {
        current.pendingOutputTranscript = created;
      }
      await this.emitTranscriptEntry(created, finished);
      if (finished) {
        if (kind === 'input') current.pendingInputTranscript = null;
        else {
          current.pendingOutputTranscript = null;
          const cleanText = created.text.trim();
          if (cleanText) {
            this.deps.onAgentTranscript?.(created.speaker, cleanText);
          }
        }
      }
      return;
    }

    existing.text += text;
    existing.lastUpdatedAt = now;
    await this.emitTranscriptEntry(existing, finished);
    if (finished) {
      if (kind === 'input') current.pendingInputTranscript = null;
      else {
        current.pendingOutputTranscript = null;
        const cleanText = existing.text.trim();
        if (cleanText) {
          this.deps.onAgentTranscript?.(existing.speaker, cleanText);
        }
      }
    }
  }

  private async emitTranscriptEntry(pending: PendingTranscript, final: boolean): Promise<void> {
    if (!this.deps.sessionManager) return;
    const entry: TranscriptEntry = {
      id: pending.id,
      speaker: pending.speaker,
      role: pending.role,
      text: final ? pending.text.trim() : pending.text,
      timestamp: pending.timestamp,
      final,
    };
    await this.deps.sessionManager.addTranscriptEntry(entry, this.deps.roomId);
  }

  private enqueueInputTranscript(current: ActiveAiResources, text: string, finished: boolean): void {
    this.transcriptChain = this.transcriptChain
      .then(() => this.applyTranscriptChunk(current, 'input', text, finished))
      .catch((err) => {
        this.log.error({ err }, 'Failed processing input transcript chunk');
      });
  }

  private enqueueOutputTranscript(current: ActiveAiResources, text: string, finished: boolean): void {
    this.transcriptChain = this.transcriptChain
      .then(() => this.applyTranscriptChunk(current, 'output', text, finished))
      .catch((err) => {
        this.log.error({ err }, 'Failed processing output transcript chunk');
      });
  }

  private enqueueTranscriptFlush(current: ActiveAiResources, which: 'input' | 'output' | 'both'): void {
    this.transcriptChain = this.transcriptChain
      .then(() => this.flushPendingTranscriptNow(current, which))
      .catch((err) => {
        this.log.error({ err }, 'Failed flushing pending transcript');
      });
  }

  private async flushPendingTranscriptNow(
    current: ActiveAiResources,
    which: 'input' | 'output' | 'both',
  ): Promise<void> {
    if ((which === 'input' || which === 'both') && current.pendingInputTranscript) {
      const pending = current.pendingInputTranscript;
      current.pendingInputTranscript = null;
      if (pending.text.trim().length > 0) {
        await this.emitTranscriptEntry(pending, true);
        this.deps.onAgentTranscript?.(pending.speaker, pending.text.trim());
      }
    }
    if ((which === 'output' || which === 'both') && current.pendingOutputTranscript) {
      const pending = current.pendingOutputTranscript;
      current.pendingOutputTranscript = null;
      if (pending.text.trim().length > 0) {
        await this.emitTranscriptEntry(pending, true);
        this.deps.onAgentTranscript?.(pending.speaker, pending.text.trim());
      }
    }
  }
}
