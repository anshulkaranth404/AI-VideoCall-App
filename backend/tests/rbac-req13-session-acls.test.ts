import crypto from 'node:crypto';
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
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-sessacl-'));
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

describe('REQ-13: Database-Ready SessionStore ACLs', () => {
  it('supports store-level filtering (roomId, teamId, accessibleByUserId, pagination) and legacy JSON compatibility', async () => {
    const dir = await makeTempDir();
    const store = new FileSessionStore(dir);

    // Write a legacy JSON session missing meetingType & participantUserIds
    const legacyId = crypto.randomUUID();
    await fs.writeFile(
      path.join(dir, `${legacyId}.json`),
      JSON.stringify({
        sessionId: legacyId,
        roomId: 'legacy-room',
        status: 'ended',
        startedAt: 100,
        endedAt: 200,
        participants: ['Alice'],
        artifacts: [],
        transcript: [],
      }),
      'utf8',
    );

    const teamSessId = crypto.randomUUID();
    await store.save({
      sessionId: teamSessId,
      roomId: 'team-room',
      status: 'ended',
      startedAt: 300,
      endedAt: 400,
      participants: ['Owner', 'Bob'],
      meetingType: 'team',
      teamId: 'team-1',
      ownerUserId: 'u-owner',
      participantUserIds: ['u-owner', 'u-bob'],
      artifacts: [],
      transcript: [],
    });

    const personalSessId = crypto.randomUUID();
    await store.save({
      sessionId: personalSessId,
      roomId: 'personal-room',
      status: 'ended',
      startedAt: 500,
      endedAt: 600,
      participants: ['Bob'],
      meetingType: 'personal',
      ownerUserId: 'u-bob',
      participantUserIds: ['u-bob'],
      artifacts: [],
      transcript: [],
    });

    const legacyLoaded = await store.get(legacyId);
    expect(legacyLoaded?.sessionId).toBe(legacyId);
    const legacySummary = (await store.list({ roomId: 'legacy-room' }))[0];
    expect(legacySummary.meetingType).toBe('personal');
    expect(legacySummary.participantUserIds).toEqual([]);

    const bobList = await store.list({ accessibleByUserId: 'u-bob' });
    expect(bobList.map((s) => s.sessionId)).toEqual([personalSessId, teamSessId]);

    const teamFiltered = await store.list({ teamId: 'team-1' });
    expect(teamFiltered.map((s) => s.sessionId)).toEqual([teamSessId]);

    const paged = await store.list({ limit: 1, offset: 1 });
    expect(paged).toHaveLength(1);
    expect(paged[0].sessionId).toBe(teamSessId);
  });

  it('enforces admin, owner, member, and guest ACLs on /api/sessions endpoints', { timeout: 15000 }, async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'p'.repeat(32),
      ADMIN_EMAILS: 'admin@example.com',
    });
    const userStore = new FileUserStore(dir);
    const teamStore = new FileTeamStore(dir);
    const authSessionStore = new FileAuthSessionStore(dir);
    const authService = new AuthService({
      config,
      userStore,
      teamStore,
      authSessionStore,
    });
    const sessionStore = new FileSessionStore(dir);
    const sessionManager = new SessionManager({ store: sessionStore });
    const workerPool = createMinimalWorkerPool();
    const roomRegistry = new RoomRegistry({ config, workerPool, sessionManager });
    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      sessionManager,
      authService,
      userStore,
      teamStore,
      authSessionStore,
    });
    serversToClose.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    const team = await teamStore.createTeam({ name: 'Team 1', now: 100 });
    const adminLogin = await authService.signup({
      email: 'admin@example.com',
      password: 'test-password',
      displayName: 'Admin',
    });
    const ownerLogin = await authService.signup({
      email: 'owner@t1.com',
      password: 'test-password',
      displayName: 'Owner',
    });
    await userStore.assignTeam(ownerLogin.user.userId, team.teamId);
    await userStore.updateGlobalRole(ownerLogin.user.userId, 'owner');
    await teamStore.updateTeam(team.teamId, { ownerUserId: ownerLogin.user.userId, now: 110 });

    await teamStore.createMember({
      teamId: team.teamId,
      teamName: team.name,
      name: 'Member',
      number: '111',
      email: 'member@t1.com',
      now: 120,
    });
    const memberLogin = await authService.signup({
      email: 'member@t1.com',
      password: 'test-password',
      displayName: 'Member',
    });
    const outsiderLogin = await authService.signup({
      email: 'other@else.com',
      password: 'test-password',
      displayName: 'Outsider',
    });

    const teamSessId = crypto.randomUUID();
    await sessionStore.save({
      sessionId: teamSessId,
      roomId: 'r-team',
      status: 'ended',
      startedAt: 200,
      endedAt: 300,
      participants: ['Owner', 'Member'],
      meetingType: 'team',
      teamId: team.teamId,
      ownerUserId: ownerLogin.user.userId,
      participantUserIds: [ownerLogin.user.userId, memberLogin.user.userId],
      artifacts: [],
      transcript: [],
    });
    const otherPersonalSessId = crypto.randomUUID();
    await sessionStore.save({
      sessionId: otherPersonalSessId,
      roomId: 'r-other',
      status: 'ended',
      startedAt: 400,
      endedAt: 500,
      participants: ['Outsider'],
      meetingType: 'personal',
      ownerUserId: outsiderLogin.user.userId,
      participantUserIds: [outsiderLogin.user.userId],
      artifacts: [],
      transcript: [],
    });

    const adminCookie = `aether_sid=${encodeURIComponent(adminLogin.rawToken)}`;
    const ownerCookie = `aether_sid=${encodeURIComponent(ownerLogin.rawToken)}`;
    const memberCookie = `aether_sid=${encodeURIComponent(memberLogin.rawToken)}`;
    const outsiderCookie = `aether_sid=${encodeURIComponent(outsiderLogin.rawToken)}`;

    // Guest rejected
    expect((await fetch(`${url}/api/sessions`)).status).toBe(401);

    // Member sees teamSessId (participated), can GET it, cannot DELETE it, cannot GET otherPersonalSessId
    const memberList = (await (
      await fetch(`${url}/api/sessions`, { headers: { cookie: memberCookie } })
    ).json()) as { sessions: Array<{ sessionId: string }> };
    expect(memberList.sessions.map((s) => s.sessionId)).toEqual([teamSessId]);
    expect(
      (await fetch(`${url}/api/sessions/${teamSessId}`, { headers: { cookie: memberCookie } })).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${url}/api/sessions/${teamSessId}`, {
          method: 'DELETE',
          headers: { cookie: memberCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${url}/api/sessions/${otherPersonalSessId}`, {
          headers: { cookie: memberCookie },
        })
      ).status,
    ).toBe(403);

    // Owner sees teamSessId, cannot access outsider's personal session
    const ownerList = (await (
      await fetch(`${url}/api/sessions`, { headers: { cookie: ownerCookie } })
    ).json()) as { sessions: Array<{ sessionId: string }> };
    expect(ownerList.sessions.map((s) => s.sessionId)).toEqual([teamSessId]);

    // Outsider can delete their own personal session, cannot read teamSessId
    expect(
      (await fetch(`${url}/api/sessions/${teamSessId}`, { headers: { cookie: outsiderCookie } })).status,
    ).toBe(403);

    // Admin sees all and can delete any
    const adminList = (await (
      await fetch(`${url}/api/sessions`, { headers: { cookie: adminCookie } })
    ).json()) as { sessions: Array<{ sessionId: string }> };
    expect(adminList.sessions).toHaveLength(2);
    expect(
      (
        await fetch(`${url}/api/sessions/${otherPersonalSessId}`, {
          method: 'DELETE',
          headers: { cookie: adminCookie },
        })
      ).status,
    ).toBe(200);
  });
});
