import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashSessionToken } from '../src/auth/AuthSessionStore.js';
import { FileAuthSessionStore } from '../src/auth/FileAuthSessionStore.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-authsess-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('REQ-6: Database-Ready AuthSessionStore & FileAuthSessionStore', () => {
  it('stores SHA-256 token hashes and supports lookup, touch, single revoke, user revoke, and pruneExpired', async () => {
    const dir = await makeTempDir();
    const store = new FileAuthSessionStore(dir);

    const rawToken1 = 'raw-secret-token-1';
    const rawToken2 = 'raw-secret-token-2';
    const hash1 = hashSessionToken(rawToken1);
    const hash2 = hashSessionToken(rawToken2);

    await store.create({
      sessionId: 'sess-1',
      tokenHash: hash1,
      userId: 'user-1',
      createdAt: 1000,
      expiresAt: 10000,
      lastSeenAt: 1000,
      revokedAt: null,
    });
    await store.create({
      sessionId: 'sess-2',
      tokenHash: hash2,
      userId: 'user-1',
      createdAt: 1000,
      expiresAt: 5000,
      lastSeenAt: 1000,
      revokedAt: null,
    });

    const persistedRaw = await fs.readFile(path.join(dir, 'auth-sessions.json'), 'utf8');
    expect(persistedRaw).not.toContain(rawToken1);
    expect(persistedRaw).not.toContain(rawToken2);

    const found = await store.getByTokenHash(hash1);
    expect(found?.sessionId).toBe('sess-1');

    await store.touch('sess-1', 2500);
    expect((await store.getByTokenHash(hash1))?.lastSeenAt).toBe(2500);

    expect(await store.revokeById('sess-2', 3000)).toBe(true);
    expect((await store.getByTokenHash(hash2))?.revokedAt).toBe(3000);

    const revokedCount = await store.revokeAllForUser('user-1', 4000);
    expect(revokedCount).toBe(1); // sess-1 revoked; sess-2 already revoked
    expect((await store.getByTokenHash(hash1))?.revokedAt).toBe(4000);

    const pruned = await store.pruneExpired(6000);
    expect(pruned).toBe(1); // sess-2 expired at 5000
    expect(await store.getByTokenHash(hash2)).toBeNull();
    expect(await store.getByTokenHash(hash1)).not.toBeNull();
  });
});
