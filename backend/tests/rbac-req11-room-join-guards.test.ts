import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/AuthService.js';
import { FileAuthSessionStore } from '../src/auth/FileAuthSessionStore.js';
import { FileUserStore } from '../src/auth/FileUserStore.js';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer, type AckResult } from '../src/signaling/SignalingServer.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';
import { FileToolConfigStore } from '../src/tools/FileToolConfigStore.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];
const socketsToClose: ClientSocket[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-roomguards-'));
  tempDirs.push(dir);
  return dir;
}

function createMockWorkerPool(): WorkerPool {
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
        Object.assign(new EventEmitter(), { id: 'alo', addProducer: vi.fn(), close: vi.fn() }),
      ),
      createWebRtcTransport: vi.fn(),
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

async function connectSocket(url: string, cookie?: string): Promise<ClientSocket> {
  const socket = ioClient(url, {
    transports: ['websocket'],
    ...(cookie ? { extraHeaders: { cookie } } : {}),
  });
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

describe('REQ-11: Room Creation, Pre-Call Tool Selection & Socket.IO Join Guards', () => {
  it('enforces team vs personal room creation, rejects team tool IDs in personal rooms, and enforces team membership + guest blocking on room:join', { timeout: 15000 }, async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      ALLOW_GUEST_JOIN: 'true',
      SESSION_SECRET: 'q'.repeat(32),
    });
    const userStore = new FileUserStore(dir);
    const teamStore = new FileTeamStore(dir);
    const toolConfigStore = new FileToolConfigStore(dir);
    const authSessionStore = new FileAuthSessionStore(dir);
    const authService = new AuthService({
      config,
      userStore,
      teamStore,
      authSessionStore,
    });
    const workerPool = createMockWorkerPool();
    const roomRegistry = new RoomRegistry({ config, workerPool, teamStore, toolConfigStore });
    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      authService,
      userStore,
      teamStore,
      toolConfigStore,
      authSessionStore,
    });
    serversToClose.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    const team = await teamStore.createTeam({ name: 'Backend', now: 100 });
    const ownerLogin = await authService.signup({
      email: 'owner@backend.io',
      password: 'test-password',
      displayName: 'Owner',
    });
    await userStore.assignTeam(ownerLogin.user.userId, team.teamId);
    await userStore.updateGlobalRole(ownerLogin.user.userId, 'owner');
    await teamStore.updateTeam(team.teamId, { ownerUserId: ownerLogin.user.userId, now: 120 });

    await teamStore.createMember({
      teamId: team.teamId,
      teamName: team.name,
      name: 'Teammate',
      number: '111',
      email: 'mate@backend.io',
      now: 130,
    });
    const mateLogin = await authService.signup({
      email: 'mate@backend.io',
      password: 'test-password',
      displayName: 'Teammate',
    });
    const outsiderLogin = await authService.signup({
      email: 'outsider@other.io',
      password: 'test-password',
      displayName: 'Outsider',
    });

    const teamTool = await toolConfigStore.createToolConfig({
      scope: 'team',
      ownerId: team.teamId,
      name: 'Team Tool',
      transport: 'http',
      url: 'https://mcp.example.com/team',
      enabled: true,
      now: 140,
    });
    const matePersonalTool = await toolConfigStore.createToolConfig({
      scope: 'personal',
      ownerId: mateLogin.user.userId,
      name: 'Mate Personal Tool',
      transport: 'http',
      url: 'https://mcp.example.com/mate',
      enabled: true,
      now: 140,
    });

    const ownerCookie = `aether_sid=${encodeURIComponent(ownerLogin.rawToken)}`;
    const mateCookie = `aether_sid=${encodeURIComponent(mateLogin.rawToken)}`;
    const outsiderCookie = `aether_sid=${encodeURIComponent(outsiderLogin.rawToken)}`;

    // Member cannot create a Team Meeting
    const memberCreateTeamRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: mateCookie },
      body: JSON.stringify({ meetingType: 'team', teamId: team.teamId }),
    });
    expect(memberCreateTeamRes.status).toBe(403);

    // Owner creates Team Meeting
    const ownerCreateTeamRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify({ meetingType: 'team', teamId: team.teamId }),
    });
    expect(ownerCreateTeamRes.status).toBe(201);
    const teamRoom = (await ownerCreateTeamRes.json()) as {
      roomId: string;
      hostToken: string;
      meetingType: string;
      teamId: string;
    };
    expect(teamRoom.meetingType).toBe('team');
    expect(teamRoom.teamId).toBe(team.teamId);

    // Guest & Outsider rejected on team room:join; Teammate & Owner allowed
    const guestSock = await connectSocket(url);
    const guestJoinTeam = await emitAck(guestSock, 'room:join', {
      roomId: teamRoom.roomId,
      displayName: 'Anon Guest',
    });
    expect(guestJoinTeam.ok).toBe(false);
    if (!guestJoinTeam.ok) expect(guestJoinTeam.error.code).toBe('AUTH_REQUIRED');

    const outsiderSock = await connectSocket(url, outsiderCookie);
    const outsiderJoinTeam = await emitAck(outsiderSock, 'room:join', {
      roomId: teamRoom.roomId,
      displayName: 'Outsider',
    });
    expect(outsiderJoinTeam.ok).toBe(false);
    if (!outsiderJoinTeam.ok) expect(outsiderJoinTeam.error.code).toBe('TEAM_MEMBERSHIP_REQUIRED');

    const ownerSock = await connectSocket(url, ownerCookie);
    const ownerJoinTeam = await emitAck<{ roomRole: string }>(ownerSock, 'room:join', {
      roomId: teamRoom.roomId,
      displayName: 'Owner',
      hostToken: teamRoom.hostToken,
    });
    expect(ownerJoinTeam.ok).toBe(true);
    if (ownerJoinTeam.ok) expect(ownerJoinTeam.data.roomRole).toBe('host');

    const mateSock = await connectSocket(url, mateCookie);
    const mateJoinTeam = await emitAck<{ roomRole: string }>(mateSock, 'room:join', {
      roomId: teamRoom.roomId,
      displayName: 'Teammate',
    });
    expect(mateJoinTeam.ok).toBe(true);
    if (mateJoinTeam.ok) expect(mateJoinTeam.data.roomRole).toBe('participant');

    // Member creates Personal Meeting: cannot attach teamTool.configId
    const badPersonalRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: mateCookie },
      body: JSON.stringify({
        meetingType: 'personal',
        selectedToolConfigIds: [teamTool.configId],
      }),
    });
    expect(badPersonalRes.status).toBe(403);

    const okPersonalRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: mateCookie },
      body: JSON.stringify({
        meetingType: 'personal',
        selectedToolConfigIds: [],
      }),
    });
    expect(okPersonalRes.status).toBe(201);
    const personalRoom = (await okPersonalRes.json()) as { roomId: string; hostToken: string };

    // Pre-call tool selection updates personal tools & blocks team tools
    const badPrecallRes = await fetch(`${url}/api/rooms/${personalRoom.roomId}/precall-tools`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: mateCookie },
      body: JSON.stringify({ selectedToolConfigIds: [teamTool.configId] }),
    });
    expect(badPrecallRes.status).toBe(403);

    const okPrecallRes = await fetch(`${url}/api/rooms/${personalRoom.roomId}/precall-tools`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: mateCookie },
      body: JSON.stringify({ selectedToolConfigIds: [matePersonalTool.configId] }),
    });
    expect(okPrecallRes.status).toBe(200);

    // Guest CAN join personal room when ALLOW_GUEST_JOIN=true
    const guestPersonalSock = await connectSocket(url);
    const guestJoinPersonal = await emitAck<{ roomRole: string }>(guestPersonalSock, 'room:join', {
      roomId: personalRoom.roomId,
      displayName: 'Personal Guest',
    });
    expect(guestJoinPersonal.ok).toBe(true);
    if (guestJoinPersonal.ok) expect(guestJoinPersonal.data.roomRole).toBe('host');
  });
});
