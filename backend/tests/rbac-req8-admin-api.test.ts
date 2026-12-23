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

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-admin-'));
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

describe('REQ-8: Admin Users & Teams API', () => {
  it('enforces admin role, protects last active admin, assigns team owners, and revokes sessions on deactivation', { timeout: 15000 }, async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'k'.repeat(32),
      ADMIN_EMAILS: 'root@example.com',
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
    const workerPool = createMinimalWorkerPool();
    const roomRegistry = new RoomRegistry({ config, workerPool });
    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      authService,
      userStore,
      teamStore,
      authSessionStore,
    });
    serversToClose.push(server);
    const { url } = await server.listen(0, '127.0.0.1');

    const adminLogin = await authService.signup({
      email: 'root@example.com',
      password: 'test-password',
      displayName: 'Root Admin',
    });
    const memberLogin = await authService.signup({
      email: 'alex@example.com',
      password: 'test-password',
      displayName: 'Alex Member',
    });

    const adminCookie = `aether_sid=${encodeURIComponent(adminLogin.rawToken)}`;
    const memberCookie = `aether_sid=${encodeURIComponent(memberLogin.rawToken)}`;

    // Guest & Member rejected
    expect((await fetch(`${url}/api/admin/users`)).status).toBe(401);
    expect((await fetch(`${url}/api/admin/users`, { headers: { cookie: memberCookie } })).status).toBe(403);

    // Admin lists users
    const listRes = await fetch(`${url}/api/admin/users`, { headers: { cookie: adminCookie } });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { users: Array<{ userId: string }>; total: number };
    expect(listJson.total).toBe(2);

    // Last-admin protection on demotion and deactivation
    const demoteLastRes = await fetch(
      `${url}/api/admin/users/${adminLogin.user.userId}/role`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ globalRole: 'member' }),
      },
    );
    expect(demoteLastRes.status).toBe(409);
    expect((await demoteLastRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'LAST_ADMIN_PROTECTED' },
    });

    const disableLastRes = await fetch(
      `${url}/api/admin/users/${adminLogin.user.userId}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ isActive: false }),
      },
    );
    expect(disableLastRes.status).toBe(409);

    // Admin creates team and assigns Alex as owner -> Alex becomes globalRole 'owner' with teamId
    const createTeamRes = await fetch(`${url}/api/admin/teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        name: 'Sales Ops',
        ownerUserId: memberLogin.user.userId,
      }),
    });
    expect(createTeamRes.status).toBe(201);
    const createdTeam = ((await createTeamRes.json()) as { team: { teamId: string; ownerUserId: string } }).team;
    expect(createdTeam.ownerUserId).toBe(memberLogin.user.userId);

    const alexUpdated = await userStore.getById(memberLogin.user.userId);
    expect(alexUpdated?.globalRole).toBe('owner');
    expect(alexUpdated?.teamId).toBe(createdTeam.teamId);

    // Deactivating Alex immediately revokes Alex's session
    const disableAlexRes = await fetch(
      `${url}/api/admin/users/${memberLogin.user.userId}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ isActive: false }),
      },
    );
    expect(disableAlexRes.status).toBe(200);

    const alexMeAfter = await fetch(`${url}/api/auth/me`, { headers: { cookie: memberCookie } });
    expect((await alexMeAfter.json()) as { user: unknown }).toMatchObject({
      user: null,
      globalRole: 'guest',
    });

    // Delete team
    const delTeamRes = await fetch(`${url}/api/admin/teams/${createdTeam.teamId}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    expect(delTeamRes.status).toBe(200);
  });
});
