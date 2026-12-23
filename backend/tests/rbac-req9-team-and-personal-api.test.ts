import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/AuthService.js';
import { FileAuthSessionStore } from '../src/auth/FileAuthSessionStore.js';
import { FileUserStore } from '../src/auth/FileUserStore.js';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';
import { FileToolConfigStore } from '../src/tools/FileToolConfigStore.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-team-personal-'));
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

describe('REQ-9: Team Owner & Personal Settings APIs', () => {
  it('enforces owner-only CRUD on team members, settings, and MCP tools while keeping personal tools strictly isolated', { timeout: 15000 }, async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'm'.repeat(32),
      ADMIN_EMAILS: 'admin@example.com',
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
    const workerPool = createMinimalWorkerPool();
    const roomRegistry = new RoomRegistry({ config, workerPool });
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

    // Provision Team A & Team B
    const teamA = await teamStore.createTeam({ name: 'Team Alpha', now: 100 });
    const teamB = await teamStore.createTeam({ name: 'Team Beta', now: 100 });

    const ownerALogin = await authService.signup({
      email: 'owner-a@example.com',
      password: 'test-password',
      displayName: 'Owner A',
    });
    await userStore.assignTeam(ownerALogin.user.userId, teamA.teamId);
    await userStore.updateGlobalRole(ownerALogin.user.userId, 'owner');
    await teamStore.updateTeam(teamA.teamId, { ownerUserId: ownerALogin.user.userId, now: 120 });

    const ownerBLogin = await authService.signup({
      email: 'owner-b@example.com',
      password: 'test-password',
      displayName: 'Owner B',
    });
    await userStore.assignTeam(ownerBLogin.user.userId, teamB.teamId);
    await userStore.updateGlobalRole(ownerBLogin.user.userId, 'owner');
    await teamStore.updateTeam(teamB.teamId, { ownerUserId: ownerBLogin.user.userId, now: 120 });

    const ownerACookie = `aether_sid=${encodeURIComponent(ownerALogin.rawToken)}`;
    const ownerBCookie = `aether_sid=${encodeURIComponent(ownerBLogin.rawToken)}`;

    // Owner A provisions a member on Team A -> member signs up & auto-links
    const createMemberRes = await fetch(`${url}/api/teams/${teamA.teamId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ownerACookie },
      body: JSON.stringify({
        name: 'Dev Member',
        number: '+1-555-0101',
        email: 'dev@alpha.com',
      }),
    });
    expect(createMemberRes.status).toBe(201);
    const createdMember = ((await createMemberRes.json()) as { member: { memberId: string; teamName: string } }).member;
    expect(createdMember.teamName).toBe('Team Alpha');

    const memberALogin = await authService.signup({
      email: 'dev@alpha.com',
      password: 'test-password',
      displayName: 'Dev Member',
    });
    const memberACookie = `aether_sid=${encodeURIComponent(memberALogin.rawToken)}`;

    // Team member CANNOT read/modify team tools, settings, or members
    expect(
      (await fetch(`${url}/api/teams/${teamA.teamId}/tools`, { headers: { cookie: memberACookie } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${url}/api/teams/${teamA.teamId}/settings`, { headers: { cookie: memberACookie } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${url}/api/teams/${teamA.teamId}/members`, { headers: { cookie: memberACookie } })).status,
    ).toBe(403);

    // Owner B CANNOT access Team A
    expect(
      (await fetch(`${url}/api/teams/${teamA.teamId}/tools`, { headers: { cookie: ownerBCookie } })).status,
    ).toBe(403);

    // Owner A configures Team A settings and adds a Team MCP server with secret header
    const patchTeamSettingsRes = await fetch(`${url}/api/teams/${teamA.teamId}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: ownerACookie },
      body: JSON.stringify({ aiBargeInEnabled: true, allowParticipantAiControl: false }),
    });
    expect(patchTeamSettingsRes.status).toBe(200);

    const addTeamToolRes = await fetch(`${url}/api/teams/${teamA.teamId}/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ownerACookie },
      body: JSON.stringify({
        name: 'Team Jira',
        url: 'https://mcp.example.com/team-jira',
        headers: { Authorization: 'Bearer team-secret-xyz' },
      }),
    });
    expect(addTeamToolRes.status).toBe(201);
    const addTeamToolJson = (await addTeamToolRes.json()) as {
      tool: { configId: string; hasHeaders: boolean };
    };
    expect(addTeamToolJson.tool.hasHeaders).toBe(true);
    expect(JSON.stringify(addTeamToolJson)).not.toContain('team-secret-xyz');

    // Member A configures Personal Settings and Personal MCP server
    const patchPersonalSettingsRes = await fetch(`${url}/api/me/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: memberACookie },
      body: JSON.stringify({ aiStandbyOnJoin: true }),
    });
    expect(patchPersonalSettingsRes.status).toBe(200);

    const addPersonalToolRes = await fetch(`${url}/api/me/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: memberACookie },
      body: JSON.stringify({
        name: 'Personal Notion',
        url: 'https://mcp.example.com/my-notion',
      }),
    });
    expect(addPersonalToolRes.status).toBe(201);

    // /api/me/tools returns ONLY Member A's personal tools, NEVER Team A tools
    const listPersonalRes = await fetch(`${url}/api/me/tools`, {
      headers: { cookie: memberACookie },
    });
    const listPersonalJson = (await listPersonalRes.json()) as {
      tools: Array<{ name: string; scope: string }>;
    };
    expect(listPersonalJson.tools).toHaveLength(1);
    expect(listPersonalJson.tools[0].name).toBe('Personal Notion');
    expect(listPersonalJson.tools[0].scope).toBe('personal');

    // Deleting team member clears linked user.teamId
    const delMemberRes = await fetch(
      `${url}/api/teams/${teamA.teamId}/members/${createdMember.memberId}`,
      { method: 'DELETE', headers: { cookie: ownerACookie } },
    );
    expect(delMemberRes.status).toBe(200);
    expect((await userStore.getById(memberALogin.user.userId))?.teamId).toBeNull();
  });
});
