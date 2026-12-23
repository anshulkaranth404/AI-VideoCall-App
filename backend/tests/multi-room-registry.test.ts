import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentManager } from '../src/ai/AiAgentManager.js';
import { loadConfig } from '../src/config/env.js';
import { RoomError } from '../src/mediasoup/RoomManager.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import type { AiAgentState } from '../src/mediasoup/RoomStore.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';

function createMockWorker(pid: number) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid,
    closed: false,
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
    createRouter: vi.fn(async () => {
      const aloEmitter = new EventEmitter();
      const audioLevelObserver = Object.assign(aloEmitter, {
        id: `alo-${pid}`,
        closed: false,
        addProducer: vi.fn(async () => undefined),
        removeProducer: vi.fn(async () => undefined),
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
      });
      return {
        id: `router-${pid}-${Math.random().toString(36).slice(2, 6)}`,
        rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
        closed: false,
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
        canConsume: vi.fn(() => true),
        createAudioLevelObserver: vi.fn(async () => audioLevelObserver),
      };
    }),
  });
}

function createFakeAiManager(overrides?: {
  onInvite?: () => Promise<AiAgentState>;
  onRemove?: () => Promise<AiAgentState>;
}) {
  let state: AiAgentState = 'absent';
  let bargeIn = false;
  const fake = {
    invite: vi.fn(async () => {
      if (overrides?.onInvite) {
        state = await overrides.onInvite();
        return state;
      }
      state = 'listening';
      return state;
    }),
    remove: vi.fn(async () => {
      if (overrides?.onRemove) {
        state = await overrides.onRemove();
        return state;
      }
      state = 'absent';
      return state;
    }),
    handleRoomEmpty: vi.fn(async () => {
      await fake.remove();
    }),
    setStandby: vi.fn(async (standby: boolean) => {
      if (state === 'absent') return 'absent';
      state = standby ? 'standby' : 'listening';
      return state;
    }),
    setBargeInEnabled: vi.fn(async (enabled: boolean) => {
      bargeIn = enabled;
      return bargeIn;
    }),
    isActiveOrConnecting: vi.fn(() => state !== 'absent' && state !== 'error'),
    handleVideoFrame: vi.fn(),
    handleHumanAudioProducer: vi.fn(),
    handleProducerPaused: vi.fn(),
    handleProducerResumed: vi.fn(),
    handleProducerClosed: vi.fn(),
    handlePeerLeft: vi.fn(),
  };
  return fake as unknown as AiAgentManager & typeof fake;
}

describe('REQ-3,4,7,9: RoomRegistry multi-room lifecycle and AI concurrency', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-registry-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('REQ-3: lazily creates RoomInstances round-robin across workers, deduplicates concurrent creates, and enforces MAX_ROOMS', async () => {
    const config = loadConfig({ MEDIASOUP_WORKERS: '2', MAX_ROOMS: '2' });
    const workers = [createMockWorker(101), createMockWorker(102)];
    let idx = 0;
    const workerPool = new WorkerPool(config, async () => workers[idx++] as never);
    await workerPool.init();

    const registry = new RoomRegistry({
      config,
      workerPool,
      aiAgentManagerFactory: () => createFakeAiManager(),
    });

    const [a1, a2] = await Promise.all([
      registry.getOrCreateRoom('room-aaa'),
      registry.getOrCreateRoom('room-aaa'),
    ]);
    expect(a1).toBe(a2);
    expect(workers[0].createRouter).toHaveBeenCalledTimes(1);

    const b = await registry.getOrCreateRoom('room-bbb');
    expect(b.roomId).toBe('room-bbb');
    expect(workers[1].createRouter).toHaveBeenCalledTimes(1);

    await expect(registry.getOrCreateRoom('room-ccc')).rejects.toMatchObject({
      code: 'ROOM_LIMIT_REACHED',
    });

    await registry.closeAll();
    await workerPool.close();
  });

  it('REQ-4: destroyRoom tears down AI, finalizes room session, closes Router, and awaits teardown on re-create without affecting other rooms', async () => {
    const config = loadConfig({ MEDIASOUP_WORKERS: '2', MAX_ROOMS: '10' });
    const workers = [createMockWorker(201), createMockWorker(202)];
    let idx = 0;
    const workerPool = new WorkerPool(config, async () => workers[idx++] as never);
    await workerPool.init();

    const sessionManager = new SessionManager({ store: new FileSessionStore(tempDir) });
    let resolveDelayedRemove: (() => void) | undefined;
    let delayOnce = true;
    const aiManagers = new Map<string, ReturnType<typeof createFakeAiManager>>();

    const registry = new RoomRegistry({
      config,
      workerPool,
      sessionManager,
      aiAgentManagerFactory: ({ roomId }) => {
        const fake = createFakeAiManager(
          roomId === 'room-aaa'
            ? {
                onRemove: () => {
                  if (!delayOnce) return Promise.resolve('absent');
                  delayOnce = false;
                  return new Promise<AiAgentState>((res) => {
                    resolveDelayedRemove = () => res('absent');
                  });
                },
              }
            : undefined,
        );
        aiManagers.set(roomId, fake);
        return fake;
      },
    });

    const roomA = await registry.getOrCreateRoom('room-aaa');
    const roomB = await registry.getOrCreateRoom('room-bbb');
    await roomA.roomManager.joinPeer('p1', 'Alice');
    await roomB.roomManager.joinPeer('p2', 'Bob');
    await sessionManager.ensureActiveSession('Alice', 'room-aaa');
    await sessionManager.ensureActiveSession('Bob', 'room-bbb');
    await registry.inviteAi('room-aaa');
    await registry.inviteAi('room-bbb');

    const closeSpyA = vi.spyOn(roomA.roomManager, 'close');
    const closeSpyB = vi.spyOn(roomB.roomManager, 'close');

    // Start destroying room-aaa and concurrently attempt to recreate it
    const destroyPromise = registry.destroyRoom('room-aaa');
    let recreatedResolved = false;
    const recreatePromise = registry.getOrCreateRoom('room-aaa').then((r) => {
      recreatedResolved = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(recreatedResolved).toBe(false);

    resolveDelayedRemove?.();
    await destroyPromise;
    const freshRoomA = await recreatePromise;

    expect(closeSpyA).toHaveBeenCalledTimes(1);
    expect(closeSpyB).not.toHaveBeenCalled();
    expect(freshRoomA).not.toBe(roomA);
    expect(sessionManager.getActiveSession('room-aaa')).toBeNull();
    expect(sessionManager.getActiveSession('room-bbb')).not.toBeNull();
    expect(registry.getRoom('room-bbb')).toBe(roomB);

    await registry.closeAll();
    await workerPool.close();
  });

  it('REQ-7 & REQ-9: enforces MAX_CONCURRENT_AI_AGENTS across rooms, releases slots on removal/failure, and closes all on closeAll', async () => {
    const config = loadConfig({
      MEDIASOUP_WORKERS: '1',
      MAX_ROOMS: '10',
      MAX_CONCURRENT_AI_AGENTS: '1',
    });
    const worker = createMockWorker(301);
    const workerPool = new WorkerPool(config, async () => worker as never);
    await workerPool.init();

    const sessionManager = new SessionManager({ store: new FileSessionStore(tempDir) });
    let failNextInvite = false;

    const registry = new RoomRegistry({
      config,
      workerPool,
      sessionManager,
      aiAgentManagerFactory: () =>
        createFakeAiManager({
          onInvite: async () => {
            if (failNextInvite) {
              throw new RoomError('AI_SPAWN_FAILED', 'Boom');
            }
            return 'listening';
          },
        }),
    });

    await registry.getOrCreateRoom('room-111');
    await registry.getOrCreateRoom('room-222');
    await sessionManager.ensureActiveSession('Alice', 'room-111');
    await sessionManager.ensureActiveSession('Bob', 'room-222');

    // Failure releases AI concurrency slot
    failNextInvite = true;
    await expect(registry.inviteAi('room-111')).rejects.toThrow('Boom');
    expect(registry.getMetrics().activeAiAgents).toBe(0);

    // Succeed in room-111 -> fills cap of 1
    failNextInvite = false;
    expect(await registry.inviteAi('room-111')).toBe('listening');
    expect(registry.getMetrics().activeAiAgents).toBe(1);

    // Second room hits AI_LIMIT_REACHED
    await expect(registry.inviteAi('room-222')).rejects.toMatchObject({
      code: 'AI_LIMIT_REACHED',
    });

    // Removing from room-111 frees slot for room-222
    await registry.removeAi('room-111');
    expect(registry.getMetrics().activeAiAgents).toBe(0);
    expect(await registry.inviteAi('room-222')).toBe('listening');
    expect(registry.getMetrics().activeAiAgents).toBe(1);

    // closeAll tears down everything
    await registry.closeAll();
    expect(registry.getMetrics().activeRooms).toBe(0);
    expect(registry.getMetrics().activeAiAgents).toBe(0);
    expect(sessionManager.getActiveSession('room-111')).toBeNull();
    expect(sessionManager.getActiveSession('room-222')).toBeNull();

    await workerPool.close();
  });
});
