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
          pause: vi.fn(async function (this: { paused: boolean }) {
            this.paused = true;
          }),
          resume: vi.fn(async function (this: { paused: boolean }) {
            this.paused = false;
          }),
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

describe('Multi-User Interview Handling (Backend)', () => {
  let server: SignalingServer;
  let workerPool: WorkerPool;
  let roomRegistry: RoomRegistry;
  let baseUrl: string;
  const clients: ClientSocket[] = [];

  beforeEach(async () => {
    const config = loadConfig({ PORT: '4001', GEMINI_API_KEY: 'test-key' });
    workerPool = new WorkerPool(config, () => createMockWorker() as never);
    await workerPool.init();
    roomRegistry = new RoomRegistry({ config, workerPool });
    server = new SignalingServer({ config, workerPool, roomRegistry });
    const started = await server.listen(0, '127.0.0.1');
    baseUrl = started.url;
  });

  afterEach(async () => {
    for (const c of clients) {
      c.disconnect();
    }
    clients.length = 0;
    await roomRegistry.closeAll();
    await server.close();
    await workerPool.close();
  });

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve, reject) => {
      const sock = ioClient(baseUrl, { transports: ['websocket'] });
      clients.push(sock);
      sock.on('connect', () => resolve(sock));
      sock.on('connect_error', reject);
    });
  }

  it('REQ-1: producer:create with paused=true stores producer paused and broadcasts producer:new with paused=true', async () => {
    const alice = await connectClient();
    const bob = await connectClient();

    await emitAck(alice, 'room:join', { roomId: 'test-room', displayName: 'Alice' });
    await emitAck(bob, 'room:join', { roomId: 'test-room', displayName: 'Bob' });

    const producerNewPromise = new Promise<{ producerId: string; paused?: boolean }>((resolve) => {
      alice.once('producer:new', resolve);
    });

    const trRes = await emitAck<{ id: string }>(bob, 'transport:create', { direction: 'send' });
    expect(trRes.ok).toBe(true);
    if (!trRes.ok) return;

    const prodRes = await emitAck<{ producerId: string }>(bob, 'producer:create', {
      transportId: trRes.data.id,
      kind: 'audio',
      rtpParameters: { codecs: [] },
      appData: { source: 'mic' },
      paused: true,
    });
    expect(prodRes.ok).toBe(true);

    const broadcasted = await producerNewPromise;
    expect(broadcasted.paused).toBe(true);
    const room = roomRegistry.getRoom('test-room');
    const stored = await room?.roomManager.store.getProducer(broadcasted.producerId);
    expect(stored?.paused).toBe(true);
  });

  it('REQ-5: ai:invite broadcasts ai:state connecting to all peers before resolving', async () => {
    let resolveInvite!: (state: 'listening') => void;
    const localConfig = loadConfig({ PORT: '4002', GEMINI_API_KEY: 'test-key' });
    const localRef: { current?: SignalingServer } = {};
    const localRegistry = new RoomRegistry({
      config: localConfig,
      workerPool,
      callbacks: {
        onAiStateChange: (roomId, state, message) =>
          localRef.current?.broadcastAiState(roomId, state, message),
      },
      aiAgentManagerFactory: () =>
        ({
          invite: () =>
            new Promise<'listening'>((resolve) => {
              resolveInvite = resolve;
            }),
          remove: async () => 'absent',
          handleRoomEmpty: async () => undefined,
          handlePeerLeft: () => undefined,
          handleProducerClosed: () => undefined,
          isActiveOrConnecting: () => false,
        }) as never,
    });
    const localServer = new SignalingServer({
      config: localConfig,
      workerPool,
      roomRegistry: localRegistry,
    });
    localRef.current = localServer;
    const started = await localServer.listen(0, '127.0.0.1');

    const alice = ioClient(started.url, { transports: ['websocket'] });
    const bob = ioClient(started.url, { transports: ['websocket'] });
    clients.push(alice, bob);
    await Promise.all([
      new Promise<void>((r) => alice.on('connect', r)),
      new Promise<void>((r) => bob.on('connect', r)),
    ]);

    await emitAck(alice, 'room:join', { roomId: 'test-room', displayName: 'Alice' });
    await emitAck(bob, 'room:join', { roomId: 'test-room', displayName: 'Bob' });

    const bobStates: string[] = [];
    bob.on('ai:state', (payload: { state: string }) => {
      bobStates.push(payload.state);
    });

    const invitePromise = emitAck<{ aiState: string }>(alice, 'ai:invite', {});
    await new Promise((r) => setTimeout(r, 50));

    expect(bobStates).toContain('connecting');

    resolveInvite('listening');
    const res = await invitePromise;
    expect(res.ok).toBe(true);
    await localRegistry.closeAll();
    await localServer.close();
  });

  it('REQ-7: GET /api/rooms/:roomId/status returns current participantCount, participants, aiState, and maxParticipants', async () => {
    const alice = await connectClient();
    await emitAck(alice, 'room:join', { roomId: 'status-room', displayName: 'Alice' });
    await roomRegistry.getRoom('status-room')!.roomManager.store.setAiState('listening');

    const res = await fetch(`${baseUrl}/api/rooms/status-room/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      roomId: string;
      exists: boolean;
      participantCount: number;
      participants: Array<{ peerId: string; displayName: string }>;
      aiState: string;
      maxParticipants: number;
    };
    expect(body.roomId).toBe('status-room');
    expect(body.exists).toBe(true);
    expect(body.participantCount).toBe(1);
    expect(body.participants).toHaveLength(1);
    expect(body.participants[0].displayName).toBe('Alice');
    expect(body.aiState).toBe('listening');
    expect(body.maxParticipants).toBe(8);
  });

  it('REQ-9: room:join rejects with ROOM_FULL when maxParticipants capacity is reached', async () => {
    const cappedConfig = loadConfig({ PORT: '4003', GEMINI_API_KEY: 'test-key' });
    const cappedRegistry = new RoomRegistry({ config: cappedConfig, workerPool });
    const cappedServer = new SignalingServer({
      config: cappedConfig,
      workerPool,
      roomRegistry: cappedRegistry,
      maxParticipants: 2,
    });
    const started = await cappedServer.listen(0, '127.0.0.1');

    const p1 = ioClient(started.url, { transports: ['websocket'] });
    const p2 = ioClient(started.url, { transports: ['websocket'] });
    const p3 = ioClient(started.url, { transports: ['websocket'] });
    clients.push(p1, p2, p3);
    await Promise.all([
      new Promise<void>((r) => p1.on('connect', r)),
      new Promise<void>((r) => p2.on('connect', r)),
      new Promise<void>((r) => p3.on('connect', r)),
    ]);

    expect((await emitAck(p1, 'room:join', { roomId: 'capped-room', displayName: 'One' })).ok).toBe(true);
    expect((await emitAck(p2, 'room:join', { roomId: 'capped-room', displayName: 'Two' })).ok).toBe(true);

    const thirdRes = await emitAck(p3, 'room:join', { roomId: 'capped-room', displayName: 'Three' });
    expect(thirdRes.ok).toBe(false);
    if (!thirdRes.ok) {
      expect(thirdRes.error.code).toBe('ROOM_FULL');
    }

    await cappedRegistry.closeAll();
    await cappedServer.close();
  });

  it('REQ-8: room:join with matching clientId replaces stale peer without destroying the room', async () => {
    const localConfig = loadConfig({ PORT: '4004', GEMINI_API_KEY: 'test-key' });
    const localRegistry = new RoomRegistry({ config: localConfig, workerPool });
    const destroySpy = vi.spyOn(localRegistry, 'destroyRoom');
    const localServer = new SignalingServer({
      config: localConfig,
      workerPool,
      roomRegistry: localRegistry,
    });
    const started = await localServer.listen(0, '127.0.0.1');

    const oldSock = ioClient(started.url, { transports: ['websocket'] });
    const newSock = ioClient(started.url, { transports: ['websocket'] });
    const observer = ioClient(started.url, { transports: ['websocket'] });
    clients.push(oldSock, newSock, observer);
    await Promise.all([
      new Promise<void>((r) => oldSock.on('connect', r)),
      new Promise<void>((r) => newSock.on('connect', r)),
      new Promise<void>((r) => observer.on('connect', r)),
    ]);

    const firstJoin = await emitAck<{ peerId: string }>(oldSock, 'room:join', {
      roomId: 'client-room',
      displayName: 'Alice',
      clientId: 'tab-abc',
    });
    expect(firstJoin.ok).toBe(true);
    if (!firstJoin.ok) return;

    const peerLeftEvents: string[] = [];
    observer.on('peer:left', ({ peerId }: { peerId: string }) => {
      peerLeftEvents.push(peerId);
    });

    const secondJoin = await emitAck<{ peerId: string; peers: Array<{ peerId: string }> }>(
      newSock,
      'room:join',
      { roomId: 'client-room', displayName: 'Alice', clientId: 'tab-abc' },
    );
    expect(secondJoin.ok).toBe(true);
    if (!secondJoin.ok) return;

    expect(secondJoin.data.peerId).not.toBe(firstJoin.data.peerId);
    expect(secondJoin.data.peers).toHaveLength(0);
    const peers = await localRegistry.getRoom('client-room')!.roomManager.store.listPeers();
    expect(peers).toHaveLength(1);
    expect(peers[0].peerId).toBe(secondJoin.data.peerId);
    expect(destroySpy).not.toHaveBeenCalled();

    // Even if oldSock disconnects afterwards, it should be a no-op
    oldSock.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    expect(destroySpy).not.toHaveBeenCalled();

    await localRegistry.closeAll();
    await localServer.close();
  });

  it('REQ-4: duplicate display names are disambiguated in SessionManager participants', async () => {
    const { FileSessionStore } = await import('../src/sessions/FileSessionStore.js');
    const { SessionManager } = await import('../src/sessions/SessionManager.js');
    const os = await import('node:os');
    const path = await import('node:path');
    const fs = await import('node:fs/promises');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vidcall-sess-'));
    const sessionManager = new SessionManager({ store: new FileSessionStore(tmpDir) });

    const localConfig = loadConfig({ PORT: '4005', GEMINI_API_KEY: 'test-key' });
    const localRegistry = new RoomRegistry({ config: localConfig, workerPool, sessionManager });
    const localServer = new SignalingServer({
      config: localConfig,
      workerPool,
      roomRegistry: localRegistry,
      sessionManager,
    });
    const started = await localServer.listen(0, '127.0.0.1');

    const p1 = ioClient(started.url, { transports: ['websocket'] });
    const p2 = ioClient(started.url, { transports: ['websocket'] });
    clients.push(p1, p2);
    await Promise.all([
      new Promise<void>((r) => p1.on('connect', r)),
      new Promise<void>((r) => p2.on('connect', r)),
    ]);

    await emitAck(p1, 'room:join', { roomId: 'dup-room', displayName: 'Alex' });
    await emitAck(p2, 'room:join', { roomId: 'dup-room', displayName: 'Alex' });

    const active = sessionManager.getActiveSession('dup-room');
    expect(active?.participants).toEqual(['Alex', 'Alex (2)']);

    await localRegistry.closeAll();
    await localServer.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('REQ-10: VideoCompositor caps rendered tiles at maxTiles (default 6) prioritizing screen and active speaker', async () => {
    const jpeg = (await import('jpeg-js')).default;
    const { VideoCompositor } = await import('../src/ai/VideoCompositor.js');
    const compositor = new VideoCompositor();

    const makeJpegBase64 = (r: number, g: number, b: number) => {
      const data = new Uint8Array(16 * 16 * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
      return jpeg.encode({ width: 16, height: 16, data }, 70).data.toString('base64');
    };

    const now = 10_000;
    for (let i = 1; i <= 7; i++) {
      compositor.upsertFrame({
        peerId: `peer-${i}`,
        label: `User ${i}`,
        source: 'webcam',
        jpegBase64: makeJpegBase64(i * 20, 40, 80),
        receivedAt: now + i * 10,
      });
    }
    compositor.upsertFrame({
      peerId: 'peer-1',
      label: 'User 1 (Screen)',
      source: 'screen',
      jpegBase64: makeJpegBase64(250, 250, 250),
      receivedAt: now + 5,
    });

    const rendered = compositor.renderComposite({
      activeSpeakerPeerId: 'peer-1',
      activeSpeakerName: 'User 1',
      now: now + 100,
    });
    expect(rendered).not.toBeNull();
    expect(rendered?.feedCount).toBe(6);
  });
});
