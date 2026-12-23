import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileUserStore } from '../src/auth/FileUserStore.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { UserStoreError } from '../src/auth/UserStore.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-userstore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('REQ-3: Scrypt Password Hashing & Per-User JSON FileUserStore', () => {
  it('hashes and verifies passwords with per-user random salt via scrypt', async () => {
    const h1 = await hashPassword('hunter2');
    const h2 = await hashPassword('hunter2');

    expect(h1).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(h2).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(h1).not.toBe(h2);

    expect(await verifyPassword('hunter2', h1)).toBe(true);
    expect(await verifyPassword('hunter2', h2)).toBe(true);
    expect(await verifyPassword('wrong-pass', h1)).toBe(false);
    expect(await verifyPassword('hunter2', null)).toBe(false);
    expect(await verifyPassword('hunter2', 'malformed-hash')).toBe(false);
  });

  it('stores one JSON file per user (<userId>.json), accepts non-validated test identifiers, and strips passwordHash from public reads', async () => {
    const dir = await makeTempDir();
    const store = new FileUserStore(dir);

    const hash1 = await hashPassword('pass-1');
    const hash2 = await hashPassword('pass-2');

    const u1 = await store.createLocalUser({
      email: ' Alice@Example.com ',
      passwordHash: hash1,
      displayName: 'Alice',
      defaultRole: 'member',
      now: 1000,
    });
    const u2 = await store.createLocalUser({
      email: 'test/user:1',
      passwordHash: hash2,
      defaultRole: 'member',
      now: 2000,
    });

    expect(u1.email).toBe('alice@example.com');
    expect(u2.email).toBe('test/user:1');
    expect(u2.displayName).toBe('test/user:1');
    expect('passwordHash' in u1).toBe(false);

    const files = (await fs.readdir(dir)).sort();
    expect(files).toEqual([`${u1.userId}.json`, `${u2.userId}.json`].sort());
    expect(files).not.toContain('users.json');

    const rawFile = JSON.parse(await fs.readFile(path.join(dir, `${u1.userId}.json`), 'utf8')) as {
      userId: string;
      email: string;
      passwordHash: string;
    };
    expect(rawFile.userId).toBe(u1.userId);
    expect(rawFile.email).toBe('alice@example.com');
    expect(rawFile.passwordHash).toBe(hash1);

    const pubById = await store.getById(u1.userId);
    expect(pubById?.email).toBe('alice@example.com');
    expect(pubById && 'passwordHash' in pubById).toBe(false);

    const pubByEmail = await store.getByEmail('ALICE@example.com');
    expect(pubByEmail?.userId).toBe(u1.userId);
    expect(pubByEmail && 'passwordHash' in pubByEmail).toBe(false);

    const stored = await store.getStoredByEmail('ALICE@example.com');
    expect(stored?.passwordHash).toBe(hash1);

    // Duplicate email (case-insensitive) fails with EMAIL_ALREADY_EXISTS
    await expect(
      store.createLocalUser({
        email: 'alice@example.com',
        passwordHash: hash1,
        defaultRole: 'member',
        now: 2500,
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_ALREADY_EXISTS' });

    // setPasswordHash and recordLogin update persisted file
    const newHash = await hashPassword('new-pass');
    await store.setPasswordHash(u1.userId, newHash, 3000);
    const updatedLogin = await store.recordLogin(u1.userId, 4000);
    expect(updatedLogin.lastLoginAt).toBe(4000);

    const reloaded = new FileUserStore(dir);
    const reloadedStored = await reloaded.getStoredByEmail('alice@example.com');
    expect(reloadedStored?.passwordHash).toBe(newHash);
    expect(reloadedStored?.lastLoginAt).toBe(4000);
  });

  it('safely ignores .tmp files and legacy users.json when scanning USER_DATA_DIR', async () => {
    const dir = await makeTempDir();
    await fs.writeFile(
      path.join(dir, 'users.json'),
      JSON.stringify({ users: [{ userId: 'legacy' }], oauthAccounts: [] }),
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'partial.json.tmp'), '{broken-json', 'utf8');

    const store = new FileUserStore(dir);
    const created = await store.createLocalUser({
      email: 'testuser1',
      passwordHash: await hashPassword('pw'),
      defaultRole: 'member',
      now: 100,
    });

    const listed = await store.list();
    expect(listed.total).toBe(1);
    expect(listed.users[0].userId).toBe(created.userId);
    expect('passwordHash' in listed.users[0]).toBe(false);
  });

  it('supports filtered & paginated list(), countActiveAdmins(), updateGlobalRole(), assignTeam(), and setActive()', async () => {
    const dir = await makeTempDir();
    const store = new FileUserStore(dir);

    const a1 = await store.createLocalUser({
      email: 'admin1@example.com',
      passwordHash: await hashPassword('pw'),
      displayName: 'Admin One',
      defaultRole: 'admin',
      now: 100,
    });
    const o1 = await store.createLocalUser({
      email: 'owner@example.com',
      passwordHash: await hashPassword('pw'),
      displayName: 'Team Owner',
      defaultRole: 'owner',
      defaultTeamId: 'team-alpha',
      now: 200,
    });
    await store.createLocalUser({
      email: 'bob@example.com',
      passwordHash: await hashPassword('pw'),
      displayName: 'Bob Member',
      defaultRole: 'member',
      now: 300,
    });

    expect(await store.countActiveAdmins()).toBe(1);

    const roleFiltered = await store.list({ role: 'owner' });
    expect(roleFiltered.total).toBe(1);
    expect(roleFiltered.users[0].userId).toBe(o1.userId);

    const queryPaged = await store.list({ query: 'example.com', limit: 2, offset: 1 });
    expect(queryPaged.total).toBe(3);
    expect(queryPaged.users).toHaveLength(2);

    const promoted = await store.updateGlobalRole(o1.userId, 'admin', 400);
    expect(promoted.globalRole).toBe('admin');
    expect(await store.countActiveAdmins()).toBe(2);

    const teamed = await store.assignTeam(a1.userId, 'team-alpha', 500);
    expect(teamed.teamId).toBe('team-alpha');

    const deactivated = await store.setActive(o1.userId, false, 600);
    expect(deactivated.isActive).toBe(false);
    expect(await store.countActiveAdmins()).toBe(1);

    await expect(store.updateGlobalRole('missing-id', 'member')).rejects.toThrow(UserStoreError);
  });

  it('pre-registers and upgrades bootstrap admin idempotently without overwriting an existing passwordHash', async () => {
    const dir = await makeTempDir();
    const store = new FileUserStore(dir);
    const adminHash = await hashPassword('admin123');

    const created = await store.ensureBootstrapAdmin(' Anshul.Karanth@STL.Tech ', {
      passwordHash: adminHash,
      now: 1000,
    });
    expect(created.email).toBe('anshul.karanth@stl.tech');
    expect(created.globalRole).toBe('admin');
    expect(created.isActive).toBe(true);
    expect((await store.getStoredByEmail('anshul.karanth@stl.tech'))?.passwordHash).toBe(adminHash);

    const otherHash = await hashPassword('should-not-overwrite');
    const repeated = await store.ensureBootstrapAdmin('anshul.karanth@stl.tech', {
      passwordHash: otherHash,
      now: 2000,
    });
    expect(repeated.userId).toBe(created.userId);
    expect((await store.getStoredByEmail('anshul.karanth@stl.tech'))?.passwordHash).toBe(adminHash);

    // Existing passwordless user upgraded to admin sets initial bootstrap password if currently null
    const passwordlessAdmin = await store.ensureBootstrapAdmin('bootstrap2@stl.tech', {
      passwordHash: null,
      now: 2500,
    });
    expect((await store.getStoredByEmail(passwordlessAdmin.email))?.passwordHash).toBeNull();
    const withPass = await store.ensureBootstrapAdmin('bootstrap2@stl.tech', {
      passwordHash: adminHash,
      now: 2600,
    });
    expect(withPass.userId).toBe(passwordlessAdmin.userId);
    expect((await store.getStoredByEmail('bootstrap2@stl.tech'))?.passwordHash).toBe(adminHash);

    const member = await store.createLocalUser({
      email: 'regular@stl.tech',
      passwordHash: await hashPassword('mem-pass'),
      displayName: 'Regular',
      defaultRole: 'member',
      now: 3000,
    });
    const upgraded = await store.ensureBootstrapAdmin('regular@stl.tech', {
      passwordHash: adminHash,
      now: 4000,
    });
    expect(upgraded.userId).toBe(member.userId);
    expect(upgraded.globalRole).toBe('admin');
    // Must keep regular member's own passwordHash instead of overwriting
    expect(
      await verifyPassword('mem-pass', (await store.getStoredByEmail('regular@stl.tech'))?.passwordHash),
    ).toBe(true);
  });
});
