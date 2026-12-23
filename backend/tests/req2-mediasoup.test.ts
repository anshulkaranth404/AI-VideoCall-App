import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { InMemoryRoomStore } from '../src/mediasoup/RoomStore.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { RoomManager } from '../src/mediasoup/RoomManager.js';

function createMockWorker(pid: number) {
  const emitter = new EventEmitter();
  const mockRouter = createMockRouter();
  return Object.assign(emitter, {
    pid,
    closed: false,
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
    createRouter: vi.fn(async () => mockRouter),
    _mockRouter: mockRouter,
  });
}

function createMockAudioLevelObserver() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id: 'alo-1',
    closed: false,
    addProducer: vi.fn(async () => undefined),
    removeProducer: vi.fn(async () => undefined),
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
  });
}

function createMockRouter() {
  const audioLevelObserver = createMockAudioLevelObserver();
  let transportSeq = 0;
  let producerSeq = 0;
  let consumerSeq = 0;

  return {
    id: 'router-default',
    rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
    closed: false,
    _audioLevelObserver: audioLevelObserver,
    close: vi.fn(),
    canConsume: vi.fn(() => true),
    createAudioLevelObserver: vi.fn(async () => audioLevelObserver),
    createWebRtcTransport: vi.fn(async () => {
      const id = `webrtc-t-${++transportSeq}`;
      const emitter = new EventEmitter();
      return Object.assign(emitter, {
        id,
        iceParameters: { usernameFragment: 'u', password: 'p' },
        iceCandidates: [],
        dtlsParameters: { role: 'auto', fingerprints: [] },
        closed: false,
        connect: vi.fn(async () => undefined),
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
        produce: vi.fn(async ({ kind, appData }: { kind: 'audio' | 'video'; appData?: Record<string, unknown> }) => {
          const prodId = `prod-${++producerSeq}`;
          const prodEmitter = new EventEmitter();
          return Object.assign(prodEmitter, {
            id: prodId,
            kind,
            paused: false,
            closed: false,
            appData: appData ?? {},
            pause: vi.fn(async function (this: { paused: boolean }) {
              this.paused = true;
            }),
            resume: vi.fn(async function (this: { paused: boolean }) {
              this.paused = false;
            }),
            close: vi.fn(function (this: { closed: boolean }) {
              this.closed = true;
              prodEmitter.emit('transportclose');
            }),
          });
        }),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => {
          const consId = `cons-${++consumerSeq}`;
          const consEmitter = new EventEmitter();
          return Object.assign(consEmitter, {
            id: consId,
            producerId,
            kind: 'video' as const,
            rtpParameters: { codecs: [] },
            paused: true,
            closed: false,
            appData: {},
            resume: vi.fn(async function (this: { paused: boolean }) {
              this.paused = false;
            }),
            setPreferredLayers: vi.fn(async () => undefined),
            close: vi.fn(function (this: { closed: boolean }) {
              this.closed = true;
            }),
          });
        }),
      });
    }),
    createPipeTransport: vi.fn(async () => {
      const emitter = new EventEmitter();
      return Object.assign(emitter, {
        id: 'pipe-t-1',
        tuple: { localIp: '127.0.0.1', localPort: 50000, protocol: 'udp' as const },
        connect: vi.fn(async () => undefined),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => ({
          id: `pipe-cons-${producerId}`,
          producerId,
          kind: 'audio' as const,
          rtpParameters: { codecs: [] },
          close: vi.fn(),
        })),
        produce: vi.fn(async ({ kind }: { kind: 'audio' | 'video' }) => ({
          id: 'pipe-prod-1',
          kind,
          close: vi.fn(),
        })),
        close: vi.fn(),
      });
    }),
  };
}

describe('REQ-2: MediaSoup WorkerPool, RoomStore, and RoomManager', () => {
  it('REQ-2: WorkerPool spawns configured workers, distributes round-robin, and respawns on died', async () => {
    const config = loadConfig({ MEDIASOUP_WORKERS: '2' });
    let nextPid = 100;
    const spawned: ReturnType<typeof createMockWorker>[] = [];
    const workerFactory = vi.fn(async () => {
      const w = createMockWorker(nextPid++);
      spawned.push(w);
      return w;
    });

    const pool = new WorkerPool(config, workerFactory as never);
    await pool.init();

    expect(workerFactory).toHaveBeenCalledTimes(2);
    expect(pool.size).toBe(2);

    const first = pool.getNextWorker();
    const second = pool.getNextWorker();
    const third = pool.getNextWorker();
    expect(first).not.toBe(second);
    expect(third).toBe(first);

    // Simulate worker death -> automatic respawn
    spawned[0].emit('died', new Error('segfault'));
    await vi.waitFor(() => {
      expect(workerFactory).toHaveBeenCalledTimes(3);
    });
    expect(pool.size).toBe(2);

    await pool.close();
    expect(spawned[1].close).toHaveBeenCalled();
    expect(spawned[2].close).toHaveBeenCalled();
  });

  it('REQ-2: InMemoryRoomStore tracks peers, producers, and AI state cleanly', async () => {
    const store = new InMemoryRoomStore();
    expect(await store.getAiState()).toBe('absent');

    await store.addPeer({ peerId: 'p1', displayName: 'Alice' });
    await store.addProducer({
      producerId: 'prod1',
      peerId: 'p1',
      kind: 'audio',
      appData: { source: 'mic' },
    });
    await store.setAiState('listening');

    expect(await store.getPeer('p1')).toEqual({ peerId: 'p1', displayName: 'Alice' });
    expect(await store.listPeers()).toHaveLength(1);
    expect(await store.listProducers()).toHaveLength(1);
    expect(await store.getAiState()).toBe('listening');

    await store.removeProducer('prod1');
    await store.removePeer('p1');
    expect(await store.listPeers()).toHaveLength(0);
    expect(await store.listProducers()).toHaveLength(0);
  });

  it('REQ-2: RoomManager initializes router with Opus DTX/FEC & VP8, AudioLevelObserver active speaker, and PipeTransport hooks', async () => {
    const config = loadConfig({ MEDIASOUP_WORKERS: '1' });
    const mockWorker = createMockWorker(501);
    const pool = new WorkerPool(config, (async () => mockWorker) as never);
    await pool.init();

    const store = new InMemoryRoomStore();
    const manager = new RoomManager(config, pool, store);
    await manager.init();

    // Verify router codecs (Opus DTX/FEC + VP8)
    expect(mockWorker.createRouter).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaCodecs: expect.arrayContaining([
          expect.objectContaining({
            kind: 'audio',
            mimeType: 'audio/opus',
            clockRate: 48000,
            parameters: expect.objectContaining({ useinbandfec: 1, usedtx: 1 }),
          }),
          expect.objectContaining({
            kind: 'video',
            mimeType: 'video/VP8',
            clockRate: 90000,
          }),
        ]),
      }),
    );

    const activeSpeakers: Array<string | null> = [];
    manager.on('speaker:active', (peerId) => activeSpeakers.push(peerId));

    // Join peer, create transport, produce audio & video
    const joinRes = await manager.joinPeer('p1', 'Alice');
    expect(joinRes.peerId).toBe('p1');
    const transport = await manager.createWebRtcTransport('p1', 'send');
    await manager.connectTransport('p1', transport.id, { role: 'auto', fingerprints: [] } as never);
    const prodAudio = await manager.createProducer(
      'p1',
      transport.id,
      'audio',
      {} as never,
      { source: 'mic' },
    );

    expect(mockWorker._mockRouter._audioLevelObserver.addProducer).toHaveBeenCalledWith({
      producerId: prodAudio.producerId,
    });

    // Simulate AudioLevelObserver volumes & silence
    mockWorker._mockRouter._audioLevelObserver.emit('volumes', [
      { producer: { id: prodAudio.producerId }, volume: -20 },
    ]);
    mockWorker._mockRouter._audioLevelObserver.emit('silence');
    expect(activeSpeakers).toEqual(['p1', null]);

    // Verify PipeTransport multi-node hooks exist & create pipe transport cleanly
    const pipeResult = await manager.createPipeToRouter('10.0.0.2', 50001);
    expect(pipeResult.transportId).toBe('pipe-t-1');
    expect(pipeResult.localPort).toBe(50000);

    // Cleanup peer
    await manager.leavePeer('p1');
    expect(await store.listPeers()).toHaveLength(0);
    expect(await store.listProducers()).toHaveLength(0);
  });
});
