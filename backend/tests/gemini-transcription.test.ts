import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { AiAgentManager } from '../src/ai/AiAgentManager.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { RoomManager } from '../src/mediasoup/RoomManager.js';
import { InMemoryRoomStore } from '../src/mediasoup/RoomStore.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { io as ioc } from 'socket.io-client';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import type { TranscriptEntry } from '../src/sessions/types.js';

function createMockSessionFactory() {
  let capturedCallbacks: GeminiLiveConnectParams['callbacks'] | undefined;
  let capturedParams: GeminiLiveConnectParams | undefined;

  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
    close: vi.fn(),
  };

  const factory: IGeminiSessionFactory = {
    connect: vi.fn(async (params: GeminiLiveConnectParams) => {
      capturedParams = params;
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
    getParams: () => capturedParams!,
    emitServerMessage: (msg: LiveServerMessage) => capturedCallbacks?.onmessage(msg),
  };
}

describe('Gemini Live Transcription', () => {
  it('REQ-1: configures inputAudioTranscription and outputAudioTranscription and emits transcription callbacks', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();
    const inputTranscripts: Array<{ text: string; finished: boolean }> = [];
    const outputTranscripts: Array<{ text: string; finished: boolean }> = [];

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
      onInputTranscript: (text, finished) => inputTranscripts.push({ text, finished }),
      onOutputTranscript: (text, finished) => outputTranscripts.push({ text, finished }),
    });

    await agent.connect();

    const connectConfig = mock.getParams().config as Record<string, unknown>;
    expect(connectConfig.inputAudioTranscription).toEqual({});
    expect(connectConfig.outputAudioTranscription).toEqual({});

    mock.emitServerMessage({
      serverContent: {
        inputTranscription: { text: 'Hello ', finished: false },
      },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: {
        inputTranscription: { text: 'Gemini', finished: true },
      },
    } as LiveServerMessage);

    mock.emitServerMessage({
      serverContent: {
        outputTranscription: { text: 'Hi there!', finished: true },
      },
    } as LiveServerMessage);

    expect(inputTranscripts).toEqual([
      { text: 'Hello ', finished: false },
      { text: 'Gemini', finished: true },
    ]);
    expect(outputTranscripts).toEqual([
      { text: 'Hi there!', finished: true },
    ]);
  });

  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-3: persists finalized transcript entries in session JSON and defaults legacy session files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-transcript-'));
    tempDirs.push(dir);
    const store = new FileSessionStore(dir);
    const emitted: TranscriptEntry[] = [];

    const manager = new SessionManager({
      store,
      callbacks: {
        onTranscriptEntry: (entry) => emitted.push(entry),
      },
    });

    const session = await manager.ensureActiveSession('Alice');
    expect(session.transcript).toEqual([]);

    const interimEntry: TranscriptEntry = {
      id: 'tr-1',
      speaker: 'Alice',
      role: 'user',
      text: 'Hello',
      timestamp: 1000,
      final: false,
    };
    await manager.addTranscriptEntry(interimEntry);
    expect(emitted).toHaveLength(1);
    expect(session.transcript).toEqual([]);

    const finalEntry: TranscriptEntry = {
      id: 'tr-1',
      speaker: 'Alice',
      role: 'user',
      text: 'Hello Gemini',
      timestamp: 1000,
      final: true,
    };
    await manager.addTranscriptEntry(finalEntry);
    expect(emitted).toHaveLength(2);
    expect(session.transcript).toEqual([finalEntry]);

    const saved = await store.get(session.sessionId);
    expect(saved?.transcript).toEqual([finalEntry]);

    // REQ-4 (fix): out-of-order finalized entries are stored chronologically by timestamp
    await manager.addTranscriptEntry({
      id: 'tr-later',
      speaker: 'AI Assistant',
      role: 'ai',
      text: 'Second by timestamp',
      timestamp: 2000,
      final: true,
    });
    await manager.addTranscriptEntry({
      id: 'tr-earlier',
      speaker: 'Alice',
      role: 'user',
      text: 'Earlier by timestamp',
      timestamp: 1500,
      final: true,
    });
    expect(session.transcript.map((t) => t.id)).toEqual(['tr-1', 'tr-earlier', 'tr-later']);

    // Legacy session JSON without transcript field
    const legacyId = '33333333-3333-4333-8333-333333333333';
    await fs.writeFile(
      path.join(dir, `${legacyId}.json`),
      JSON.stringify({
        sessionId: legacyId,
        roomId: 'default',
        status: 'ended',
        startedAt: 500,
        endedAt: 900,
        participants: ['Legacy'],
        artifacts: [],
      }),
      'utf8',
    );

    const legacyLoaded = await store.get(legacyId);
    expect(legacyLoaded?.transcript).toEqual([]);
    const summaries = await store.list();
    const legacySummary = summaries.find((s) => s.sessionId === legacyId);
    expect(legacySummary?.transcriptCount).toBe(0);
  });

  it('REQ-2: AiAgentManager assembles streaming user & AI transcripts with speaker attribution and flushes on disconnect', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-mgr-tr-'));
    tempDirs.push(dir);

    const alo = Object.assign(new EventEmitter(), {
      id: 'alo-1',
      closed: false,
      addProducer: vi.fn(async () => undefined),
      close: vi.fn(),
    });
    let ptSeq = 0;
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
          tuple: { localIp: '127.0.0.1', localPort: 46000 + ptSeq, protocol: 'udp' as const },
          connect: vi.fn(async () => undefined),
          consume: vi.fn(),
          produce: vi.fn(async () => ({
            id: 'ai-prod-1',
            kind: 'audio' as const,
            closed: false,
            close: vi.fn(),
          })),
          close: vi.fn(),
        };
      }),
    };
    const worker = Object.assign(new EventEmitter(), {
      pid: 123,
      closed: false,
      close: vi.fn(),
      createRouter: vi.fn(async () => router),
    });

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const store = new InMemoryRoomStore();
    const pool = {
      getNextWorker: () => worker,
      close: vi.fn(async () => undefined),
    } as unknown as WorkerPool;
    const roomManager = new RoomManager(config, pool, store);
    await roomManager.init();

    const sessionStore = new FileSessionStore(dir);
    const streamed: TranscriptEntry[] = [];
    const sessionManager = new SessionManager({
      store: sessionStore,
      callbacks: {
        onTranscriptEntry: (entry) => streamed.push({ ...entry }),
      },
    });

    const peerId = 'peer-alice';
    await roomManager.joinPeer(peerId, 'Alice');
    await sessionManager.ensureActiveSession('Alice');

    const mock = createMockSessionFactory();
    const codec: IOpusCodec = {
      decodeOpusTo16k: vi.fn(() => new Int16Array(512)),
      encode48kFrame: vi.fn(() => Buffer.from([1, 2])),
      dispose: vi.fn(),
    };

    const aiManager = new AiAgentManager({
      config,
      roomManager,
      sessionManager,
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
      opusCodecFactory: () => codec,
      geminiSessionFactoryFactory: () => mock.factory,
      greetingDelayMs: 0,
    });

    await aiManager.invite();

    // Simulate active speaker Alice
    alo.emit('volumes', [{ producer: { id: 'p1', appData: {} }, volume: -10 }]);
    roomManager.emit('speaker:active', peerId, 'p1');

    // User input transcription in 2 chunks
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'Hey ', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'Gemini', finished: true } },
    } as LiveServerMessage);

    // AI output transcription in 2 chunks, finalized on turnComplete
    mock.emitServerMessage({
      serverContent: { outputTranscription: { text: 'Hello ', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { outputTranscription: { text: 'Alice!', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);

    await vi.waitFor(() => {
      const active = sessionManager.getActiveSession();
      expect(active?.transcript).toHaveLength(2);
    }, { timeout: 1000 });

    const saved = sessionManager.getActiveSession()!;
    expect(saved.transcript[0]).toMatchObject({
      speaker: 'Alice',
      role: 'user',
      text: 'Hey Gemini',
      final: true,
    });
    expect(saved.transcript[1]).toMatchObject({
      speaker: 'AI Assistant',
      role: 'ai',
      text: 'Hello Alice!',
      final: true,
    });
    // Interim updates were emitted before final
    expect(streamed.some((e) => e.role === 'user' && e.final === false && e.text === 'Hey ')).toBe(true);
    expect(streamed.some((e) => e.role === 'ai' && e.final === false && e.text === 'Hello Alice!')).toBe(true);

    // Pending interim transcript is flushed on remove()
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'Bye now', finished: false } },
    } as LiveServerMessage);
    await aiManager.remove();

    expect(sessionManager.getActiveSession()!.transcript).toHaveLength(3);
    expect(sessionManager.getActiveSession()!.transcript[2]).toMatchObject({
      speaker: 'Alice',
      role: 'user',
      text: 'Bye now',
      final: true,
    });

    await pool.close();
  });

  it('REQ-1 (fix): flushes pending input transcript when AI output begins even if finished is never true', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-mgr-tr-req1-'));
    tempDirs.push(dir);

    const alo = Object.assign(new EventEmitter(), {
      id: 'alo-1',
      closed: false,
      addProducer: vi.fn(async () => undefined),
      close: vi.fn(),
    });
    let ptSeq = 0;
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
          tuple: { localIp: '127.0.0.1', localPort: 46000 + ptSeq, protocol: 'udp' as const },
          connect: vi.fn(async () => undefined),
          consume: vi.fn(),
          produce: vi.fn(async () => ({
            id: 'ai-prod-1',
            kind: 'audio' as const,
            closed: false,
            close: vi.fn(),
          })),
          close: vi.fn(),
        };
      }),
    };
    const worker = Object.assign(new EventEmitter(), {
      pid: 123,
      closed: false,
      close: vi.fn(),
      createRouter: vi.fn(async () => router),
    });

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const pool = {
      getNextWorker: () => worker,
      close: vi.fn(async () => undefined),
    } as unknown as WorkerPool;
    const roomManager = new RoomManager(config, pool, new InMemoryRoomStore());
    await roomManager.init();

    const sessionManager = new SessionManager({ store: new FileSessionStore(dir) });
    const peerId = 'peer-alice';
    await roomManager.joinPeer(peerId, 'Alice');
    await sessionManager.ensureActiveSession('Alice');

    const mock = createMockSessionFactory();
    const codec: IOpusCodec = {
      decodeOpusTo16k: vi.fn(() => new Int16Array(512)),
      encode48kFrame: vi.fn(() => Buffer.from([1, 2])),
      dispose: vi.fn(),
    };

    const aiManager = new AiAgentManager({
      config,
      roomManager,
      sessionManager,
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
      opusCodecFactory: () => codec,
      geminiSessionFactoryFactory: () => mock.factory,
      greetingDelayMs: 0,
    });

    await aiManager.invite();
    alo.emit('volumes', [{ producer: { id: 'p1', appData: {} }, volume: -10 }]);
    roomManager.emit('speaker:active', peerId, 'p1');

    // Turn 1: user speaks without finished: true, then AI responds
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'Can you see me?', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { outputTranscription: { text: 'Yes, I can.', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);

    // Turn 2: user speaks again without finished: true, then AI responds
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'What am I wearing?', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { outputTranscription: { text: 'A blue shirt.', finished: false } },
    } as LiveServerMessage);
    mock.emitServerMessage({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);

    await vi.waitFor(() => {
      expect(sessionManager.getActiveSession()?.transcript).toHaveLength(4);
    }, { timeout: 1000 });

    const transcript = sessionManager.getActiveSession()!.transcript;
    expect(transcript.map((e) => ({ role: e.role, text: e.text, final: e.final }))).toEqual([
      { role: 'user', text: 'Can you see me?', final: true },
      { role: 'ai', text: 'Yes, I can.', final: true },
      { role: 'user', text: 'What am I wearing?', final: true },
      { role: 'ai', text: 'A blue shirt.', final: true },
    ]);

    await aiManager.remove();
    await pool.close();
  });

  it('REQ-2 & REQ-3 (fix): splits input transcript on speaker change or silence gap and trims finalized text', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-mgr-tr-req2-'));
    tempDirs.push(dir);

    const alo = Object.assign(new EventEmitter(), {
      id: 'alo-1',
      closed: false,
      addProducer: vi.fn(async () => undefined),
      close: vi.fn(),
    });
    let ptSeq = 0;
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
          tuple: { localIp: '127.0.0.1', localPort: 46000 + ptSeq, protocol: 'udp' as const },
          connect: vi.fn(async () => undefined),
          consume: vi.fn(),
          produce: vi.fn(async () => ({
            id: 'ai-prod-1',
            kind: 'audio' as const,
            closed: false,
            close: vi.fn(),
          })),
          close: vi.fn(),
        };
      }),
    };
    const worker = Object.assign(new EventEmitter(), {
      pid: 123,
      closed: false,
      close: vi.fn(),
      createRouter: vi.fn(async () => router),
    });

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const pool = {
      getNextWorker: () => worker,
      close: vi.fn(async () => undefined),
    } as unknown as WorkerPool;
    const roomManager = new RoomManager(config, pool, new InMemoryRoomStore());
    await roomManager.init();

    const sessionManager = new SessionManager({ store: new FileSessionStore(dir) });
    await roomManager.joinPeer('peer-alice', 'Alice');
    await roomManager.joinPeer('peer-bob', 'Bob');
    await sessionManager.ensureActiveSession('Alice');

    const mock = createMockSessionFactory();
    const codec: IOpusCodec = {
      decodeOpusTo16k: vi.fn(() => new Int16Array(512)),
      encode48kFrame: vi.fn(() => Buffer.from([1, 2])),
      dispose: vi.fn(),
    };

    const aiManager = new AiAgentManager({
      config,
      roomManager,
      sessionManager,
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
      opusCodecFactory: () => codec,
      geminiSessionFactoryFactory: () => mock.factory,
      greetingDelayMs: 0,
      inputTranscriptGapMs: 50,
    });

    await aiManager.invite();

    // Alice speaks with leading/trailing whitespace
    alo.emit('volumes', [{ producer: { id: 'p-alice', appData: {} }, volume: -10 }]);
    roomManager.emit('speaker:active', 'peer-alice', 'p-alice');
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: '  First thought  ', finished: false } },
    } as LiveServerMessage);

    // Wait > inputTranscriptGapMs (50ms) -> next Alice utterance should split
    await new Promise((r) => setTimeout(r, 70));
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'Second thought ', finished: false } },
    } as LiveServerMessage);
    await vi.waitFor(() => {
      expect(sessionManager.getActiveSession()?.transcript).toHaveLength(1);
    }, { timeout: 1000 });

    // Speaker changes to Bob -> should flush Alice's second thought and start Bob's entry
    alo.emit('volumes', [{ producer: { id: 'p-bob', appData: {} }, volume: -10 }]);
    roomManager.emit('speaker:active', 'peer-bob', 'p-bob');
    mock.emitServerMessage({
      serverContent: { inputTranscription: { text: 'Bob speaking', finished: true } },
    } as LiveServerMessage);

    await vi.waitFor(() => {
      expect(sessionManager.getActiveSession()?.transcript).toHaveLength(3);
    }, { timeout: 1000 });
    const transcript = sessionManager.getActiveSession()!.transcript;
    expect(transcript.map((e) => ({ speaker: e.speaker, text: e.text, final: e.final }))).toEqual([
      { speaker: 'Alice', text: 'First thought', final: true },
      { speaker: 'Alice', text: 'Second thought', final: true },
      { speaker: 'Bob', text: 'Bob speaking', final: true },
    ]);

    await aiManager.remove();
    await pool.close();
  });

  it('REQ-4: SignalingServer syncs transcript on room:join and broadcasts session:transcript', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-sig-tr-'));
    tempDirs.push(dir);

    const config = loadConfig({});
    const workerPool = new WorkerPool(config);
    await workerPool.init();
    const { RoomRegistry } = await import('../src/mediasoup/RoomRegistry.js');

    const serverRef: { current?: SignalingServer } = {};
    const sessionManager = new SessionManager({
      store: new FileSessionStore(dir),
      callbacks: {
        onTranscriptEntry: (entry, roomId) =>
          serverRef.current?.broadcastTranscriptEntry(roomId, entry),
      },
    });
    const roomRegistry = new RoomRegistry({ config, workerPool, sessionManager });

    const server = new SignalingServer({
      config,
      workerPool,
      roomRegistry,
      sessionManager,
    });
    serverRef.current = server;

    const { url } = await server.listen(0, '127.0.0.1');
    const socket = ioc(url, { transports: ['websocket'] });

    try {
      await new Promise<void>((resolve) => socket.on('connect', () => resolve()));

      const joined = await new Promise<{
        ok: boolean;
        data?: { sessionId?: string; transcript?: TranscriptEntry[] };
      }>((resolve) => {
        socket.emit('room:join', { roomId: 'test-room', displayName: 'Alice' }, resolve);
      });
      expect(joined.ok).toBe(true);
      expect(joined.data?.transcript).toEqual([]);

      const entryPromise = new Promise<{ entry: TranscriptEntry }>((resolve) => {
        socket.once('session:transcript', resolve);
      });

      await sessionManager.addTranscriptEntry(
        {
          id: 'tr-sig-1',
          speaker: 'Alice',
          role: 'user',
          text: 'Testing signaling',
          timestamp: Date.now(),
          final: true,
        },
        'test-room',
      );

      const received = await entryPromise;
      expect(received.entry).toMatchObject({
        id: 'tr-sig-1',
        speaker: 'Alice',
        text: 'Testing signaling',
        final: true,
      });
    } finally {
      socket.disconnect();
      await roomRegistry.closeAll();
      await server.close();
      await workerPool.close();
    }
  });
});
