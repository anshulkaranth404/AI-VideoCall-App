import { Device, type types as msTypes } from 'mediasoup-client';
import type { MediaSourceKind, ProducerInfo, SignalingClient } from './signaling';

export const VP8_SIMULCAST_ENCODINGS: msTypes.RtpEncodingParameters[] = [
  { rid: 'r0', maxBitrate: 150_000, scaleResolutionDownBy: 4 },
  { rid: 'r1', maxBitrate: 450_000, scaleResolutionDownBy: 2 },
  { rid: 'r2', maxBitrate: 1_500_000, scaleResolutionDownBy: 1 },
];

export interface RemoteTrackEvent {
  consumerId: string;
  producerId: string;
  peerId: string;
  kind: 'audio' | 'video';
  source: MediaSourceKind;
  track: MediaStreamTrack;
}

export interface MediasoupClientOptions {
  deviceFactory?: () => msTypes.Device;
  onRemoteTrack?: (event: RemoteTrackEvent) => void;
  onRemoteTrackClosed?: (producerId: string, peerId: string, source: MediaSourceKind) => void;
  onTransportStateChange?: (direction: 'send' | 'recv', state: string) => void;
}

interface TrackedConsumer {
  consumer: msTypes.Consumer;
  producerId: string;
  peerId: string;
  source: MediaSourceKind;
}

/**
 * Manages client-side MediaSoup Device, Send/Recv transports, Opus DTX/FEC mic
 * production, 3-layer VP8 simulcast webcam, screen sharing, and adaptive layer consumers.
 */
export class MediasoupClient {
  private device: msTypes.Device | null = null;
  private sendTransport: msTypes.Transport | null = null;
  private recvTransport: msTypes.Transport | null = null;

  private micProducer: msTypes.Producer | null = null;
  private camProducer: msTypes.Producer | null = null;
  private screenProducer: msTypes.Producer | null = null;
  private readonly consumersByProducer = new Map<string, TrackedConsumer>();
  private readonly pendingConsumerProducers = new Set<string>();
  private readonly queuedProducers: ProducerInfo[] = [];

  constructor(
    private readonly signaling: SignalingClient,
    private readonly options: MediasoupClientOptions = {},
  ) {}

  async init(routerRtpCapabilities: msTypes.RtpCapabilities): Promise<void> {
    const device = this.options.deviceFactory?.() ?? new Device();
    await device.load({ routerRtpCapabilities });
    this.device = device;

    const sendParams = await this.signaling.createTransport('send');
    this.sendTransport = device.createSendTransport({
      id: sendParams.id,
      iceParameters: sendParams.iceParameters,
      iceCandidates: sendParams.iceCandidates,
      dtlsParameters: sendParams.dtlsParameters,
      ...(sendParams.iceServers ? { iceServers: sendParams.iceServers } : {}),
    });
    this.attachTransportStateLogging(this.sendTransport, 'send');

    this.sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
      this.signaling
        .connectTransport(sendParams.id, dtlsParameters)
        .then(callback)
        .catch(errback);
    });

    this.sendTransport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
      const typedAppData = appData as { source?: string; initialPaused?: boolean } | undefined;
      const source = (typedAppData?.source ?? 'mic') as 'mic' | 'webcam' | 'screen';
      this.signaling
        .createProducer({
          transportId: sendParams.id,
          kind,
          rtpParameters,
          appData: { source },
          ...(typedAppData?.initialPaused ? { paused: true } : {}),
        })
        .then(({ producerId }) => callback({ id: producerId }))
        .catch(errback);
    });

    const recvParams = await this.signaling.createTransport('recv');
    this.recvTransport = device.createRecvTransport({
      id: recvParams.id,
      iceParameters: recvParams.iceParameters,
      iceCandidates: recvParams.iceCandidates,
      dtlsParameters: recvParams.dtlsParameters,
      ...(recvParams.iceServers ? { iceServers: recvParams.iceServers } : {}),
    });
    this.attachTransportStateLogging(this.recvTransport, 'recv');

    this.recvTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
      this.signaling
        .connectTransport(recvParams.id, dtlsParameters)
        .then(callback)
        .catch(errback);
    });

    if (this.queuedProducers.length > 0) {
      const queued = this.queuedProducers.splice(0);
      await Promise.all(
        queued.map((info) =>
          this.consumeProducer(info).catch((err) => {
            console.error('[MediasoupClient] Failed queued consume', info.producerId, err);
          }),
        ),
      );
    }
  }

  async startMedia(
    audioTrack: MediaStreamTrack | null,
    videoTrack: MediaStreamTrack | null,
    initialMuted?: { micMuted?: boolean; camMuted?: boolean },
  ): Promise<void> {
    if (!this.sendTransport) {
      throw new Error('MediasoupClient not initialized');
    }

    if (audioTrack) {
      const micMuted = Boolean(initialMuted?.micMuted);
      this.micProducer = await this.sendTransport.produce({
        track: audioTrack,
        stopTracks: false,
        codecOptions: { opusDtx: false, opusFec: true },
        appData: { source: 'mic', ...(micMuted ? { initialPaused: true } : {}) },
      });
      if (micMuted) {
        this.micProducer.pause();
      }
    }

    if (videoTrack) {
      const camMuted = Boolean(initialMuted?.camMuted);
      this.camProducer = await this.sendTransport.produce({
        track: videoTrack,
        stopTracks: false,
        encodings: VP8_SIMULCAST_ENCODINGS,
        codecOptions: { videoGoogleStartBitrate: 1000 },
        appData: { source: 'webcam', ...(camMuted ? { initialPaused: true } : {}) },
      });
      if (camMuted) {
        this.camProducer.pause();
      }
    }
  }

  async setMicMuted(muted: boolean): Promise<void> {
    if (!this.micProducer) return;
    if (muted) {
      this.micProducer.pause();
      await this.signaling.pauseProducer(this.micProducer.id);
    } else {
      this.micProducer.resume();
      await this.signaling.resumeProducer(this.micProducer.id);
    }
  }

  async setCamMuted(muted: boolean): Promise<void> {
    if (!this.camProducer) return;
    if (muted) {
      this.camProducer.pause();
      await this.signaling.pauseProducer(this.camProducer.id);
    } else {
      this.camProducer.resume();
      await this.signaling.resumeProducer(this.camProducer.id);
    }
  }

  async replaceAudioTrack(track: MediaStreamTrack | null): Promise<void> {
    if (!this.micProducer) return;
    await this.micProducer.replaceTrack({ track });
  }

  async replaceVideoTrack(track: MediaStreamTrack | null): Promise<void> {
    if (!this.camProducer) return;
    await this.camProducer.replaceTrack({ track });
  }

  async startScreenShare(track: MediaStreamTrack): Promise<void> {
    if (!this.sendTransport) {
      throw new Error('MediasoupClient not initialized');
    }
    if (this.screenProducer) {
      await this.stopScreenShare();
    }
    this.screenProducer = await this.sendTransport.produce({
      track,
      stopTracks: false,
      encodings: [{ maxBitrate: 2_000_000 }],
      appData: { source: 'screen' },
    });
  }

  async stopScreenShare(): Promise<void> {
    if (!this.screenProducer) return;
    const id = this.screenProducer.id;
    this.screenProducer.close();
    this.screenProducer = null;
    await this.signaling.closeProducer(id).catch(() => undefined);
  }

  async consumeProducer(info: ProducerInfo): Promise<void> {
    if (!this.device || !this.recvTransport) {
      if (!this.queuedProducers.some((p) => p.producerId === info.producerId)) {
        this.queuedProducers.push(info);
      }
      return;
    }
    if (
      this.consumersByProducer.has(info.producerId) ||
      this.pendingConsumerProducers.has(info.producerId)
    ) {
      return;
    }

    this.pendingConsumerProducers.add(info.producerId);
    try {
      const data = await this.signaling.createConsumer({
        transportId: this.recvTransport.id,
        producerId: info.producerId,
        rtpCapabilities: this.device.rtpCapabilities,
      });

      const consumer = await this.recvTransport.consume({
        id: data.consumerId,
        producerId: data.producerId,
        kind: data.kind,
        rtpParameters: data.rtpParameters,
      });

      this.consumersByProducer.set(info.producerId, {
        consumer,
        producerId: info.producerId,
        peerId: data.peerId,
        source: data.appData.source,
      });

      await this.signaling.resumeConsumer(consumer.id);

      this.options.onRemoteTrack?.({
        consumerId: consumer.id,
        producerId: info.producerId,
        peerId: data.peerId,
        kind: data.kind,
        source: data.appData.source,
        track: consumer.track,
      });
    } finally {
      this.pendingConsumerProducers.delete(info.producerId);
    }
  }

  removeRemoteProducer(producerId: string): void {
    const queuedIdx = this.queuedProducers.findIndex((p) => p.producerId === producerId);
    if (queuedIdx !== -1) {
      this.queuedProducers.splice(queuedIdx, 1);
    }
    const tracked = this.consumersByProducer.get(producerId);
    if (!tracked) return;
    if (!tracked.consumer.closed) {
      tracked.consumer.close();
    }
    this.consumersByProducer.delete(producerId);
    this.options.onRemoteTrackClosed?.(producerId, tracked.peerId, tracked.source);
  }

  async setPreferredLayers(
    consumerId: string,
    spatialLayer: number,
    temporalLayer?: number,
  ): Promise<void> {
    await this.signaling.setPreferredLayers(consumerId, spatialLayer, temporalLayer);
  }

  async dispose(): Promise<void> {
    this.queuedProducers.length = 0;
    this.pendingConsumerProducers.clear();
    for (const tracked of this.consumersByProducer.values()) {
      if (!tracked.consumer.closed) tracked.consumer.close();
    }
    this.consumersByProducer.clear();

    if (this.micProducer && !this.micProducer.closed) this.micProducer.close();
    if (this.camProducer && !this.camProducer.closed) this.camProducer.close();
    if (this.screenProducer && !this.screenProducer.closed) this.screenProducer.close();
    this.micProducer = null;
    this.camProducer = null;
    this.screenProducer = null;

    if (this.sendTransport && !this.sendTransport.closed) this.sendTransport.close();
    if (this.recvTransport && !this.recvTransport.closed) this.recvTransport.close();
    this.sendTransport = null;
    this.recvTransport = null;
  }

  private attachTransportStateLogging(
    transport: msTypes.Transport,
    direction: 'send' | 'recv',
  ): void {
    if (typeof transport.on !== 'function') return;
    transport.on('connectionstatechange', (state: string) => {
      if (state === 'failed' || state === 'disconnected') {
        console.warn(`[MediasoupClient] ${direction} transport state -> ${state}`);
      } else {
        console.info(`[MediasoupClient] ${direction} transport state -> ${state}`);
      }
      this.options.onTransportStateChange?.(direction, state);
    });
  }
}
