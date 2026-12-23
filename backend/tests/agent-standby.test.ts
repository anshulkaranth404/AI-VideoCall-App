import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveServerMessage } from '@google/genai';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { loadConfig } from '../src/config/env.js';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { AiAgentManager } from '../src/ai/AiAgentManager.js';
import { InMemoryRoomStore, type AiAgentState } from '../src/mediasoup/RoomStore.js';
import { RoomManager } from '../src/mediasoup/RoomManager.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer, type AckResult } from '../src/signaling/SignalingServer.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';

function createMockSessionFactory() {
  const sentInputs: unknown[] = [];
  const sentClientContents: unknown[] = [];
  let capturedCallbacks: GeminiLiveConnectParams['callbacks'] | undefined;

  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn((params) => {
      sentInputs.push(params);
    }),
    sendClientContent: vi.fn((params) => {
      sentClientContents.push(params);
    }),
    close: vi.fn(),
  };

  const factory: IGeminiSessionFactory = {
    connect: vi.fn(async (params: GeminiLiveConnectParams) => {
      capturedCallbacks = params.callbacks;
      params.callbacks.onopen();
      queueMicrotask(() => {
        capturedCallbacks?.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return session;
    }),
  };

  return {
    factory,
    session,
    sentInputs,
    sentClientContents,
    emitServerMessage: (msg: LiveServerMessage) => capturedCallbacks?.onmessage(msg),
  };
}

function createMockCodec(): IOpusCodec {
  return {
    decodeOpusTo16k: vi.fn(() => new Int16Array(512).fill(50)),
    encode48kFrame: vi.fn(() => Buffer.from([0x01, 0x02, 0x03])),
    dispose: vi.fn(),
  };
}

function createRoomWithMockWorker() {
  const alo = Object.assign(new EventEmitter(), {
    id: 'alo-1',
    closed: false,
    addProducer: vi.fn(async () => undefined),
    close: vi.fn(),
  });

  let ptSeq = 0;
  let consSeq = 0;

  const router = {
    id: 'router-1',
    rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
    closed: false,
    close: vi.fn(),
    canConsume: vi.fn(() => true),
    createAudioLevelObserver: vi.fn(async () => alo),
    createWebRtcTransport: vi.fn(),
    createPlainTransport: vi.fn(async () => {
      const id = `plain-${++ptSeq}`;
      return {
        id,
        closed: false,
        tuple: { localIp: '127.0.0.1', localPort: 45000 + ptSeq, protocol: 'udp' as const },
        connect: vi.fn(async () => undefined),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => ({
          id: `plain-cons-${++consSeq}`,
          producerId,
          closed: false,
          close: vi.fn(function (this: { closed: boolean }) {
            this.closed = true;
          }),
        })),
        produce: vi.fn(async () => ({
          id: 'ai-prod-1',
          kind: 'audio' as const,
          closed: false,
          close: vi.fn(function (this: { closed: boolean }) {
            this.closed = true;
          }),
        })),
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
      };
    }),
  };

  const worker = Object.assign(new EventEmitter(), {
    pid: 123,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => router),
  });

  const pool = {
    init: vi.fn(async () => undefined),
    getNextWorker: vi.fn(() => worker),
    size: 1,
    closeAll: vi.fn(async () => undefined),
  } as unknown as WorkerPool;

  const store = new InMemoryRoomStore();
  const roomManager = new RoomManager(loadConfig(), pool, store);
  return { roomManager, store };
}

describe('REQ-4: AI Agent Standby Deactivation & Context Preservation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-4: GeminiLiveAgent.setStandby(true) blocks all input and output while keeping session open, and setStandby(false) resumes listening', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();
    const states: AiAgentState[] = [];
    const onModelAudio24k = vi.fn();
    const onModelTurnComplete = vi.fn();

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: (s) => states.push(s),
      onModelAudio24k,
      onModelTurnComplete,
    });

    await agent.connect();
    expect(agent.getState()).toBe('listening');

    const standbyState = agent.setStandby(true);
    expect(standbyState).toBe('standby');
    expect(agent.getState()).toBe('standby');
    expect(mock.session.close).not.toHaveBeenCalled();

    // Audio & video inputs are dropped in standby
    agent.sendAudio16k(new Int16Array(512).fill(100));
    agent.sendContextUpdate('[Meeting context] Speaker: Alice');
    agent.handleVideoFrame('dGVzdA==');
    agent.sendGreeting('context');
    expect(mock.sentInputs).toHaveLength(0);
    expect(mock.sentClientContents).toHaveLength(0);

    // Server audio / turnComplete outputs are ignored in standby
    mock.emitServerMessage({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                data: Buffer.from(new Int16Array([100, 200]).buffer).toString('base64'),
                mimeType: 'audio/pcm;rate=24000',
              },
            },
          ],
        },
        turnComplete: true,
      },
    } as LiveServerMessage);
    expect(onModelAudio24k).not.toHaveBeenCalled();
    expect(onModelTurnComplete).not.toHaveBeenCalled();
    expect(agent.getState()).toBe('standby');

    // Resume from standby without reconnecting
    const resumedState = agent.setStandby(false);
    expect(resumedState).toBe('listening');
    expect(agent.getState()).toBe('listening');
    expect(mock.factory.connect).toHaveBeenCalledTimes(1);

    // Inputs work again after resuming
    agent.sendAudio16k(new Int16Array(512).fill(100));
    expect(mock.sentInputs).toHaveLength(1);
  });

  it('REQ-4: AiAgentManager.setStandby(true) preserves active session, drops video frames, and resumes without re-greeting', async () => {
    const { roomManager, store } = createRoomWithMockWorker();
    await roomManager.init();
    await roomManager.joinPeer('p1', 'Alice');

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();

    const stateChanges: AiAgentState[] = [];
    const manager = new AiAgentManager({
      config,
      roomManager,
      geminiSessionFactoryFactory: () => mock.factory,
      codecFactory: createMockCodec,
      greetingDelayMs: 0,
      compositeIntervalMs: 60_000,
      callbacks: {
        onStateChange: (state) => stateChanges.push(state),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
    });

    // Absent -> setStandby returns absent safely
    expect(await manager.setStandby(true)).toBe('absent');

    await manager.invite();
    expect(mock.sentClientContents).toHaveLength(1); // initial greeting sent

    const standbyState = await manager.setStandby(true);
    expect(standbyState).toBe('standby');
    expect(await store.getAiState()).toBe('standby');
    expect(mock.session.close).not.toHaveBeenCalled();

    // Video frames during standby are not forwarded
    manager.handleVideoFrame({
      peerId: 'p1',
      source: 'webcam',
      jpegBase64: 'dGVzdA==',
      width: 320,
      height: 180,
      ts: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(mock.sentInputs).toHaveLength(0);

    // Resume -> listening without reconnecting or sending another greeting
    const resumedState = await manager.setStandby(false);
    expect(resumedState).toBe('listening');
    expect(await store.getAiState()).toBe('listening');
    expect(mock.factory.connect).toHaveBeenCalledTimes(1);
    expect(mock.sentClientContents).toHaveLength(1);
    expect(stateChanges).toContain('standby');

    await manager.remove();
  });

  it('REQ-5: SignalingServer handles ai:set-standby for joined peers and rejects unjoined sockets', async () => {
    const { roomManager } = createRoomWithMockWorker();
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const onAiStandby = vi.fn(async (standby: boolean): Promise<AiAgentState> =>
      standby ? 'standby' : 'listening',
    );
    const workerPool = {
      size: 1,
    } as unknown as WorkerPool;
    const { RoomRegistry } = await import('../src/mediasoup/RoomRegistry.js');
    const roomRegistry = new RoomRegistry({
      config,
      workerPool,
      roomManagerFactory: () => roomManager,
      aiAgentManagerFactory: () =>
        ({
          setStandby: onAiStandby,
          handleRoomEmpty: vi.fn(async () => undefined),
          handlePeerLeft: vi.fn(),
          handleProducerClosed: vi.fn(),
          isActiveOrConnecting: () => false,
        }) as never,
    });

    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
    });
    const { url } = await server.listen(0, '127.0.0.1');
    const socket: ClientSocket = ioClient(url, { transports: ['websocket'] });
    await new Promise<void>((resolve) => socket.on('connect', () => resolve()));

    try {
      const unjoinedAck = await new Promise<AckResult<{ aiState: AiAgentState }>>((resolve) => {
        socket.emit('ai:set-standby', { standby: true }, resolve);
      });
      expect(unjoinedAck.ok).toBe(false);
      if (!unjoinedAck.ok) {
        expect(unjoinedAck.error.code).toBe('NOT_JOINED');
      }

      await new Promise<AckResult<unknown>>((resolve) => {
        socket.emit('room:join', { roomId: 'test-room', displayName: 'Alice' }, resolve);
      });

      const standbyAck = await new Promise<AckResult<{ aiState: AiAgentState }>>((resolve) => {
        socket.emit('ai:set-standby', { standby: true }, resolve);
      });
      expect(standbyAck).toEqual({ ok: true, data: { aiState: 'standby' } });
      expect(onAiStandby).toHaveBeenCalledWith(true);

      const resumeAck = await new Promise<AckResult<{ aiState: AiAgentState }>>((resolve) => {
        socket.emit('ai:set-standby', { standby: false }, resolve);
      });
      expect(resumeAck).toEqual({ ok: true, data: { aiState: 'listening' } });
      expect(onAiStandby).toHaveBeenCalledWith(false);
    } finally {
      socket.disconnect();
      await roomRegistry.closeAll();
      await server.close();
    }
  });
});
