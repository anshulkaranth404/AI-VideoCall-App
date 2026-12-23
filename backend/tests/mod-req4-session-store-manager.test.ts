import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileSessionStore, SessionStoreError } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import type { CallArtifact, CallSession } from '../src/sessions/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-sessions-'));
  tempDirs.push(dir);
  return dir;
}

describe('MOD REQ-4: Atomic FileSessionStore & SessionManager (Artifact-Only)', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-4: FileSessionStore persists sessions atomically, rejects path traversal IDs, lists newest first, and deletes cleanly', async () => {
    const dir = await makeTempDir();
    const store = new FileSessionStore(dir);

    const s1: CallSession = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      roomId: 'default',
      status: 'ended',
      startedAt: 1000,
      endedAt: 2000,
      participants: ['Alice'],
      artifacts: [],
      transcript: [],
    };
    const s2: CallSession = {
      sessionId: '22222222-2222-4222-8222-222222222222',
      roomId: 'default',
      status: 'ended',
      startedAt: 3000,
      endedAt: 4000,
      participants: ['Bob'],
      artifacts: [],
      transcript: [],
    };

    await store.save(s1);
    await store.save(s2);

    expect(await store.get(s1.sessionId)).toEqual(s1);
    const listed = await store.list();
    expect(listed.map((x) => x.sessionId)).toEqual([s2.sessionId, s1.sessionId]);
    expect(listed[1]).toMatchObject({
      sessionId: s1.sessionId,
      artifactCount: 0,
    });

    await expect(store.get('../evil')).rejects.toThrow(SessionStoreError);
    expect(await store.delete(s1.sessionId)).toBe(true);
    expect(await store.get(s1.sessionId)).toBeNull();
  });

  it('REQ-4: SessionManager tracks active session, adds/dismisses artifacts, finalizes cleanly, and refuses active delete', async () => {
    const dir = await makeTempDir();
    const store = new FileSessionStore(dir);
    const addedArtifacts: CallArtifact[] = [];
    const removedArtifacts: string[] = [];

    const manager = new SessionManager({
      store,
      callbacks: {
        onArtifactAdded: (a) => addedArtifacts.push(a),
        onArtifactRemoved: (id) => removedArtifacts.push(id),
      },
    });

    const session = await manager.ensureActiveSession('Alice');
    await manager.ensureActiveSession('Bob');
    expect(session.participants).toEqual(['Alice', 'Bob']);

    await expect(manager.deleteSession(session.sessionId)).rejects.toThrow(SessionStoreError);

    const artifact: CallArtifact = {
      id: 'art-1',
      kind: 'Note',
      title: 'Architecture Note',
      sourceTool: 'artifacts__display_card',
      createdAt: 1200,
    };
    await manager.addArtifact(artifact);
    expect(addedArtifacts).toHaveLength(1);
    expect(await manager.dismissArtifact('art-1')).toBe(true);
    expect(removedArtifacts).toEqual(['art-1']);

    const finalized = await manager.finalizeActiveSession();
    expect(finalized?.status).toBe('ended');
    expect(manager.getActiveSession()).toBeNull();
    expect(await manager.deleteSession(session.sessionId)).toBe(true);
  });
});
