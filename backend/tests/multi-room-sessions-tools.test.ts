import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import type { CallArtifact, TranscriptEntry } from '../src/sessions/types.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { CardGenerationModule } from '../src/tools/modules/CardGenerationModule.js';
import { TranscriptSummaryModule } from '../src/tools/modules/TranscriptSummaryModule.js';

describe('REQ-8: Multi-room SessionManager and room-scoped built-in tools', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-multiroom-session-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('REQ-8: maintains concurrent active sessions keyed by roomId with room-scoped callbacks', async () => {
    const store = new FileSessionStore(tempDir);
    const addedEvents: Array<{ roomId: string; id: string }> = [];
    const removedEvents: Array<{ roomId: string; id: string }> = [];
    const transcriptEvents: Array<{ roomId: string; id: string }> = [];

    const manager = new SessionManager({
      store,
      callbacks: {
        onArtifactAdded: (artifact, roomId) => addedEvents.push({ roomId, id: artifact.id }),
        onArtifactRemoved: (artifactId, roomId) => removedEvents.push({ roomId, id: artifactId }),
        onTranscriptEntry: (entry, roomId) => transcriptEvents.push({ roomId, id: entry.id }),
      },
    });

    const sessionA = await manager.ensureActiveSession('Alice', 'room-aaa');
    const sessionB = await manager.ensureActiveSession('Bob', 'room-bbb');

    expect(sessionA.sessionId).not.toBe(sessionB.sessionId);
    expect(sessionA.roomId).toBe('room-aaa');
    expect(sessionB.roomId).toBe('room-bbb');
    expect(manager.getActiveSession('room-aaa')?.sessionId).toBe(sessionA.sessionId);
    expect(manager.getActiveSession('room-bbb')?.sessionId).toBe(sessionB.sessionId);

    const artifactA: CallArtifact = {
      id: 'art-a',
      kind: 'card',
      title: 'Room A Card',
      sourceTool: 'generate_card',
      bodyMarkdown: 'Hello A',
      createdAt: 1000,
    };
    await manager.addArtifact(artifactA, 'room-aaa');
    expect(addedEvents).toEqual([{ roomId: 'room-aaa', id: 'art-a' }]);
    expect(manager.getActiveSession('room-aaa')?.artifacts).toHaveLength(1);
    expect(manager.getActiveSession('room-bbb')?.artifacts).toHaveLength(0);

    const entryB: TranscriptEntry = {
      id: 'tx-b',
      speaker: 'Bob',
      role: 'user',
      text: 'Hello room B',
      timestamp: 2000,
      final: true,
    };
    await manager.addTranscriptEntry(entryB, 'room-bbb');
    expect(transcriptEvents).toEqual([{ roomId: 'room-bbb', id: 'tx-b' }]);
    expect(manager.getActiveSession('room-aaa')?.transcript).toHaveLength(0);
    expect(manager.getActiveSession('room-bbb')?.transcript).toHaveLength(1);

    await manager.dismissArtifact('art-a', 'room-bbb');
    expect(removedEvents).toEqual([]);
    await manager.dismissArtifact('art-a', 'room-aaa');
    expect(removedEvents).toEqual([{ roomId: 'room-aaa', id: 'art-a' }]);

    await expect(manager.deleteSession(sessionA.sessionId)).rejects.toThrow(/active/i);

    await manager.finalizeActiveSession('room-aaa');
    expect(manager.getActiveSession('room-aaa')).toBeNull();
    expect(manager.getActiveSession('room-bbb')?.sessionId).toBe(sessionB.sessionId);

    const roomASessions = await manager.listSessions({ roomId: 'room-aaa' });
    const roomBSessions = await manager.listSessions({ roomId: 'room-bbb' });
    expect(roomASessions.map((s) => s.sessionId)).toEqual([sessionA.sessionId]);
    expect(roomBSessions.map((s) => s.sessionId)).toEqual([sessionB.sessionId]);

    await manager.finalizeAllActiveSessions();
    expect(manager.getActiveSession('room-bbb')).toBeNull();
  });

  it('REQ-8: ToolRegistry threads roomId to CardGenerationModule and TranscriptSummaryModule without cross-room leakage', async () => {
    const store = new FileSessionStore(tempDir);
    const manager = new SessionManager({ store });
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });

    await manager.ensureActiveSession('Alice', 'room-one');
    await manager.ensureActiveSession('Bob', 'room-two');

    await manager.addTranscriptEntry(
      {
        id: 't1',
        speaker: 'Alice',
        role: 'user',
        text: 'Room one discussed Kubernetes rollout.',
        timestamp: 1000,
        final: true,
      },
      'room-one',
    );
    await manager.addTranscriptEntry(
      {
        id: 't2',
        speaker: 'Bob',
        role: 'user',
        text: 'Room two discussed Postgres indexing.',
        timestamp: 2000,
        final: true,
      },
      'room-two',
    );

    const generateSummary = vi.fn(async ({ transcriptText }: { transcriptText: string }) => {
      return `Summary of: ${transcriptText}`;
    });

    const registry = new ToolRegistry();
    registry.registerModule(new CardGenerationModule(manager));
    registry.registerModule(
      new TranscriptSummaryModule({
        sessionManager: manager,
        config,
        summaryClient: { generateSummary },
      }),
    );

    const cardRes = await registry.executeTool(
      'generate_card',
      { title: 'Action Plan', content: '- Ship multi-room' },
      { roomId: 'room-two' },
    );
    expect(cardRes.ok).toBe(true);
    expect(manager.getActiveSession('room-one')?.artifacts).toHaveLength(0);
    expect(manager.getActiveSession('room-two')?.artifacts).toHaveLength(1);
    expect(manager.getActiveSession('room-two')?.artifacts[0]?.title).toBe('Action Plan');

    const sumRes = await registry.executeTool(
      'summarize_transcript',
      {},
      { roomId: 'room-one' },
    );
    expect(sumRes.ok).toBe(true);
    expect(generateSummary).toHaveBeenCalledTimes(1);
    const summaryData = sumRes.data as { summary: string; participants: string[] };
    expect(summaryData.summary).toContain('Kubernetes rollout');
    expect(summaryData.summary).not.toContain('Postgres indexing');
    expect(summaryData.participants).toEqual(['Alice']);
  });
});
