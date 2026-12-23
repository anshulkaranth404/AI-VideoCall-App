import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentManager } from '../src/ai/AiAgentManager.js';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import type { AiAgentState } from '../src/mediasoup/RoomStore.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { SignalingServer, type AckResult } from '../src/signaling/SignalingServer.js';

function createMockWorker() {
  const emitter = new EventEmitter();
  let tSeq = 0;
  let pSeq = 0;
  let cSeq = 0;

  return Object.assign(emitter, {
    pid: 999,
    closed: false,
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
    createRouter: vi.fn(async () => {
      const alo = Object.assign(new EventEmitter(), {
        id: 'alo',
        closed: false,
        addProducer: vi.fn(async () => undefined),
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
      });
      return {
        id: `router-${Math.random().toString(36).slice(2, 6)}`,
        rtpCapabilities: { codecs: [] },
        closed: false,
        _alo: alo,
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
        canConsume: vi.fn(() => true),
        createAudioLevelObserver: vi.fn(async () => alo),
        createWebRtcTransport: vi.fn(async () => ({
          id: `t-${++tSeq}`,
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
        })),
      };
    }),
  });
}

function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<AckResult<T>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: AckResult<T>) => resolve(res));
  });
}

async function connectSocket(url: string): Promise<ClientSocket> {
  const socket = ioClient(url, { transports: ['websocket'] });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
  return socket;
}

describe('REQ-2,4,5,6,8,9: Multi-room SignalingServer isolation & HTTP API', () => {
  let tempDir: string;
  let server: SignalingServer;
  let registry: RoomRegistry;
  let sessionManager: SessionManager;
  let workerPool: WorkerPool;
  let baseUrl: string;
  const sockets: ClientSocket[] = [];

  async function setupServer(envOverrides: Record<string, string> = {}) {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-msig-'));
    const config = loadConfig({
      MEDIASOUP_WORKERS: '1',
      CORS_ORIGIN: '*',
      MAX_ROOMS: '3',
      MAX_PARTICIPANTS_PER_ROOM: '2',
      MAX_CONCURRENT_AI_AGENTS: '2',
      ...envOverrides,
    });
    workerPool = new WorkerPool(config, (async () => createMockWorker()) as never);
    await workerPool.init();

    const serverRef: { current?: SignalingServer } = {};
    sessionManager = new SessionManager({
      store: new FileSessionStore(tempDir),
      callbacks: {
        onArtifactAdded: (artifact, roomId) => serverRef.current?.broadcastArtifact(roomId, artifact),
        onArtifactRemoved: (id, roomId) => serverRef.current?.broadcastArtifactRemoved(roomId, id),
        onTranscriptEntry: (entry, roomId) => serverRef.current?.broadcastTranscriptEntry(roomId, entry),
      },
    });

    registry = new RoomRegistry({
      config,
      workerPool,
      sessionManager,
      callbacks: {
        onSpeakerActive: (roomId, peerId) => serverRef.current?.broadcastSpeakerActive(roomId, peerId),
        onAiStateChange: (roomId, state, message) =>
          serverRef.current?.broadcastAiState(roomId, state, message),
        onAiProducerNew: (roomId, producer) =>
          serverRef.current?.broadcastProducerNew(roomId, producer),
        onAiProducerClosed: (roomId, producerId, peerId) =>
          serverRef.current?.broadcastProducerClosed(roomId, producerId, peerId),
        onToolStatus: (roomId, event) => serverRef.current?.broadcastToolStatus(roomId, event),
      },
      aiAgentManagerFactory: ({ roomId, roomManager, callbacks }) => {
        let state: AiAgentState = 'absent';
        return {
          invite: async () => {
            state = 'listening';
            await roomManager.store.setAiState(state);
            callbacks.onStateChange(state);
            return state;
          },
          remove: async () => {
            state = 'absent';
            await roomManager.store.setAiState(state);
            callbacks.onStateChange(state);
            return state;
          },
          handleRoomEmpty: async () => {
            state = 'absent';
            await roomManager.store.setAiState(state);
          },
          setStandby: async (standby: boolean) => {
            state = standby ? 'standby' : 'listening';
            await roomManager.store.setAiState(state);
            callbacks.onStateChange(state);
            return state;
          },
          setBargeInEnabled: async (enabled: boolean) => enabled,
          isActiveOrConnecting: () => state !== 'absent' && state !== 'error',
          handleVideoFrame: vi.fn(),
          handleHumanAudioProducer: vi.fn(),
          handleProducerPaused: vi.fn(),
          handleProducerResumed: vi.fn(),
          handleProducerClosed: vi.fn(),
          handlePeerLeft: vi.fn(),
          _roomId: roomId,
        } as unknown as AiAgentManager;
      },
    });

    server = new SignalingServer({
      config,
      workerPool,
      roomRegistry: registry,
      sessionManager,
    });
    serverRef.current = server;
    const addr = await server.listen(0, '127.0.0.1');
    baseUrl = addr.url;
  }

  beforeEach(async () => {
    await setupServer();
  });

  afterEach(async () => {
    while (sockets.length > 0) {
      sockets.pop()?.disconnect();
    }
    await registry.closeAll();
    await server.close();
    await workerPool.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('REQ-2: POST /api/rooms creates codes, GET /api/rooms/:roomId/status reports room state, and legacy /api/room/status is removed', async () => {
    const legacyRes = await fetch(`${baseUrl}/api/room/status`);
    expect(legacyRes.status).toBe(404);

    const createRes = await fetch(`${baseUrl}/api/rooms`, { method: 'POST' });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { roomId: string };
    expect(created.roomId).toMatch(/^[a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3}$/);

    const emptyStatusRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/status`);
    expect(emptyStatusRes.status).toBe(200);
    const emptyStatus = (await emptyStatusRes.json()) as {
      roomId: string;
      exists: boolean;
      participantCount: number;
      aiState: string;
      maxParticipants: number;
    };
    expect(emptyStatus).toMatchObject({
      roomId: created.roomId,
      exists: false,
      participantCount: 0,
      participants: [],
      aiState: 'absent',
      maxParticipants: 2,
    });

    const badStatusRes = await fetch(`${baseUrl}/api/rooms/x!/status`);
    expect(badStatusRes.status).toBe(400);
  });

  it('REQ-5 & REQ-6 & REQ-8: isolates rooms strictly, requires roomId on room:join, scopes clientId eviction and maxParticipants per room, and filters /api/sessions?roomId=', async () => {
    const sA1 = await connectSocket(baseUrl);
    const sB1 = await connectSocket(baseUrl);
    sockets.push(sA1, sB1);

    // Missing roomId rejected
    const missingRoom = await emitAck(sA1, 'room:join', { displayName: 'Alice' });
    expect(missingRoom.ok).toBe(false);

    // Same clientId in two different rooms must NOT evict each other
    const jA1 = await emitAck<{ roomId: string; peerId: string }>(sA1, 'room:join', {
      roomId: 'room-alpha',
      displayName: 'Alice',
      clientId: 'shared-browser',
    });
    const jB1 = await emitAck<{ roomId: string; peerId: string }>(sB1, 'room:join', {
      roomId: 'room-beta',
      displayName: 'Bob',
      clientId: 'shared-browser',
    });
    expect(jA1.ok).toBe(true);
    expect(jB1.ok).toBe(true);

    // Listen for cross-room leaks on sB1 while room-alpha receives events
    const leakedEvents: Array<{ evt: string; payload: unknown }> = [];
    for (const evt of [
      'peer:joined',
      'peer:left',
      'ai:state',
      'session:artifact',
      'session:transcript',
    ]) {
      sB1.on(evt, (payload) => {
        if (evt === 'peer:joined' && (payload as { displayName?: string }).displayName === 'Dave') {
          return; // Dave legitimately joined room-beta
        }
        leakedEvents.push({ evt, payload });
      });
    }

    const sA2 = await connectSocket(baseUrl);
    sockets.push(sA2);
    const jA2 = await emitAck(sA2, 'room:join', {
      roomId: 'room-alpha',
      displayName: 'Charlie',
    });
    expect(jA2.ok).toBe(true);

    // room-alpha now at capacity (2), so 3rd peer gets ROOM_FULL; room-beta still allows joins
    const sA3 = await connectSocket(baseUrl);
    sockets.push(sA3);
    const jA3 = await emitAck(sA3, 'room:join', {
      roomId: 'room-alpha',
      displayName: 'Dave',
    });
    expect(jA3.ok).toBe(false);
    if (!jA3.ok) expect(jA3.error.code).toBe('ROOM_FULL');

    const jB2 = await emitAck(sA3, 'room:join', {
      roomId: 'room-beta',
      displayName: 'Dave',
    });
    expect(jB2.ok).toBe(true);

    // AI invite and artifact in room-alpha should not leak to room-beta
    const aiInviteRes = await emitAck<{ aiState: string }>(sA1, 'ai:invite', {});
    expect(aiInviteRes.ok).toBe(true);

    await sessionManager.addArtifact(
      {
        id: 'art-alpha',
        kind: 'card',
        title: 'Alpha Note',
        sourceTool: 'generate_card',
        createdAt: Date.now(),
      },
      'room-alpha',
    );
    await sessionManager.addTranscriptEntry(
      {
        id: 'tx-alpha',
        speaker: 'Alice',
        role: 'user',
        text: 'Alpha only',
        timestamp: Date.now(),
        final: true,
      },
      'room-alpha',
    );

    await new Promise((r) => setTimeout(r, 50));
    expect(leakedEvents).toEqual([]);

    // /health reflects multi-room metrics without legacy single-room fields
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health).toMatchObject({
      status: 'ok',
      activeRooms: 2,
      maxRooms: 3,
      totalParticipants: 4,
      activeAiAgents: 1,
      maxConcurrentAiAgents: 2,
    });
    expect(health).not.toHaveProperty('roomParticipants');
    expect(health).not.toHaveProperty('aiState');

    // /api/sessions?roomId= filters accurately
    const alphaSessionsRes = await fetch(`${baseUrl}/api/sessions?roomId=room-alpha`);
    const alphaSessions = (await alphaSessionsRes.json()) as {
      sessions: Array<{ roomId: string }>;
    };
    expect(alphaSessions.sessions).toHaveLength(1);
    expect(alphaSessions.sessions[0].roomId).toBe('room-alpha');
  });

  it('REQ-4 & REQ-2: destroys room when last peer leaves and enforces MAX_ROOMS on POST /api/rooms', async () => {
    const s1 = await connectSocket(baseUrl);
    const s2 = await connectSocket(baseUrl);
    const s3 = await connectSocket(baseUrl);
    sockets.push(s1, s2, s3);

    expect((await emitAck(s1, 'room:join', { roomId: 'room-one', displayName: 'A' })).ok).toBe(true);
    expect((await emitAck(s2, 'room:join', { roomId: 'room-two', displayName: 'B' })).ok).toBe(true);
    expect((await emitAck(s3, 'room:join', { roomId: 'room-three', displayName: 'C' })).ok).toBe(true);

    // MAX_ROOMS = 3 reached -> POST /api/rooms returns 503 ROOM_LIMIT_REACHED
    const limitRes = await fetch(`${baseUrl}/api/rooms`, { method: 'POST' });
    expect(limitRes.status).toBe(503);

    // Last peer leaves room-one -> room-one destroyed -> POST /api/rooms succeeds again
    await emitAck(s1, 'room:leave', {});
    await new Promise((r) => setTimeout(r, 50));

    expect(registry.getRoom('room-one')).toBeUndefined();
    expect(registry.getRoom('room-two')).toBeDefined();

    const afterLeaveRes = await fetch(`${baseUrl}/api/rooms`, { method: 'POST' });
    expect(afterLeaveRes.status).toBe(201);
  });
});
