import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileAgentStore } from '../src/agents/FileAgentStore.js';
import { AGENT_VOICES, FALLBACK_AGENT_ID, type AgentConfigRecord } from '../src/agents/types.js';
import { AuthService } from '../src/auth/AuthService.js';
import { FileAuthSessionStore } from '../src/auth/FileAuthSessionStore.js';
import { FileUserStore } from '../src/auth/FileUserStore.js';
import { loadConfig } from '../src/config/env.js';
import type { McpClientManager } from '../src/mcp/McpClientManager.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';
import { FileToolConfigStore } from '../src/tools/FileToolConfigStore.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-agent-api-'));
  tempDirs.push(dir);
  return dir;
}

function createMinimalWorkerPool(): WorkerPool {
  const worker = Object.assign(new EventEmitter(), {
    pid: 1,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(),
  });
  return {
    size: 1,
    getNextWorker: () => worker,
    close: vi.fn(),
  } as unknown as WorkerPool;
}

afterEach(async () => {
  while (serversToClose.length > 0) {
    await serversToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-2: Agent REST API & RBAC Enforcement', () => {
  it('enforces catalog, Personal CRUD, Team member read-only vs owner/admin write, and room scope isolation', { timeout: 15000 }, async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'k'.repeat(32),
      ADMIN_EMAILS: 'admin@example.com',
    });
    const userStore = new FileUserStore(dir);
    const teamStore = new FileTeamStore(dir);
    const toolConfigStore = new FileToolConfigStore(dir);
    const agentStore = new FileAgentStore(dir);
    const authSessionStore = new FileAuthSessionStore(dir);
    const authService = new AuthService({
      config,
      userStore,
      teamStore,
      authSessionStore,
    });
    const mockMcpClientManager = {
      getServerStatuses: () => [
        { id: 'it-incidents', name: 'IT Incidents', connected: true, toolCount: 3 },
      ],
    } as unknown as McpClientManager;

    const workerPool = createMinimalWorkerPool();
    const roomRegistry = new RoomRegistry({
      config,
      workerPool,
      teamStore,
      toolConfigStore,
      agentStore,
      mcpClientManager: mockMcpClientManager,
    });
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
      mcpClientManager: mockMcpClientManager,
    });
    serversToClose.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    const teamA = await teamStore.createTeam({ name: 'Alpha', now: 100 });
    const teamB = await teamStore.createTeam({ name: 'Beta', now: 100 });

    const adminLogin = await authService.signup({
      email: 'admin@example.com',
      password: 'test-password',
      displayName: 'Admin',
    });
    const ownerALogin = await authService.signup({
      email: 'owner-a@example.com',
      password: 'test-password',
      displayName: 'Owner A',
    });
    await userStore.assignTeam(ownerALogin.user.userId, teamA.teamId);
    await userStore.updateGlobalRole(ownerALogin.user.userId, 'owner');
    await teamStore.updateTeam(teamA.teamId, { ownerUserId: ownerALogin.user.userId, now: 120 });

    const memberALogin = await authService.signup({
      email: 'member-a@example.com',
      password: 'test-password',
      displayName: 'Member A',
    });
    await userStore.assignTeam(memberALogin.user.userId, teamA.teamId);

    const outsiderLogin = await authService.signup({
      email: 'outsider@example.com',
      password: 'test-password',
      displayName: 'Outsider',
    });
    await userStore.assignTeam(outsiderLogin.user.userId, teamB.teamId);

    const adminCookie = `aether_sid=${encodeURIComponent(adminLogin.rawToken)}`;
    const ownerACookie = `aether_sid=${encodeURIComponent(ownerALogin.rawToken)}`;
    const memberACookie = `aether_sid=${encodeURIComponent(memberALogin.rawToken)}`;
    const outsiderCookie = `aether_sid=${encodeURIComponent(outsiderLogin.rawToken)}`;

    // 1. Catalog requires auth when AUTH_ENABLED=true and returns built-in tools, server MCPs, and voices
    expect((await fetch(`${url}/api/agents/catalog`)).status).toBe(401);
    const catRes = await fetch(`${url}/api/agents/catalog`, {
      headers: { cookie: memberACookie },
    });
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as {
      builtInTools: Array<{ id: string }>;
      serverMcps: Array<{ id: string }>;
      voices: string[];
    };
    expect(catBody.builtInTools.map((t) => t.id)).toEqual(['generate_card', 'summarize_transcript']);
    expect(catBody.serverMcps.map((m) => m.id)).toEqual(['it-incidents']);
    expect(catBody.voices).toEqual([...AGENT_VOICES]);

    // 2. Personal CRUD
    expect((await fetch(`${url}/api/me/agents`)).status).toBe(401);
    const createPersonal = await fetch(`${url}/api/me/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: memberACookie },
      body: JSON.stringify({
        name: 'Lydia',
        customPrompt: 'Personal assistant',
        voice: 'Aoede',
        enabledBuiltInTools: ['generate_card'],
        enabledServerMcpIds: ['it-incidents'],
        enabledToolConfigIds: [],
      }),
    });
    expect(createPersonal.status).toBe(201);
    const personalAgent = ((await createPersonal.json()) as { agent: AgentConfigRecord }).agent;
    expect(personalAgent.name).toBe('Lydia');

    // Outsider cannot see or mutate Member A's personal agent
    const outsiderMe = (await (
      await fetch(`${url}/api/me/agents`, { headers: { cookie: outsiderCookie } })
    ).json()) as { agents: AgentConfigRecord[] };
    expect(outsiderMe.agents).toEqual([]);
    expect(
      (
        await fetch(`${url}/api/me/agents/${personalAgent.agentId}`, {
          method: 'DELETE',
          headers: { cookie: outsiderCookie },
        })
      ).status,
    ).toBe(404);

    // 3. Team RBAC: Owner creates, Member reads with canEdit=false, Member cannot write (403), Outsider cannot read (403), Admin can write
    const ownerCreateTeamAgent = await fetch(`${url}/api/teams/${teamA.teamId}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ownerACookie },
      body: JSON.stringify({
        name: 'Audit Agent',
        customPrompt: 'Check compliance',
        voice: 'Charon',
        enabledBuiltInTools: ['summarize_transcript'],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
      }),
    });
    expect(ownerCreateTeamAgent.status).toBe(201);
    const teamAgent = ((await ownerCreateTeamAgent.json()) as { agent: AgentConfigRecord }).agent;

    const memberRead = await fetch(`${url}/api/teams/${teamA.teamId}/agents`, {
      headers: { cookie: memberACookie },
    });
    expect(memberRead.status).toBe(200);
    const memberReadBody = (await memberRead.json()) as {
      agents: AgentConfigRecord[];
      canEdit: boolean;
    };
    expect(memberReadBody.canEdit).toBe(false);
    expect(memberReadBody.agents.map((a) => a.name)).toEqual(['Audit Agent']);

    expect(
      (
        await fetch(`${url}/api/teams/${teamA.teamId}/agents`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: memberACookie },
          body: JSON.stringify({ name: 'Blocked' }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${url}/api/teams/${teamA.teamId}/agents`, {
          headers: { cookie: outsiderCookie },
        })
      ).status,
    ).toBe(403);

    const adminPatch = await fetch(`${url}/api/teams/${teamA.teamId}/agents/${teamAgent.agentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ name: 'Lead Audit Agent' }),
    });
    expect(adminPatch.status).toBe(200);

    // 4. Room agents strict scope isolation & fallback
    const personalRoomRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: memberACookie },
      body: JSON.stringify({ meetingType: 'personal' }),
    });
    const personalRoom = (await personalRoomRes.json()) as { roomId: string };
    const personalRoomAgents = (await (
      await fetch(`${url}/api/rooms/${personalRoom.roomId}/agents`, {
        headers: { cookie: memberACookie },
      })
    ).json()) as { scope: string; maxSimultaneous: number; available: Array<{ name: string }> };
    expect(personalRoomAgents.scope).toBe('personal');
    expect(personalRoomAgents.maxSimultaneous).toBe(3);
    expect(personalRoomAgents.available.map((a) => a.name)).toEqual(['Lydia']);

    const teamRoomRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ownerACookie },
      body: JSON.stringify({ meetingType: 'team', teamId: teamA.teamId }),
    });
    const teamRoom = (await teamRoomRes.json()) as { roomId: string };
    const teamRoomAgents = (await (
      await fetch(`${url}/api/rooms/${teamRoom.roomId}/agents`, {
        headers: { cookie: memberACookie },
      })
    ).json()) as { scope: string; available: Array<{ name: string }> };
    expect(teamRoomAgents.scope).toBe('team');
    expect(teamRoomAgents.available.map((a) => a.name)).toEqual(['Lead Audit Agent']);

    // Outsider personal room (no custom agents) returns built-in fallback AI Assistant
    const outsiderRoomRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: outsiderCookie },
      body: JSON.stringify({ meetingType: 'personal' }),
    });
    const outsiderRoom = (await outsiderRoomRes.json()) as { roomId: string };
    const outsiderRoomAgents = (await (
      await fetch(`${url}/api/rooms/${outsiderRoom.roomId}/agents`, {
        headers: { cookie: outsiderCookie },
      })
    ).json()) as { available: Array<{ agentId: string; name: string; isFallback?: boolean }> };
    expect(outsiderRoomAgents.available).toHaveLength(1);
    expect(outsiderRoomAgents.available[0].agentId).toBe(FALLBACK_AGENT_ID);
    expect(outsiderRoomAgents.available[0].isFallback).toBe(true);
  });
});
