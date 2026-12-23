import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer, type AckResult } from '../src/signaling/SignalingServer.js';

function createMockWorker() {
  const emitter = new EventEmitter();
  let tSeq = 0;
  let pSeq = 0;
  let cSeq = 0;

  const alo = Object.assign(new EventEmitter(), {
    id: 'alo',
    closed: false,
    addProducer: vi.fn(async () => undefined),
    close: vi.fn(),
  });

  const router = {
    id: 'router-1',
    rtpCapabilities: { codecs: [] },
    closed: false,
    close: vi.fn(),
    canConsume: vi.fn(() => true),
    createAudioLevelObserver: vi.fn(async () => alo),
    createWebRtcTransport: vi.fn(async () => {
      const id = `t-${++tSeq}`;
      return {
        id,
        iceParameters: { usernameFragment: 'u', password: 'p' },
        iceCandidates: [],
        dtlsParameters: { role: 'auto', fingerprints: [] },
        closed: false,
        connect: vi.fn(async () => undefined),
        close: vi.fn(),
        produce: vi.fn(async ({ kind, appData }: { kind: 'audio' | 'video'; appData?: Record<string, unknown> }) => ({
          id: `p-${++pSeq}`,
          kind,
          paused: false,
          closed: false,
          appData: appData ?? {},
          pause: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          close: vi.fn(),
        })),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => ({
          id: `c-${++cSeq}`,
          producerId,
          kind: 'audio' as const,
          rtpParameters: { codecs: [] },
          paused: true,
          closed: false,
          resume: vi.fn(async () => undefined),
          setPreferredLayers: vi.fn(async () => undefined),
          close: vi.fn(),
        })),
      };
    }),
  };

  return Object.assign(emitter, {
    pid: 999,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => router),
  });
}

function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<AckResult<T>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: AckResult<T>) => resolve(res));
  });
}

describe('REQ-3: Fastify + Socket.IO signaling & participant lifecycle', () => {
  let server: SignalingServer;
  let registry: RoomRegistry;
  let baseUrl: string;
  const clients: ClientSocket[] = [];
  const onVideoFrame = vi.fn();

  beforeEach(async () => {
    onVideoFrame.mockReset();
    const config = loadConfig({ MEDIASOUP_WORKERS: '1', CORS_ORIGIN: '*' });
    const pool = new WorkerPool(config, (async () => createMockWorker()) as never);
    await pool.init();
    registry = new RoomRegistry({ config, workerPool: pool });

    server = new SignalingServer({
      config,
      workerPool: pool,
      roomRegistry: registry,
      onVideoFrame,
    });
    const addr = await server.listen(0, '127.0.0.1');
    baseUrl = addr.url;
  });

  afterEach(async () => {
    for (const c of clients) {
      c.disconnect();
    }
    clients.length = 0;
    await registry.closeAll();
    await server.close();
  });

  async function connectClient(): Promise<ClientSocket> {
    const client = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', reject);
    });
    return client;
  }

  it('REQ-3: GET /health reports worker count and multi-room metrics', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      status: 'ok',
      workers: 1,
      activeRooms: 0,
      maxRooms: 50,
      totalParticipants: 0,
      activeAiAgents: 0,
      maxConcurrentAiAgents: 10,
    });
  });

  it('REQ-3: validates displayName, prevents duplicate joins, manages transports/producers/consumers, and cleans up on disconnect', async () => {
    const c1 = await connectClient();
    const c2 = await connectClient();

    const badJoin = await emitAck(c1, 'room:join', { roomId: 'test-room', displayName: '   ' });
    expect(badJoin.ok).toBe(false);
    if (!badJoin.ok) expect(badJoin.error.code).toBe('INVALID_INPUT');

    const tooLong = await emitAck(c1, 'room:join', { roomId: 'test-room', displayName: 'x'.repeat(41) });
    expect(tooLong.ok).toBe(false);

    const join1 = await emitAck<{ peerId: string; peers: unknown[]; aiState: string }>(c1, 'room:join', {
      roomId: 'test-room',
      displayName: 'Alice',
    });
    expect(join1.ok).toBe(true);
    if (!join1.ok) return;
    expect(join1.data.aiState).toBe('absent');

    // Duplicate join rejected
    const dup = await emitAck(c1, 'room:join', { roomId: 'test-room', displayName: 'Alice2' });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('ALREADY_JOINED');

    const peerJoinedPromise = new Promise<{ peerId: string; displayName: string }>((resolve) => {
      c1.once('peer:joined', resolve);
    });
    const join2 = await emitAck<{ peerId: string; peers: Array<{ displayName: string }> }>(c2, 'room:join', {
      roomId: 'test-room',
      displayName: 'Bob',
    });
    expect(join2.ok).toBe(true);
    if (!join2.ok) return;
    expect(join2.data.peers.map((p) => p.displayName)).toEqual(['Alice']);
    expect((await peerJoinedPromise).displayName).toBe('Bob');

    // Transport + producer + consumer flow
    const sendT = await emitAck<{ id: string }>(c1, 'transport:create', { direction: 'send' });
    expect(sendT.ok).toBe(true);
    if (!sendT.ok) return;

    const connRes = await emitAck(c1, 'transport:connect', {
      transportId: sendT.data.id,
      dtlsParameters: { fingerprints: [] },
    });
    expect(connRes.ok).toBe(true);

    const prodNewPromise = new Promise<{ producerId: string; peerId: string }>((resolve) => {
      c2.once('producer:new', resolve);
    });
    const prodRes = await emitAck<{ producerId: string }>(c1, 'producer:create', {
      transportId: sendT.data.id,
      kind: 'audio',
      rtpParameters: { codecs: [] },
      appData: { source: 'mic' },
    });
    expect(prodRes.ok).toBe(true);
    if (!prodRes.ok) return;
    const newProdEvent = await prodNewPromise;
    expect(newProdEvent.producerId).toBe(prodRes.data.producerId);

    const recvT = await emitAck<{ id: string }>(c2, 'transport:create', { direction: 'recv' });
    expect(recvT.ok).toBe(true);
    if (!recvT.ok) return;

    const consRes = await emitAck<{ consumerId: string }>(c2, 'consumer:create', {
      transportId: recvT.data.id,
      producerId: prodRes.data.producerId,
      rtpCapabilities: { codecs: [] },
    });
    expect(consRes.ok).toBe(true);
    if (!consRes.ok) return;

    expect((await emitAck(c2, 'consumer:resume', { consumerId: consRes.data.consumerId })).ok).toBe(true);
    expect(
      (
        await emitAck(c2, 'consumer:setPreferredLayers', {
          consumerId: consRes.data.consumerId,
          spatialLayer: 1,
        })
      ).ok,
    ).toBe(true);

    const pausedPromise = new Promise<{ producerId: string }>((resolve) => c2.once('producer:paused', resolve));
    expect((await emitAck(c1, 'producer:pause', { producerId: prodRes.data.producerId })).ok).toBe(true);
    expect((await pausedPromise).producerId).toBe(prodRes.data.producerId);

    // Abrupt disconnect of c1 triggers producer:closed + peer:left
    const leftPromise = new Promise<{ peerId: string }>((resolve) => c2.once('peer:left', resolve));
    const closedPromise = new Promise<{ producerId: string }>((resolve) => c2.once('producer:closed', resolve));
    c1.disconnect();
    expect((await closedPromise).producerId).toBe(prodRes.data.producerId);
    expect((await leftPromise).peerId).toBe(join1.data.peerId);
  });

  it('REQ-3: ai:videoFrame rejects >150KB payloads, gates on unpaused producer, and rate-limits to 1fps (900ms window)', async () => {
    const c1 = await connectClient();
    const join1 = await emitAck<{ peerId: string }>(c1, 'room:join', { roomId: 'test-room', displayName: 'Alice' });
    expect(join1.ok).toBe(true);
    if (!join1.ok) return;

    const sendT = await emitAck<{ id: string }>(c1, 'transport:create', { direction: 'send' });
    expect(sendT.ok).toBe(true);
    if (!sendT.ok) return;

    const screenProd = await emitAck<{ producerId: string }>(c1, 'producer:create', {
      transportId: sendT.data.id,
      kind: 'video',
      rtpParameters: { codecs: [] },
      appData: { source: 'screen' },
    });
    expect(screenProd.ok).toBe(true);

    const oversized = Buffer.alloc(155 * 1024, 1).toString('base64');
    c1.emit('ai:videoFrame', {
      jpegBase64: oversized,
      source: 'screen',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });

    const small = Buffer.from('tiny-jpeg').toString('base64');
    // Unproduced webcam source is dropped
    c1.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });

    c1.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'screen',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    // Immediate second screen frame within 900ms should be throttled
    c1.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'screen',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });

    await vi.waitFor(() => {
      expect(onVideoFrame).toHaveBeenCalledTimes(1);
    });
    expect(onVideoFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        peerId: join1.data.peerId,
        jpegBase64: small,
        source: 'screen',
      }),
    );
  });

  it('REQ-4: handles ai:set-barge-in, broadcasts ai:barge-in, and returns bargeInEnabled on room:join', async () => {
    const c1 = await connectClient();
    const c2 = await connectClient();

    const unjoined = await emitAck(c1, 'ai:set-barge-in', { enabled: true });
    expect(unjoined.ok).toBe(false);
    if (!unjoined.ok) expect(unjoined.error.code).toBe('NOT_JOINED');

    const join1 = await emitAck<{ bargeInEnabled: boolean }>(c1, 'room:join', {
      roomId: 'test-room',
      displayName: 'Alice',
    });
    expect(join1.ok).toBe(true);
    if (join1.ok) expect(join1.data.bargeInEnabled).toBe(false);

    await emitAck(c2, 'room:join', { roomId: 'test-room', displayName: 'Bob' });

    const bargeInBroadcast = new Promise<{ enabled: boolean }>((resolve) => {
      c2.once('ai:barge-in', resolve);
    });

    const toggleRes = await emitAck<{ bargeInEnabled: boolean }>(c1, 'ai:set-barge-in', {
      enabled: true,
    });
    expect(toggleRes.ok).toBe(true);
    if (toggleRes.ok) expect(toggleRes.data.bargeInEnabled).toBe(true);
    expect(await bargeInBroadcast).toEqual({ enabled: true });

    const c3 = await connectClient();
    const join3 = await emitAck<{ bargeInEnabled: boolean }>(c3, 'room:join', {
      roomId: 'test-room',
      displayName: 'Charlie',
    });
    expect(join3.ok).toBe(true);
    if (join3.ok) expect(join3.data.bargeInEnabled).toBe(true);
  });

  it('REQ-3: does not allow trycloudflare.com CORS origins or export isAllowedCorsOrigin', async () => {
    const signalingModule = await import('../src/signaling/SignalingServer.js');
    expect('isAllowedCorsOrigin' in signalingModule).toBe(false);

    const restrictedConfig = loadConfig({ MEDIASOUP_WORKERS: '1' });
    const pool = new WorkerPool(restrictedConfig, (async () => createMockWorker()) as never);
    await pool.init();
    const restrictedRegistry = new RoomRegistry({ config: restrictedConfig, workerPool: pool });
    const restrictedServer = new SignalingServer({
      config: restrictedConfig,
      workerPool: pool,
      roomRegistry: restrictedRegistry,
    });
    const { url } = await restrictedServer.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`${url}/health`, {
        headers: { Origin: 'https://abc-123.trycloudflare.com' },
      });
      expect(res.ok).toBe(true);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      await restrictedServer.close();
      await restrictedRegistry.closeAll();
      await pool.close();
    }
  });
});
