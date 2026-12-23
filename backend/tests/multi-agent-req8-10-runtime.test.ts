import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileAgentStore } from '../src/agents/FileAgentStore.js';
import type { ActiveAiAgentInfo, AgentSummary } from '../src/agents/types.js';
import type { AiAgentManager, AiAgentManagerDeps } from '../src/ai/AiAgentManager.js';
import { MultiAgentRoomManager } from '../src/ai/MultiAgentRoomManager.js';
import { AuthService } from '../src/auth/AuthService.js';
import { FileAuthSessionStore } from '../src/auth/FileAuthSessionStore.js';
import { FileUserStore } from '../src/auth/FileUserStore.js';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import type { AiAgentState } from '../src/mediasoup/RoomStore.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer, type AckResult } from '../src/signaling/SignalingServer.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';
import { FileToolConfigStore } from '../src/tools/FileToolConfigStore.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];
const registriesToClose: RoomRegistry[] = [];
const socketsToClose: ClientSocket[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-multi-runtime-'));
  tempDirs.push(dir);
  return dir;
}

function createMockWorker() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid: 777,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => {
      const alo = Object.assign(new EventEmitter(), {
        id: 'alo',
        closed: false,
        addProducer: vi.fn(async () => undefined),
        removeProducer: vi.fn(async () => undefined),
        close: vi.fn(),
      });
      return {
        id: `router-${Math.random().toString(36).slice(2, 6)}`,
        rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
        closed: false,
        close: vi.fn(),
        canConsume: vi.fn(() => true),
        createAudioLevelObserver: vi.fn(async () => alo),
      };
    }),
  });
}

function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<AckResult<T>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: AckResult<T>) => resolve(res));
  });
}

afterEach(async () => {
  while (socketsToClose.length > 0) {
    socketsToClose.pop()!.disconnect();
  }
  while (registriesToClose.length > 0) {
    await registriesToClose.pop()!.closeAll();
  }
  while (serversToClose.length > 0) {
    await serversToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-8, REQ-9, REQ-10: Multi-Agent Room Runtime, Cross-Agent Sync & Signaling', () => {
  it('supports up to 3 simultaneous agents with distinct peerIds/SSRCs, rejects 4th, syncs cross-agent context, and tears down cleanly', async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'z'.repeat(32),
      GEMINI_API_KEY: 'test-key',
      MAX_CONCURRENT_AI_AGENTS: '10',
    });

    const userStore = new FileUserStore(dir);
    const teamStore = new FileTeamStore(dir);
    const toolConfigStore = new FileToolConfigStore(dir);
    const agentStore = new FileAgentStore(dir);
    const authSessionStore = new FileAuthSessionStore(dir);
    const authService = new AuthService({ config, userStore, teamStore, authSessionStore });

    const aliceLogin = await authService.signup({
      email: 'alice@example.com',
      password: 'password',
      displayName: 'Alice',
    });
    const teamA = await teamStore.createTeam({ name: 'Team A', now: 100 });
    const teamAgent = await agentStore.createAgent({
      scope: 'team',
      ownerId: teamA.teamId,
      name: 'Team Only Agent',
      customPrompt: '',
      voice: 'default',
      enabledBuiltInTools: [],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 100,
    });

    const a1 = await agentStore.createAgent({
      scope: 'personal',
      ownerId: aliceLogin.user.userId,
      name: 'Lydia',
      customPrompt: 'Be empathetic.',
      voice: 'Aoede',
      enabledBuiltInTools: ['generate_card'],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 100,
    });
    const a2 = await agentStore.createAgent({
      scope: 'personal',
      ownerId: aliceLogin.user.userId,
      name: 'Audit Agent',
      customPrompt: 'Check compliance.',
      voice: 'Charon',
      enabledBuiltInTools: ['summarize_transcript'],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 101,
    });
    const a3 = await agentStore.createAgent({
      scope: 'personal',
      ownerId: aliceLogin.user.userId,
      name: 'Coach',
      customPrompt: 'Give concise feedback.',
      voice: 'Kore',
      enabledBuiltInTools: [],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 102,
    });
    const a4 = await agentStore.createAgent({
      scope: 'personal',
      ownerId: aliceLogin.user.userId,
      name: 'Fourth Agent',
      customPrompt: '',
      voice: 'Puck',
      enabledBuiltInTools: [],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 103,
    });

    const spawnedDeps: AiAgentManagerDeps[] = [];
    const contextMessagesByAgent = new Map<string, string[]>();
    const agentCallbacks = new Map<string, AiAgentManagerDeps>();

    const workerPool = {
      size: 1,
      getNextWorker: () => createMockWorker(),
      close: vi.fn(),
    } as unknown as WorkerPool;

    const serverRef: { current?: SignalingServer } = {};
    const roomRegistry = new RoomRegistry({
      config,
      workerPool,
      teamStore,
      toolConfigStore,
      agentStore,
      callbacks: {
        onAiStateChange: (roomId, state, message, agents) =>
          serverRef.current?.broadcastAiState(roomId, state, message, agents),
        onAiProducerNew: (roomId, producer) =>
          serverRef.current?.broadcastProducerNew(roomId, producer),
        onAiProducerClosed: (roomId, producerId, peerId) =>
          serverRef.current?.broadcastProducerClosed(roomId, producerId, peerId),
        onToolStatus: (roomId, event) => serverRef.current?.broadcastToolStatus(roomId, event),
      },
      aiAgentManagerFactory: (deps) => {
        spawnedDeps.push(deps);
        const agentId = deps.agentId ?? 'default-assistant';
        agentCallbacks.set(agentId, deps);
        contextMessagesByAgent.set(agentId, []);
        let state: AiAgentState = 'absent';
        return {
          invite: vi.fn(async () => {
            state = 'listening';
            deps.callbacks.onStateChange(state);
            return state;
          }),
          remove: vi.fn(async () => {
            state = 'absent';
            deps.callbacks.onStateChange(state);
            return state;
          }),
          handleRoomEmpty: vi.fn(async () => {
            state = 'absent';
          }),
          setStandby: vi.fn(async (standby: boolean) => {
            state = standby ? 'standby' : 'listening';
            deps.callbacks.onStateChange(state);
            return state;
          }),
          setBargeInEnabled: vi.fn(async (enabled: boolean) => enabled),
          isActiveOrConnecting: vi.fn(() => state !== 'absent' && state !== 'error'),
          sendMeetingContextUpdate: vi.fn((ctx: string) => {
            contextMessagesByAgent.get(agentId)?.push(ctx);
          }),
          handleVideoFrame: vi.fn(),
          handleHumanAudioProducer: vi.fn(),
          handleProducerPaused: vi.fn(),
          handleProducerResumed: vi.fn(),
          handleProducerClosed: vi.fn(),
          handlePeerLeft: vi.fn(),
        } as unknown as AiAgentManager;
      },
    });
    registriesToClose.push(roomRegistry);

    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      authService,
      userStore,
      teamStore,
      toolConfigStore,
      agentStore,
      authSessionStore,
    });
    serverRef.current = server;
    serversToClose.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    const aliceCookie = `aether_sid=${encodeURIComponent(aliceLogin.rawToken)}`;
    const createRoomRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: aliceCookie },
      body: JSON.stringify({ meetingType: 'personal' }),
    });
    const { roomId } = (await createRoomRes.json()) as { roomId: string };

    const client = ioClient(url, {
      transports: ['websocket'],
      extraHeaders: { cookie: aliceCookie },
    });
    socketsToClose.push(client);
    await new Promise<void>((r) => client.on('connect', r));

    const joinRes = await emitAck<{
      aiState: AiAgentState;
      aiAgents: ActiveAiAgentInfo[];
      availableAgents: AgentSummary[];
    }>(client, 'room:join', { roomId, displayName: 'Alice' });
    expect(joinRes.ok).toBe(true);
    if (!joinRes.ok) return;
    expect(joinRes.data.aiAgents).toEqual([]);
    expect(joinRes.data.availableAgents.map((a) => a.name)).toEqual([
      'Lydia',
      'Audit Agent',
      'Coach',
      'Fourth Agent',
    ]);

    const receivedAiStates: Array<{ state: AiAgentState; agents?: ActiveAiAgentInfo[] }> = [];
    client.on('ai:state', (payload: { state: AiAgentState; agents?: ActiveAiAgentInfo[] }) => {
      receivedAiStates.push(payload);
    });

    // Invite 3 agents
    const inv1 = await emitAck<{ aiState: AiAgentState; agent: ActiveAiAgentInfo; agents: ActiveAiAgentInfo[] }>(
      client,
      'ai:invite',
      { agentId: a1.agentId },
    );
    expect(inv1.ok).toBe(true);
    if (!inv1.ok) return;
    expect(inv1.data.agent.name).toBe('Lydia');
    expect(inv1.data.agents).toHaveLength(1);

    // Duplicate invite of Lydia is idempotent
    const inv1Dup = await emitAck<{ agents: ActiveAiAgentInfo[] }>(client, 'ai:invite', {
      agentId: a1.agentId,
    });
    expect(inv1Dup.ok).toBe(true);
    if (inv1Dup.ok) {
      expect(inv1Dup.data.agents).toHaveLength(1);
    }

    const inv2 = await emitAck<{ agents: ActiveAiAgentInfo[] }>(client, 'ai:invite', {
      agentId: a2.agentId,
    });
    expect(inv2.ok).toBe(true);
    const inv3 = await emitAck<{ agents: ActiveAiAgentInfo[] }>(client, 'ai:invite', {
      agentId: a3.agentId,
    });
    expect(inv3.ok).toBe(true);
    if (!inv3.ok) return;
    expect(inv3.data.agents).toHaveLength(3);

    // Unique peerIds and SSRCs across the 3 agents
    const agentDeps = spawnedDeps.filter((d) => Boolean(d.agentId));
    const peerIds = agentDeps.map((d) => d.peerId);
    const ssrcs = agentDeps.map((d) => d.audioSsrc);
    expect(new Set(peerIds).size).toBe(3);
    expect(new Set(ssrcs).size).toBe(3);

    // 4th agent rejected with MAX_AGENTS_REACHED
    const inv4 = await emitAck(client, 'ai:invite', { agentId: a4.agentId });
    expect(inv4.ok).toBe(false);
    if (!inv4.ok) {
      expect(inv4.error.code).toBe('MAX_AGENTS_REACHED');
    }

    // Scope mismatch (team agent in personal room) rejected
    const invWrongScope = await emitAck(client, 'ai:invite', { agentId: teamAgent.agentId });
    expect(invWrongScope.ok).toBe(false);

    // Cross-agent transcript forwarding
    agentCallbacks.get(a1.agentId)?.onAgentTranscript?.('Lydia', 'Hello, I am Lydia.');
    expect(contextMessagesByAgent.get(a2.agentId)?.some((m) => m.includes('Lydia said: Hello, I am Lydia.'))).toBe(true);
    expect(contextMessagesByAgent.get(a3.agentId)?.some((m) => m.includes('Lydia said: Hello, I am Lydia.'))).toBe(true);
    expect(contextMessagesByAgent.get(a1.agentId)?.some((m) => m.includes('Lydia said:'))).toBe(false);

    // Standby a single agent
    const sb2 = await emitAck<{ agents: ActiveAiAgentInfo[] }>(client, 'ai:set-standby', {
      standby: true,
      agentId: a2.agentId,
    });
    expect(sb2.ok).toBe(true);
    if (sb2.ok) {
      expect(sb2.data.agents.find((x) => x.agentId === a2.agentId)?.state).toBe('standby');
      expect(sb2.data.agents.find((x) => x.agentId === a1.agentId)?.state).toBe('listening');
    }

    // Remove a single agent leaves 2 active
    const rem2 = await emitAck<{ aiState: AiAgentState; agents: ActiveAiAgentInfo[] }>(
      client,
      'ai:remove',
      { agentId: a2.agentId },
    );
    expect(rem2.ok).toBe(true);
    if (rem2.ok) {
      expect(rem2.data.agents).toHaveLength(2);
      expect(rem2.data.aiState).toBe('listening');
    }

    // Remove without agentId removes all remaining agents
    const remAll = await emitAck<{ aiState: AiAgentState; agents: ActiveAiAgentInfo[] }>(
      client,
      'ai:remove',
      {},
    );
    expect(remAll.ok).toBe(true);
    if (remAll.ok) {
      expect(remAll.data.agents).toEqual([]);
      expect(remAll.data.aiState).toBe('absent');
    }

    expect(receivedAiStates.length).toBeGreaterThan(0);
    expect(MultiAgentRoomManager).toBeDefined();
  });
});
