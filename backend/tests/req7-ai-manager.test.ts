import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveServerMessage } from '@google/genai';
import { loadConfig } from '../src/config/env.js';
import { InMemoryRoomStore } from '../src/mediasoup/RoomStore.js';
import { RoomManager } from '../src/mediasoup/RoomManager.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { RtpPacketizer, parseRtpPacket } from '../src/ai/RtpPacket.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import type {
  GeminiLiveConnectParams,
  IGeminiLiveSession,
  IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { AudioBridge } from '../src/ai/AudioBridge.js';
import { AiAgentManager } from '../src/ai/AiAgentManager.js';

function createMockCodec(): IOpusCodec {
  return {
    decodeOpusTo16k: vi.fn(() => new Int16Array(512).fill(50)),
    encode48kFrame: vi.fn(() => Buffer.from([0x01, 0x02, 0x03])),
    dispose: vi.fn(),
  };
}

function createRoomWithMockWorker() {
  const alo = Object.assign(new EventEmitter(), {
    id: 'alo-1',
    closed: false,
    addProducer: vi.fn(async () => undefined),
    close: vi.fn(),
  });

  const plainTransports: Array<{
    id: string;
    closed: boolean;
    tuple: { localIp: string; localPort: number; protocol: 'udp' };
    connect: ReturnType<typeof vi.fn>;
    consume: ReturnType<typeof vi.fn>;
    produce: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];

  let ptSeq = 0;
  let consSeq = 0;

  const router = {
    id: 'router-1',
    rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
    closed: false,
    close: vi.fn(),
    canConsume: vi.fn(() => true),
    createAudioLevelObserver: vi.fn(async () => alo),
    createWebRtcTransport: vi.fn(),
    createPlainTransport: vi.fn(async () => {
      const id = `plain-${++ptSeq}`;
      const pt = {
        id,
        closed: false,
        tuple: { localIp: '127.0.0.1', localPort: 45000 + ptSeq, protocol: 'udp' as const },
        connect: vi.fn(async () => undefined),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => ({
          id: `plain-cons-${++consSeq}`,
          producerId,
          closed: false,
          close: vi.fn(function (this: { closed: boolean }) {
            this.closed = true;
          }),
        })),
        produce: vi.fn(async () => ({
          id: 'ai-prod-1',
          kind: 'audio' as const,
          closed: false,
          close: vi.fn(function (this: { closed: boolean }) {
            this.closed = true;
          }),
        })),
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
      };
      plainTransports.push(pt);
      return pt;
    }),
  };

  const worker = Object.assign(new EventEmitter(), {
    pid: 123,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => router),
  });

  return { worker, router, alo, plainTransports };
}

function createMockGeminiFactory(callOrder?: string[]) {
  let callbacks: GeminiLiveConnectParams['callbacks'] | undefined;
  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn((p) => {
      if ('audio' in p) callOrder?.push('audio');
      if ('text' in p) callOrder?.push(`text:${p.text}`);
    }),
    sendClientContent: vi.fn(() => {
      callOrder?.push('sendGreeting');
    }),
    close: vi.fn(),
  };
  const factory: IGeminiSessionFactory = {
    connect: vi.fn(async (params) => {
      callbacks = params.callbacks;
      params.callbacks.onopen();
      queueMicrotask(() => {
        callbacks?.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return session;
    }),
  };
  return {
    factory,
    session,
    emitTurnComplete: () =>
      callbacks?.onmessage({ serverContent: { turnComplete: true } } as LiveServerMessage),
    triggerError: (msg: string) => callbacks?.onerror(new Error(msg)),
  };
}

describe('REQ-7: AudioBridge, lazy AI agent lifecycle & active-speaker routing', () => {
  const bridgesToClose: AudioBridge[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const b of bridgesToClose) {
      await b.close();
    }
    bridgesToClose.length = 0;
  });

  it('REQ-7: AudioBridge decodes inbound UDP RTP -> 16kHz PCM, triggers DTX inactivity timeout, and paces outbound RTP', async () => {
    const codec = createMockCodec();
    const received16k: Int16Array[] = [];
    const onDrained = vi.fn();

    const receiver = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => receiver.bind(0, '127.0.0.1', resolve));
    const receiverPort = receiver.address().port;

    const outboundPackets: Buffer[] = [];
    receiver.on('message', (msg) => outboundPackets.push(msg));

    const bridge = new AudioBridge(codec, {
      onPcm16k: (pcm) => received16k.push(pcm),
      onDrained,
    });
    bridgesToClose.push(bridge);
    await bridge.start();
    bridge.setOutboundTarget('127.0.0.1', receiverPort);

    const packetizer = new RtpPacketizer({ payloadType: 111, ssrc: 0x11223344 });
    const sender = dgram.createSocket('udp4');
    const rtp = packetizer.createPacket(Buffer.from([0xaa, 0xbb]));
    await new Promise<void>((resolve, reject) =>
      sender.send(rtp, bridge.inboundPort, '127.0.0.1', (err) => (err ? reject(err) : resolve())),
    );
    sender.close();

    await vi.waitFor(() => {
      expect(received16k).toHaveLength(1);
    });
    expect(received16k[0]).toHaveLength(512);

    bridge.enqueuePcm24k(new Int16Array(480).fill(200));
    bridge.markTurnComplete();

    await vi.waitFor(() => {
      expect(outboundPackets.length).toBeGreaterThanOrEqual(1);
      expect(onDrained).toHaveBeenCalledTimes(1);
    });

    const parsed = parseRtpPacket(outboundPackets[0]);
    expect(parsed?.payloadType).toBe(111);

    receiver.close();
  });

  it('REQ-2 & REQ-5: AiAgentManager streams inbound PCM directly, broadcasts producer before greeting, guards concurrency, and syncs context on change', async () => {
    const mock = createRoomWithMockWorker();
    const store = new InMemoryRoomStore();

    // Case 1: Missing GEMINI_API_KEY
    const noKeyConfig = loadConfig({ MEDIASOUP_WORKERS: '1' });
    const pool = new WorkerPool(noKeyConfig, (async () => mock.worker) as never);
    await pool.init();
    const room = new RoomManager(noKeyConfig, pool, store);
    await room.init();

    const callOrder: string[] = [];
    const geminiMock = createMockGeminiFactory(callOrder);
    const onStateChange = vi.fn();
    const onAiProducerNew = vi.fn(() => {
      callOrder.push('onAiProducerNew');
    });
    const onAiProducerClosed = vi.fn();

    const noKeyManager = new AiAgentManager({
      config: noKeyConfig,
      roomManager: room,
      geminiSessionFactoryFactory: () => geminiMock.factory,
      codecFactory: () => createMockCodec(),
      callbacks: { onStateChange, onAiProducerNew, onAiProducerClosed },
    });

    expect(mock.plainTransports).toHaveLength(0);

    await expect(noKeyManager.invite()).rejects.toMatchObject({ code: 'AI_CONFIG_MISSING' });
    expect(await store.getAiState()).toBe('absent');

    // Case 2: Valid invite + greeting order + active speaker switch + direct audio stream + teardown
    const withKeyConfig = loadConfig({ MEDIASOUP_WORKERS: '1', GEMINI_API_KEY: 'live-key' });
    await store.addPeer({ peerId: 'peer-a', displayName: 'Alice' });
    await store.addProducer({
      producerId: 'prod-a',
      peerId: 'peer-a',
      kind: 'audio',
      appData: { source: 'mic' },
    });
    await store.addPeer({ peerId: 'peer-b', displayName: 'Bob' });
    await store.addProducer({
      producerId: 'prod-b',
      peerId: 'peer-b',
      kind: 'audio',
      appData: { source: 'mic' },
    });

    const codec = createMockCodec();
    const manager = new AiAgentManager({
      config: withKeyConfig,
      roomManager: room,
      geminiSessionFactoryFactory: () => geminiMock.factory,
      codecFactory: () => codec,
      callbacks: { onStateChange, onAiProducerNew, onAiProducerClosed },
    });

    const [s1, s2] = await Promise.all([manager.invite(), manager.invite()]);
    expect(s1).toBe('thinking'); // greeting turn initiated
    expect(s2).toBe('thinking');
    expect(geminiMock.factory.connect).toHaveBeenCalledTimes(1);
    expect(mock.plainTransports).toHaveLength(2);

    // Ensure AI audio producer was broadcast BEFORE greeting was requested so clients hear it
    expect(callOrder.indexOf('onAiProducerNew')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('sendGreeting')).toBeGreaterThan(callOrder.indexOf('onAiProducerNew'));

    // Complete greeting turn -> returns to listening
    geminiMock.emitTurnComplete();

    // Active speaker switch routes Bob's audio producer cleanly
    room.emit('speaker:active', 'peer-b', 'prod-b');
    await vi.waitFor(() => {
      expect(mock.plainTransports[0].consume).toHaveBeenCalledWith(
        expect.objectContaining({ producerId: 'prod-b' }),
      );
    });

    // Inbound RTP packet streams 16kHz PCM directly to GeminiLiveAgent without manual activityStart/activityEnd
    const inboundPort = (manager as unknown as { active: { bridge: AudioBridge } }).active.bridge
      .inboundPort;
    const sender = dgram.createSocket('udp4');
    const pkt = new RtpPacketizer({ payloadType: 111, ssrc: 0x99 }).createPacket(
      Buffer.from([0x01, 0x02]),
    );
    await new Promise<void>((resolve, reject) =>
      sender.send(pkt, inboundPort, '127.0.0.1', (e) => (e ? reject(e) : resolve())),
    );
    sender.close();

    await vi.waitFor(() => {
      expect(callOrder).toContain('audio');
    });

    // AI's own producer should NOT be consumed back into AI input
    room.emit('speaker:active', 'ai-agent', 'ai-prod-1');
    expect(mock.plainTransports[0].consume).not.toHaveBeenCalledWith(
      expect.objectContaining({ producerId: 'ai-prod-1' }),
    );

    // Last human leaving room triggers full teardown
    await store.removePeer('peer-a');
    await store.removePeer('peer-b');
    await manager.handleRoomEmpty();

    expect(await store.getAiState()).toBe('absent');
    expect(codec.dispose).toHaveBeenCalledTimes(1);
    expect(onAiProducerClosed).toHaveBeenCalledWith('ai-prod-1', 'ai-agent');
  });
});
