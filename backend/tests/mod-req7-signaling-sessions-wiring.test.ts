import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { io as ioc } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import type { CallArtifact } from '../src/sessions/types.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { CardGenerationModule } from '../src/tools/modules/CardGenerationModule.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';

const tempDirs: string[] = [];

describe('MOD REQ-7: SignalingServer & SessionManager artifact wiring', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-7: syncs session artifacts on room:join, broadcasts artifact add/remove, and exposes /api/sessions', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-wiring-'));
    tempDirs.push(dir);

    const config = loadConfig({});
    const workerPool = new WorkerPool(config);
    await workerPool.init();

    const serverRef: { current?: SignalingServer } = {};
    const sessionManager = new SessionManager({
      store: new FileSessionStore(dir),
      callbacks: {
        onArtifactAdded: (a, roomId) => serverRef.current?.broadcastArtifact(roomId, a),
        onArtifactRemoved: (id, roomId) => serverRef.current?.broadcastArtifactRemoved(roomId, id),
      },
    });

    const roomRegistry = new RoomRegistry({ config, workerPool, sessionManager });
    const toolRegistry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    toolRegistry.registerModule(new CardGenerationModule(sessionManager));

    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      sessionManager,
      toolRegistry,
    });
    serverRef.current = server;

    const { url } = await server.listen(0, '127.0.0.1');
    const socket = ioc(url, { transports: ['websocket'] });

    try {
      await new Promise<void>((resolve) => socket.on('connect', () => resolve()));

      const joined = await new Promise<{
        ok: boolean;
        data?: { sessionId?: string; artifacts?: CallArtifact[] };
      }>((resolve) => {
        socket.emit('room:join', { roomId: 'test-room', displayName: 'Alice' }, resolve);
      });
      expect(joined.ok).toBe(true);
      expect(joined.data?.sessionId).toBeTruthy();
      expect(joined.data?.artifacts).toEqual([]);

      const artifactPromise = new Promise<{ artifact: CallArtifact }>((resolve) => {
        socket.once('session:artifact', resolve);
      });
      await sessionManager.addArtifact(
        {
          id: 'art-1',
          kind: 'Incident',
          title: 'INC-101',
          sourceTool: 'it_incidents__get_incident',
          createdAt: Date.now(),
        },
        'test-room',
      );
      const received = await artifactPromise;
      expect(received.artifact.id).toBe('art-1');

      const res = await fetch(`${url}/api/sessions`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { sessions: Array<{ sessionId: string; artifactCount: number }> };
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0].artifactCount).toBe(1);
    } finally {
      socket.disconnect();
      await roomRegistry.closeAll();
      await server.close();
      await workerPool.close();
    }
  });
});
