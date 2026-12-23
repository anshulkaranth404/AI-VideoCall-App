import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService, AuthServiceError } from '../src/auth/AuthService.js';
import { FileAuthSessionStore } from '../src/auth/FileAuthSessionStore.js';
import { FileUserStore } from '../src/auth/FileUserStore.js';
import { hashPassword } from '../src/auth/password.js';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';

const tempDirs: string[] = [];
const serversToClose: SignalingServer[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-localauth-'));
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

describe('REQ-4 / REQ-5: Local Email/Password Auth, Per-User JSON Files & Team Auto-Linking', () => {
  it('supports local signup without email validation, bootstraps admins, links pre-provisioned team members, and verifies passwords on login', async () => {
    const dir = await makeTempDir();
    const userDir = path.join(dir, 'users');
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'x'.repeat(32),
      ADMIN_EMAILS: 'boss@example.com,anshul.karanth@stl.tech',
    });
    const userStore = new FileUserStore(userDir);
    const teamStore = new FileTeamStore(dir);
    const authSessionStore = new FileAuthSessionStore(dir);
    const authService = new AuthService({
      config,
      userStore,
      teamStore,
      authSessionStore,
    });

    const team = await teamStore.createTeam({ name: 'Design', now: 100 });
    await teamStore.createMember({
      teamId: team.teamId,
      teamName: team.name,
      name: 'Maya',
      number: '555-1000',
      email: 'maya@design.io',
      now: 110,
    });

    // Non-email identifier works without email format validation
    const nonEmailSignup = await authService.signup({
      email: 'testuser1',
      password: 'pw1',
    });
    expect(nonEmailSignup.user.email).toBe('testuser1');
    expect(nonEmailSignup.user.displayName).toBe('testuser1');
    expect(nonEmailSignup.user.globalRole).toBe('member');
    expect('passwordHash' in nonEmailSignup.user).toBe(false);

    // ADMIN_EMAILS gets admin role on signup
    const adminRes = await authService.signup({
      email: 'boss@example.com',
      password: 'boss-password',
      displayName: 'Boss',
    });
    expect(adminRes.user.globalRole).toBe('admin');
    expect(adminRes.rawToken.length).toBeGreaterThan(20);

    // Pre-provisioned team member auto-links teamId & userId on signup
    const linkedRes = await authService.signup({
      email: 'maya@design.io',
      password: 'maya-password',
      displayName: 'Maya',
    });
    expect(linkedRes.user.globalRole).toBe('member');
    expect(linkedRes.user.teamId).toBe(team.teamId);
    const memberAfter = await teamStore.getMemberByEmail('maya@design.io');
    expect(memberAfter?.userId).toBe(linkedRes.user.userId);

    // Individual JSON file exists per created user
    const userFiles = await fs.readdir(userDir);
    expect(userFiles).toHaveLength(3);
    expect(userFiles).toContain(`${nonEmailSignup.user.userId}.json`);
    expect(userFiles).toContain(`${adminRes.user.userId}.json`);
    expect(userFiles).toContain(`${linkedRes.user.userId}.json`);

    // Duplicate signup fails with EMAIL_ALREADY_EXISTS
    await expect(
      authService.signup({ email: 'maya@design.io', password: 'another-password' }),
    ).rejects.toMatchObject({ code: 'EMAIL_ALREADY_EXISTS' });

    // Empty email or password fails with VALIDATION_ERROR
    await expect(authService.signup({ email: '  ', password: 'pw' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(authService.signup({ email: 'bob', password: '' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    // Claiming a passwordless bootstrap admin via signup sets password while keeping admin role
    const preAdmin = await userStore.ensureBootstrapAdmin('anshul.karanth@stl.tech', {
      passwordHash: null,
      now: 100,
    });
    const claimedAdmin = await authService.signup({
      email: 'anshul.karanth@stl.tech',
      password: 'my-admin-password',
      displayName: 'Anshul Karanth',
    });
    expect(claimedAdmin.user.userId).toBe(preAdmin.userId);
    expect(claimedAdmin.user.globalRole).toBe('admin');

    // Login succeeds with valid password and updates lastLoginAt
    const loggedIn = await authService.login(
      { email: 'anshul.karanth@stl.tech', password: 'my-admin-password' },
      { now: 999999 },
    );
    expect(loggedIn.user.userId).toBe(preAdmin.userId);
    expect(loggedIn.user.lastLoginAt).toBe(999999);

    // Invalid password or unknown user fails with INVALID_CREDENTIALS
    await expect(
      authService.login({ email: 'anshul.karanth@stl.tech', password: 'wrong' }),
    ).rejects.toThrow(AuthServiceError);
    await expect(
      authService.login({ email: 'unknown@stl.tech', password: 'wrong' }),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

    // Disabled user fails login with ACCOUNT_DISABLED
    await userStore.setActive(linkedRes.user.userId, false);
    await expect(
      authService.login({ email: 'maya@design.io', password: 'maya-password' }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });
  });

  it('serves /api/auth/config, /signup, /login, /me, and /logout over HTTP and removes legacy OAuth endpoints', { timeout: 15000 }, async () => {
    const dir = await makeTempDir();
    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'z'.repeat(32),
      APP_PUBLIC_URL: 'http://localhost:5173',
      ADMIN_EMAILS: 'anshul.karanth@stl.tech',
      ADMIN_DEFAULT_PASSWORD: 'admin123',
      USER_DATA_DIR: path.join(dir, 'users'),
      TEAM_DATA_DIR: path.join(dir, 'teams'),
      AUTH_SESSION_DATA_DIR: path.join(dir, 'sessions'),
    });

    const userStore = new FileUserStore(config.USER_DATA_DIR);
    await userStore.ensureBootstrapAdmin('anshul.karanth@stl.tech', {
      passwordHash: await hashPassword(config.ADMIN_DEFAULT_PASSWORD!),
    });
    const teamStore = new FileTeamStore(config.TEAM_DATA_DIR);
    const authSessionStore = new FileAuthSessionStore(config.AUTH_SESSION_DATA_DIR);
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

    // New config endpoint replaces /api/auth/providers
    const configRes = await fetch(`${url}/api/auth/config`);
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({
      authEnabled: true,
      allowGuestJoin: true,
      authMode: 'local',
    });

    // Legacy OAuth routes return 404
    expect((await fetch(`${url}/api/auth/providers`)).status).toBe(404);
    expect((await fetch(`${url}/api/auth/login/google`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${url}/api/auth/callback/google`)).status).toBe(404);

    // Sign up with arbitrary non-email identifier
    const signupRes = await fetch(`${url}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'carol_local',
        password: 'password123',
        displayName: 'Carol',
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupJson = (await signupRes.json()) as {
      user: { email: string; globalRole: string; passwordHash?: unknown };
      globalRole: string;
    };
    expect(signupJson.user.email).toBe('carol_local');
    expect(signupJson.user.globalRole).toBe('member');
    expect(signupJson.user.passwordHash).toBeUndefined();

    const sidCookie = signupRes.headers
      .getSetCookie()
      .find((c) => c.startsWith('aether_sid='))!
      .split(';')[0];

    const meRes = await fetch(`${url}/api/auth/me`, { headers: { cookie: sidCookie } });
    expect(meRes.status).toBe(200);
    expect((await meRes.json()) as { user: { email: string } }).toMatchObject({
      user: { email: 'carol_local' },
      globalRole: 'member',
    });

    // Duplicate signup returns 409
    const dupRes = await fetch(`${url}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'carol_local', password: 'password123' }),
    });
    expect(dupRes.status).toBe(409);

    // Logout revokes session
    const logoutRes = await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: sidCookie },
    });
    expect(logoutRes.status).toBe(200);
    const meAfterLogout = await fetch(`${url}/api/auth/me`, { headers: { cookie: sidCookie } });
    expect((await meAfterLogout.json()) as { user: unknown }).toMatchObject({
      user: null,
      globalRole: 'guest',
    });

    // Bad password returns 401
    const badLoginRes = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'anshul.karanth@stl.tech', password: 'wrong' }),
    });
    expect(badLoginRes.status).toBe(401);

    // Admin login succeeds with 200 and sets HttpOnly cookie
    const adminLoginRes = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'anshul.karanth@stl.tech', password: 'admin123' }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminJson = (await adminLoginRes.json()) as {
      user: { email: string; globalRole: string; passwordHash?: unknown };
      globalRole: string;
    };
    expect(adminJson.user.email).toBe('anshul.karanth@stl.tech');
    expect(adminJson.globalRole).toBe('admin');
    expect(adminJson.user.passwordHash).toBeUndefined();
  });
});
