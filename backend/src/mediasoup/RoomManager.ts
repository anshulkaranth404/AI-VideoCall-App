import { EventEmitter } from 'node:events';
import os from 'node:os';
import type { types as mediasoupTypes } from 'mediasoup';
import type { RoomRole } from '../auth/types.js';
import type { AppConfig, IceServerConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type {
  AiAgentState,
  MediaSourceKind,
  RoomStore,
  StoredPeer,
  StoredProducer,
} from './RoomStore.js';
import type { WorkerPool } from './WorkerPool.js';

export const ROUTER_MEDIA_CODECS: mediasoupTypes.RouterRtpCodecCapability[] = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    clockRate: 48000,
    channels: 2,
    parameters: {
      useinbandfec: 1,
      usedtx: 1,
    },
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: {
      'x-google-start-bitrate': 1000,
    },
  },
];

interface PeerMediaState {
  peerId: string;
  displayName: string;
  transports: Map<string, mediasoupTypes.WebRtcTransport>;
  producers: Map<string, mediasoupTypes.Producer>;
  consumers: Map<string, mediasoupTypes.Consumer>;
}

export class RoomError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RoomError';
  }
}

export interface JoinPeerResult {
  peerId: string;
  rtpCapabilities: mediasoupTypes.RtpCapabilities;
  peers: StoredPeer[];
  existingProducers: StoredProducer[];
  aiState: AiAgentState;
}

export interface CreatedTransportInfo {
  id: string;
  iceParameters: mediasoupTypes.IceParameters;
  iceCandidates: mediasoupTypes.IceCandidate[];
  dtlsParameters: mediasoupTypes.DtlsParameters;
  iceServers?: IceServerConfig[];
}

export interface PipeEndpointInfo {
  transportId: string;
  localIp: string;
  localPort: number;
}

function isRfc1918PrivateIpv4(ip: string): boolean {
  return (
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

/**
 * Resolves MediaSoup WebRTC transport listenInfos.
 * In local development (`MEDIASOUP_LISTEN_IP === '0.0.0.0'` and `ANNOUNCED_IP === '127.0.0.1'`),
 * Windows/Chrome binds WebRTC sockets on LAN IPv4 interfaces first and rejects cross-adapter
 * UDP to `127.0.0.1` with `EADDRNOTAVAIL`. Discovering up to 2 LAN IPv4 addresses ahead of the
 * `127.0.0.1` fallback ensures both localhost and LAN peers establish ICE cleanly.
 */
export function resolveWebRtcListenInfos(
  config: AppConfig,
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): mediasoupTypes.TransportListenInfo[] {
  if (config.MEDIASOUP_LISTEN_IP !== '0.0.0.0' || config.ANNOUNCED_IP !== '127.0.0.1') {
    return [
      { protocol: 'udp', ip: config.MEDIASOUP_LISTEN_IP, announcedAddress: config.ANNOUNCED_IP },
      { protocol: 'tcp', ip: config.MEDIASOUP_LISTEN_IP, announcedAddress: config.ANNOUNCED_IP },
    ];
  }

  const seen = new Set<string>();
  const lanIps: string[] = [];
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (
        entry.family === 'IPv4' &&
        !entry.internal &&
        !entry.address.startsWith('169.254.') &&
        !seen.has(entry.address)
      ) {
        seen.add(entry.address);
        lanIps.push(entry.address);
      }
    }
  }

  lanIps.sort((a, b) => Number(isRfc1918PrivateIpv4(b)) - Number(isRfc1918PrivateIpv4(a)));
  const selectedIps = [...lanIps.slice(0, 2), '127.0.0.1'];

  const listenInfos: mediasoupTypes.TransportListenInfo[] = [];
  for (const announcedAddress of selectedIps) {
    listenInfos.push({ protocol: 'udp', ip: '0.0.0.0', announcedAddress });
    listenInfos.push({ protocol: 'tcp', ip: '0.0.0.0', announcedAddress });
  }
  return listenInfos;
}

export interface RoomManagerEvents {
  'speaker:active': [peerId: string | null, producerId: string | null];
}

/**
 * Manages the single `default` MediaSoup Router, AudioLevelObserver,
 * per-peer WebRTC transports/producers/consumers, and PipeTransport hooks.
 */
export class RoomManager extends EventEmitter<RoomManagerEvents> {
  private router?: mediasoupTypes.Router;
  private audioLevelObserver?: mediasoupTypes.AudioLevelObserver;
  private readonly peerStates = new Map<string, PeerMediaState>();
  private readonly pipeTransports = new Map<string, mediasoupTypes.PipeTransport>();
  private readonly ignoredObserverProducerIds = new Set<string>();
  private readonly log: AppLogger;

  constructor(
    private readonly config: AppConfig,
    private readonly workerPool: WorkerPool,
    public readonly store: RoomStore,
    logger: AppLogger = createSilentLogger(),
  ) {
    super();
    this.log = createComponentLogger(logger, 'mediasoup.room-manager');
  }

  async init(): Promise<void> {
    if (this.router) return;
    const worker = this.workerPool.getNextWorker();
    this.router = await worker.createRouter({ mediaCodecs: ROUTER_MEDIA_CODECS });

    this.audioLevelObserver = await this.router.createAudioLevelObserver({
      maxEntries: 1,
      threshold: -65,
      interval: 400,
    });

    this.log.info(
      { routerId: this.router.id, audioLevelObserverId: this.audioLevelObserver.id },
      'Initialized default MediaSoup router and AudioLevelObserver',
    );

    this.audioLevelObserver.on('volumes', (volumes) => {
      const loudest = volumes[0];
      if (!loudest) return;
      const producerId = loudest.producer.id;
      if (this.ignoredObserverProducerIds.has(producerId)) return;
      const owner = this.findProducerOwner(producerId);
      if (owner) {
        this.log.debug({ peerId: owner, producerId, volume: loudest.volume }, 'Active speaker detected');
        this.emit('speaker:active', owner, producerId);
      }
    });

    this.audioLevelObserver.on('silence', () => {
      this.log.debug('Room audio level silence');
      this.emit('speaker:active', null, null);
    });
  }

  getRouter(): mediasoupTypes.Router {
    if (!this.router) {
      throw new RoomError('ROOM_NOT_INITIALIZED', 'RoomManager has not been initialized');
    }
    return this.router;
  }

  getRtpCapabilities(): mediasoupTypes.RtpCapabilities {
    return this.getRouter().rtpCapabilities;
  }

  getPeerCount(): number {
    return this.peerStates.size;
  }

  async joinPeer(
    peerId: string,
    displayName: string,
    clientId?: string,
    extra?: { userId?: string; roomRole?: RoomRole },
  ): Promise<JoinPeerResult> {
    const existingPeers = await this.store.listPeers();
    const existingProducers = await this.store.listProducers();
    const aiState = await this.store.getAiState();

    await this.store.addPeer({
      peerId,
      displayName,
      ...(clientId ? { clientId } : {}),
      ...(extra?.userId ? { userId: extra.userId } : {}),
      roomRole: extra?.roomRole ?? 'participant',
      joinedAt: Date.now(),
    });
    this.peerStates.set(peerId, {
      peerId,
      displayName,
      transports: new Map(),
      producers: new Map(),
      consumers: new Map(),
    });
    this.log.info(
      { peerId, displayName, existingPeers: existingPeers.length },
      'Peer joined room manager',
    );

    return {
      peerId,
      rtpCapabilities: this.getRtpCapabilities(),
      peers: existingPeers,
      existingProducers,
      aiState,
    };
  }

  async leavePeer(peerId: string): Promise<string[]> {
    const state = this.peerStates.get(peerId);
    const closedProducerIds: string[] = [];

    if (state) {
      for (const consumer of state.consumers.values()) {
        if (!consumer.closed) consumer.close();
      }
      for (const producer of state.producers.values()) {
        closedProducerIds.push(producer.id);
        this.ignoredObserverProducerIds.delete(producer.id);
        if (!producer.closed) producer.close();
      }
      for (const transport of state.transports.values()) {
        if (!transport.closed) transport.close();
      }
      this.peerStates.delete(peerId);
    }

    await this.store.removePeer(peerId);
    this.log.info({ peerId, closedProducers: closedProducerIds.length }, 'Peer left room manager');
    return closedProducerIds;
  }

  async createWebRtcTransport(
    peerId: string,
    direction: 'send' | 'recv',
  ): Promise<CreatedTransportInfo> {
    const peer = this.requirePeer(peerId);
    const router = this.getRouter();

    const transport = await router.createWebRtcTransport({
      listenInfos: resolveWebRtcListenInfos(this.config),
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
      initialAvailableOutgoingBitrate: 1_000_000,
      appData: { peerId, direction },
    });

    if (typeof transport.on === 'function') {
      transport.on('icestatechange', (iceState) => {
        this.log.info(
          { peerId, transportId: transport.id, direction, iceState },
          'WebRTC transport ICE state changed',
        );
      });
      transport.on('dtlsstatechange', (dtlsState) => {
        this.log.info(
          { peerId, transportId: transport.id, direction, dtlsState },
          'WebRTC transport DTLS state changed',
        );
      });
      transport.on('iceselectedtuplechange', (tuple) => {
        this.log.info(
          {
            peerId,
            transportId: transport.id,
            direction,
            protocol: tuple.protocol,
            localIp: tuple.localIp,
            localPort: tuple.localPort,
            remoteIp: tuple.remoteIp,
            remotePort: tuple.remotePort,
          },
          'WebRTC transport ICE tuple selected',
        );
      });
    }

    peer.transports.set(transport.id, transport);
    this.log.info(
      {
        peerId,
        transportId: transport.id,
        direction,
        candidates: transport.iceCandidates.map((c) => `${c.protocol}:${c.address}:${c.port}`),
      },
      'WebRTC transport created',
    );

    return {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
      ...(this.config.ICE_SERVERS.length > 0 ? { iceServers: this.config.ICE_SERVERS } : {}),
    };
  }

  async connectTransport(
    peerId: string,
    transportId: string,
    dtlsParameters: mediasoupTypes.DtlsParameters,
  ): Promise<void> {
    const transport = this.requirePeerTransport(peerId, transportId);
    await transport.connect({ dtlsParameters });
    this.log.info({ peerId, transportId }, 'WebRTC transport DTLS connected');
  }

  async createProducer(
    peerId: string,
    transportId: string,
    kind: 'audio' | 'video',
    rtpParameters: mediasoupTypes.RtpParameters,
    appData: { source: Exclude<MediaSourceKind, 'ai-audio'> },
    options?: { paused?: boolean },
  ): Promise<StoredProducer> {
    const peer = this.requirePeer(peerId);
    const transport = this.requirePeerTransport(peerId, transportId);
    const initialPaused = Boolean(options?.paused);

    const producer = await transport.produce({
      kind,
      rtpParameters,
      paused: initialPaused,
      appData: { ...appData, peerId },
    });

    if (initialPaused && !producer.paused) {
      await producer.pause();
    }

    peer.producers.set(producer.id, producer);

    const stored: StoredProducer = {
      producerId: producer.id,
      peerId,
      kind,
      appData: { source: appData.source },
      paused: initialPaused,
    };
    await this.store.addProducer(stored);

    if (kind === 'audio' && this.audioLevelObserver) {
      await this.audioLevelObserver.addProducer({ producerId: producer.id });
    }

    this.log.info(
      { peerId, producerId: producer.id, kind, source: appData.source },
      'Producer created',
    );
    return stored;
  }

  async setProducerPaused(peerId: string, producerId: string, paused: boolean): Promise<void> {
    const producer = this.requirePeerProducer(peerId, producerId);
    if (paused) {
      await producer.pause();
    } else {
      await producer.resume();
    }
    await this.store.setProducerPaused(producerId, paused);
    this.log.debug({ peerId, producerId, paused }, 'Updated producer pause state');
  }

  async closeProducer(peerId: string, producerId: string): Promise<void> {
    const peer = this.requirePeer(peerId);
    const producer = this.requirePeerProducer(peerId, producerId);
    if (!producer.closed) producer.close();
    peer.producers.delete(producerId);
    this.ignoredObserverProducerIds.delete(producerId);
    await this.store.removeProducer(producerId);
    this.log.info({ peerId, producerId }, 'Producer closed');
  }

  async createConsumer(
    peerId: string,
    transportId: string,
    producerId: string,
    rtpCapabilities: mediasoupTypes.RtpCapabilities,
  ): Promise<{
    consumerId: string;
    producerId: string;
    peerId: string;
    kind: 'audio' | 'video';
    rtpParameters: mediasoupTypes.RtpParameters;
    appData: { source: MediaSourceKind };
  }> {
    const peer = this.requirePeer(peerId);
    const transport = this.requirePeerTransport(peerId, transportId);
    const router = this.getRouter();

    if (!router.canConsume({ producerId, rtpCapabilities })) {
      throw new RoomError('CANNOT_CONSUME', `Peer ${peerId} cannot consume producer ${producerId}`);
    }

    const producers = await this.store.listProducers();
    const targetProducer = producers.find((p) => p.producerId === producerId);
    if (!targetProducer) {
      throw new RoomError('PRODUCER_NOT_FOUND', `Producer ${producerId} not found`);
    }

    const consumer = await transport.consume({
      producerId,
      rtpCapabilities,
      paused: true,
      appData: targetProducer.appData,
    });

    peer.consumers.set(consumer.id, consumer);
    this.log.info(
      { peerId, consumerId: consumer.id, producerId, kind: consumer.kind, source: targetProducer.appData.source },
      'Consumer created',
    );

    return {
      consumerId: consumer.id,
      producerId: consumer.producerId,
      peerId: targetProducer.peerId,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
      appData: targetProducer.appData,
    };
  }

  async resumeConsumer(peerId: string, consumerId: string): Promise<void> {
    const consumer = this.requirePeerConsumer(peerId, consumerId);
    await consumer.resume();
    this.log.info({ peerId, consumerId }, 'Consumer resumed');
  }

  async setPreferredLayers(
    peerId: string,
    consumerId: string,
    spatialLayer: number,
    temporalLayer?: number,
  ): Promise<void> {
    const consumer = this.requirePeerConsumer(peerId, consumerId);
    if (consumer.kind === 'video') {
      await consumer.setPreferredLayers({ spatialLayer, temporalLayer });
      this.log.debug(
        { peerId, consumerId, spatialLayer, temporalLayer },
        'Updated preferred video layers',
      );
    }
  }

  /**
   * Registers an AI audio producer in the shared room store while ignoring it
   * in the AudioLevelObserver so the AI does not trigger itself as an active speaker.
   */
  async registerExternalProducer(producer: StoredProducer): Promise<void> {
    this.ignoredObserverProducerIds.add(producer.producerId);
    await this.store.addProducer(producer);
    this.log.info(
      { producerId: producer.producerId, peerId: producer.peerId, source: producer.appData.source },
      'Registered external producer',
    );
  }

  async unregisterExternalProducer(producerId: string): Promise<void> {
    this.ignoredObserverProducerIds.delete(producerId);
    await this.store.removeProducer(producerId);
    this.log.info({ producerId }, 'Unregistered external producer');
  }

  /**
   * Multi-node horizontal scaling hook: allocates a PipeTransport bound to the
   * configured local IP so routers across servers can bridge streams.
   */
  async createPipeToRouter(remoteIp: string, remotePort: number): Promise<PipeEndpointInfo> {
    const router = this.getRouter();
    const pipeTransport = await router.createPipeTransport({
      listenInfo: {
        protocol: 'udp',
        ip: this.config.MEDIASOUP_LISTEN_IP,
        announcedAddress: this.config.ANNOUNCED_IP,
      },
      enableRtx: true,
    });
    await pipeTransport.connect({ ip: remoteIp, port: remotePort });
    this.pipeTransports.set(pipeTransport.id, pipeTransport);
    this.log.info(
      { transportId: pipeTransport.id, remoteIp, remotePort, localPort: pipeTransport.tuple.localPort },
      'PipeTransport connected to remote router',
    );

    return {
      transportId: pipeTransport.id,
      localIp: pipeTransport.tuple.localIp,
      localPort: pipeTransport.tuple.localPort,
    };
  }

  /**
   * Multi-node horizontal scaling hook: consumes a local producer over an
   * established PipeTransport for forwarding to a peer node.
   */
  async consumePipedProducer(
    pipeTransportId: string,
    producerId: string,
  ): Promise<{ consumerId: string; rtpParameters: mediasoupTypes.RtpParameters }> {
    const pipeTransport = this.pipeTransports.get(pipeTransportId);
    if (!pipeTransport) {
      throw new RoomError('PIPE_TRANSPORT_NOT_FOUND', `PipeTransport ${pipeTransportId} not found`);
    }
    const consumer = await pipeTransport.consume({ producerId });
    return { consumerId: consumer.id, rtpParameters: consumer.rtpParameters };
  }

  async close(): Promise<void> {
    this.log.info('Closing RoomManager and all active peer transports');
    for (const pipe of this.pipeTransports.values()) {
      if (!pipe.closed) pipe.close();
    }
    this.pipeTransports.clear();

    for (const peerId of Array.from(this.peerStates.keys())) {
      await this.leavePeer(peerId);
    }

    if (this.audioLevelObserver && !this.audioLevelObserver.closed) {
      this.audioLevelObserver.close();
    }
    if (this.router && !this.router.closed) {
      this.router.close();
    }
    this.router = undefined;
  }

  private findProducerOwner(producerId: string): string | undefined {
    for (const peer of this.peerStates.values()) {
      if (peer.producers.has(producerId)) {
        return peer.peerId;
      }
    }
    return undefined;
  }

  private requirePeer(peerId: string): PeerMediaState {
    const peer = this.peerStates.get(peerId);
    if (!peer) {
      throw new RoomError('PEER_NOT_FOUND', `Peer ${peerId} is not in the room`);
    }
    return peer;
  }

  private requirePeerTransport(
    peerId: string,
    transportId: string,
  ): mediasoupTypes.WebRtcTransport {
    const peer = this.requirePeer(peerId);
    const transport = peer.transports.get(transportId);
    if (!transport) {
      throw new RoomError('TRANSPORT_NOT_FOUND', `Transport ${transportId} not found for peer`);
    }
    return transport;
  }

  private requirePeerProducer(peerId: string, producerId: string): mediasoupTypes.Producer {
    const peer = this.requirePeer(peerId);
    const producer = peer.producers.get(producerId);
    if (!producer) {
      throw new RoomError('PRODUCER_NOT_FOUND', `Producer ${producerId} not found for peer`);
    }
    return producer;
  }

  private requirePeerConsumer(peerId: string, consumerId: string): mediasoupTypes.Consumer {
    const peer = this.requirePeer(peerId);
    const consumer = peer.consumers.get(consumerId);
    if (!consumer) {
      throw new RoomError('CONSUMER_NOT_FOUND', `Consumer ${consumerId} not found for peer`);
    }
    return consumer;
  }
}
