import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { SignalingServer, type AckResult } from '../src/signaling/SignalingServer.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];
const socketsToClose: ClientSocket[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-inroom-'));
  tempDirs.push(dir);
  return dir;
}

function createMockWorkerPool(): WorkerPool {
  let tSeq = 0;
  let pSeq = 0;
  const worker = Object.assign(new EventEmitter(), {
    pid: 1,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => ({
      id: 'router-1',
      rtpCapabilities: { codecs: [] },
      closed: false,
      close: vi.fn(),
      canConsume: vi.fn(() => true),
      createAudioLevelObserver: vi.fn(async () =>
        Object.assign(new EventEmitter(), {
          id: 'alo',
          addProducer: vi.fn(async () => undefined),
          close: vi.fn(),
        }),
      ),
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
        consume: vi.fn(),
      })),
    })),
  });
  return {
    size: 1,
    getNextWorker: () => worker,
    close: vi.fn(),
  } as unknown as WorkerPool;
}

function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<AckResult<T>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: AckResult<T>) => resolve(res));
  });
}

async function connectSocket(url: string): Promise<ClientSocket> {
  const socket = ioClient(url, { transports: ['websocket'] });
  socketsToClose.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (err) => reject(err));
  });
  return socket;
}

afterEach(async () => {
  while (socketsToClose.length > 0) {
    socketsToClose.pop()!.disconnect();
  }
  while (serversToClose.length > 0) {
    await serversToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-12: Server-Enforced In-Room RBAC & Moderation', () => {
  it('enforces viewer/participant restrictions, host role assignment, moderator moderation + host protection, and host transfer/end', async () => {
    const dir = await makeTempDir();
    const config = loadConfig({});
    const workerPool = createMockWorkerPool();
    const sessionManager = new SessionManager({ store: new FileSessionStore(dir) });
    const roomRegistry = new RoomRegistry({
      config,
      workerPool,
      sessionManager,
      aiAgentManagerFactory: () =>
        ({
          isActiveOrConnecting: () => false,
          getState: () => 'absent',
          handleRoomEmpty: async () => undefined,
          invite: async () => 'listening',
          remove: async () => 'absent',
          setStandby: async () => 'standby',
          setBargeInEnabled: async () => false,
          handleHumanAudioProducer: () => undefined,
          handleProducerPaused: () => undefined,
          handleProducerResumed: () => undefined,
          handleProducerClosed: () => undefined,
          handlePeerLeft: () => undefined,
          handleVideoFrame: () => undefined,
        }) as never,
    });
    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      sessionManager,
    });
    serversToClose.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    const createRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meetingType: 'personal',
        settingsOverride: {
          allowParticipantScreenShare: false,
          allowParticipantAiControl: false,
        },
      }),
    });
    const { roomId, hostToken } = (await createRes.json()) as {
      roomId: string;
      hostToken: string;
    };

    const hostSock = await connectSocket(url);
    const modSock = await connectSocket(url);
    const partSock = await connectSocket(url);

    const hostJoin = await emitAck<{ peerId: string; roomRole: string }>(hostSock, 'room:join', {
      roomId,
      displayName: 'Host',
      hostToken,
    });
    expect(hostJoin.ok && hostJoin.data.roomRole).toBe('host');

    const modJoin = await emitAck<{ peerId: string; roomRole: string }>(modSock, 'room:join', {
      roomId,
      displayName: 'Mod',
      clientId: 'client-mod',
    });
    const partJoin = await emitAck<{ peerId: string; roomRole: string }>(partSock, 'room:join', {
      roomId,
      displayName: 'Part',
      clientId: 'client-part',
    });
    if (!hostJoin.ok || !modJoin.ok || !partJoin.ok) throw new Error('Join failed');

    // Participant blocked from screen share and AI control
    const partTransport = await emitAck<{ id: string }>(partSock, 'transport:create', {
      direction: 'send',
    });
    if (!partTransport.ok) throw new Error('Transport failed');

    const screenAttempt = await emitAck(partSock, 'producer:create', {
      transportId: partTransport.data.id,
      kind: 'video',
      rtpParameters: {},
      appData: { source: 'screen' },
    });
    expect(screenAttempt.ok).toBe(false);
    if (!screenAttempt.ok) expect(screenAttempt.error.code).toBe('FORBIDDEN');

    const aiAttempt = await emitAck(partSock, 'ai:invite', {});
    expect(aiAttempt.ok).toBe(false);
    if (!aiAttempt.ok) expect(aiAttempt.error.code).toBe('FORBIDDEN');

    // Participant can publish mic audio
    const micAttempt = await emitAck<{ producerId: string }>(partSock, 'producer:create', {
      transportId: partTransport.data.id,
      kind: 'audio',
      rtpParameters: {},
      appData: { source: 'mic' },
    });
    expect(micAttempt.ok).toBe(true);

    // Host promotes modSock to moderator and demotes partSock? Wait: first let's promote modSock
    const nonHostRoleAttempt = await emitAck(partSock, 'room:set-role', {
      targetPeerId: modJoin.data.peerId,
      roomRole: 'viewer',
    });
    expect(nonHostRoleAttempt.ok).toBe(false);

    const setModRes = await emitAck(hostSock, 'room:set-role', {
      targetPeerId: modJoin.data.peerId,
      roomRole: 'moderator',
    });
    expect(setModRes.ok).toBe(true);

    // Moderator can mute participant, cannot mute host
    const modMuteHost = await emitAck(modSock, 'room:mute-peer', {
      targetPeerId: hostJoin.data.peerId,
    });
    expect(modMuteHost.ok).toBe(false);
    if (!modMuteHost.ok) expect(modMuteHost.error.code).toBe('FORBIDDEN');

    const modMutePart = await emitAck(modSock, 'room:mute-peer', {
      targetPeerId: partJoin.data.peerId,
    });
    expect(modMutePart.ok).toBe(true);

    // Host demotes partSock to viewer -> blocked from audio producer
    const setViewerRes = await emitAck(hostSock, 'room:set-role', {
      targetPeerId: partJoin.data.peerId,
      roomRole: 'viewer',
    });
    expect(setViewerRes.ok).toBe(true);

    const viewerMicAttempt = await emitAck(partSock, 'producer:create', {
      transportId: partTransport.data.id,
      kind: 'audio',
      rtpParameters: {},
      appData: { source: 'mic' },
    });
    expect(viewerMicAttempt.ok).toBe(false);
    if (!viewerMicAttempt.ok) expect(viewerMicAttempt.error.code).toBe('FORBIDDEN');

    // Moderator kicks & bans partSock -> rejoin rejected with BANNED_FROM_ROOM
    const kickRes = await emitAck(modSock, 'room:kick', {
      targetPeerId: partJoin.data.peerId,
      ban: true,
    });
    expect(kickRes.ok).toBe(true);

    const partSockRetry = await connectSocket(url);
    const rejoinRes = await emitAck(partSockRetry, 'room:join', {
      roomId,
      displayName: 'Part',
      clientId: 'client-part',
    });
    expect(rejoinRes.ok).toBe(false);
    if (!rejoinRes.ok) expect(rejoinRes.error.code).toBe('BANNED_FROM_ROOM');

    // Host disconnects -> host automatically transfers to modSock
    const hostChangedPromise = new Promise<{ hostPeerId: string }>((resolve) => {
      modSock.once('room:host-changed', resolve);
    });
    hostSock.disconnect();
    const hostChanged = await hostChangedPromise;
    expect(hostChanged.hostPeerId).toBe(modJoin.data.peerId);

    // New host ends meeting for all
    const endRes = await emitAck(modSock, 'room:end', {});
    expect(endRes.ok).toBe(true);
  });
});
