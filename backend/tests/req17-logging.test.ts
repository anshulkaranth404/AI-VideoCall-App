import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { LiveServerMessage } from '@google/genai';
import { io as ioClient } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import { ConfigValidationError, loadConfig, logConfigSummary } from '../src/config/env.js';
import {
  BACKEND_COMPONENTS,
  buildPinoOptions,
  createComponentLogger,
  createLogger,
} from '../src/logging/logger.js';
import { InMemoryRoomStore } from '../src/mediasoup/RoomStore.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { RoomManager } from '../src/mediasoup/RoomManager.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { RtpPacketizer } from '../src/ai/RtpPacket.js';
import { OpusAudioCodec } from '../src/ai/OpusAudioCodec.js';
import { GeminiLiveAgent } from '../src/ai/GeminiLiveAgent.js';
import { AudioBridge } from '../src/ai/AudioBridge.js';
import { AiAgentManager } from '../src/ai/AiAgentManager.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMemoryLogStream() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim().length > 0) {
          lines.push(line);
        }
      }
      callback();
    },
  });
  return {
    stream,
    getRecords: (): Array<Record<string, unknown>> =>
      lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('REQ-17.1: Pino logger factory, redaction, pretty transport & env config', () => {
  it('parses LOG_LEVEL and LOG_PRETTY safely without z.coerce.boolean("false") bug', () => {
    const devCfg = loadConfig({ NODE_ENV: 'development' });
    expect(devCfg.LOG_LEVEL).toBe('info');
    expect(devCfg.LOG_PRETTY).toBe(true);

    const prodCfg = loadConfig({ NODE_ENV: 'production' });
    expect(prodCfg.LOG_PRETTY).toBe(false);

    const explicitFalse = loadConfig({ NODE_ENV: 'development', LOG_PRETTY: 'false', LOG_LEVEL: 'debug' });
    expect(explicitFalse.LOG_PRETTY).toBe(false);
    expect(explicitFalse.LOG_LEVEL).toBe('debug');

    const explicitTrue = loadConfig({ NODE_ENV: 'production', LOG_PRETTY: 'true' });
    expect(explicitTrue.LOG_PRETTY).toBe(true);

    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ LOG_PRETTY: 'maybe' })).toThrow(ConfigValidationError);
  });

  it('builds pino-pretty transport when pretty=true and omits it for JSON or custom stream', () => {
    const prettyOpts = buildPinoOptions({ level: 'debug', pretty: true });
    expect(prettyOpts.level).toBe('debug');
    expect(prettyOpts.transport).toMatchObject({
      target: 'pino-pretty',
      options: expect.objectContaining({
        messageFormat: '[{component}] {msg}',
      }),
    });

    const jsonOpts = buildPinoOptions({ level: 'info', pretty: false });
    expect(jsonOpts.transport).toBeUndefined();

    const { stream } = createMemoryLogStream();
    const customStreamOpts = buildPinoOptions({ level: 'info', pretty: true, destination: stream });
    expect(customStreamOpts.transport).toBeUndefined();
  });

  it('emits structured JSON with service, component, ISO timestamp, and redacts secrets', () => {
    const mem = createMemoryLogStream();
    const root = createLogger({ level: 'debug', destination: mem.stream });
    const compLogger = createComponentLogger(root, 'ai.manager');

    compLogger.info(
      {
        GEMINI_API_KEY: 'secret-1',
        apiKey: 'secret-2',
        authorization: 'Bearer tok',
        nested: { apiKey: 'secret-3' },
        safeField: 42,
      },
      'agent invited',
    );

    const cfg = loadConfig({
      GEMINI_API_KEY: 'real-secret',
      GEMINI_THINKING_LEVEL: 'MEDIUM',
      NODE_ENV: 'test',
    });
    logConfigSummary(cfg, root);

    const records = mem.getRecords();
    expect(records).toHaveLength(2);

    expect(records[0]).toMatchObject({
      service: 'ai-vidcall-backend',
      component: 'ai.manager',
      msg: 'agent invited',
      GEMINI_API_KEY: '[REDACTED]',
      apiKey: '[REDACTED]',
      authorization: '[REDACTED]',
      nested: { apiKey: '[REDACTED]' },
      safeField: 42,
    });
    expect(typeof records[0].time).toBe('string');

    expect(records[1]).toMatchObject({
      component: 'config',
      geminiApiKeyConfigured: true,
      geminiModel: 'gemini-3.8-live',
      geminiThinkingLevel: 'MEDIUM',
    });
    expect(JSON.stringify(records[1])).not.toContain('real-secret');
    expect(BACKEND_COMPONENTS).toContain('mediasoup.room-registry');
    expect(BACKEND_COMPONENTS).toHaveLength(16);
  });
});

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

describe('REQ-17.2 & REQ-17.3: Zero console.* and complete component log coverage', () => {
  it('contains zero console.log/warn/error/info/debug calls anywhere in backend/src', async () => {
    const srcFiles = await listTsFiles(path.join(backendRoot, 'src'));
    expect(srcFiles.length).toBeGreaterThan(5);

    const offenders: string[] = [];
    for (const file of srcFiles) {
      const content = await fs.readFile(file, 'utf8');
      if (/\bconsole\.(log|warn|error|info|debug)\b/.test(content)) {
        offenders.push(path.relative(backendRoot, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('accounts for every backend component with structured component logs', async () => {
    const mem = createMemoryLogStream();
    const rootLogger = createLogger({ level: 'debug', pretty: false, destination: mem.stream });
    const config = loadConfig({
      NODE_ENV: 'test',
      MEDIASOUP_WORKERS: '1',
      GEMINI_API_KEY: 'test-key',
      CORS_ORIGIN: '*',
    });

    logConfigSummary(config, rootLogger);

    const alo = Object.assign(new EventEmitter(), {
      id: 'alo-1',
      closed: false,
      addProducer: vi.fn(async () => undefined),
      close: vi.fn(),
    });
    const mockRouter = {
      id: 'router-1',
      rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
      closed: false,
      close: vi.fn(),
      canConsume: vi.fn(() => true),
      createAudioLevelObserver: vi.fn(async () => alo),
      createWebRtcTransport: vi.fn(async () => ({
        id: 't-1',
        iceParameters: { usernameFragment: 'u', password: 'p' },
        iceCandidates: [],
        dtlsParameters: { role: 'auto', fingerprints: [] },
        closed: false,
        connect: vi.fn(async () => undefined),
        close: vi.fn(),
      })),
      createPlainTransport: vi.fn(async () => ({
        id: 'pt-1',
        closed: false,
        tuple: { localIp: '127.0.0.1', localPort: 45100, protocol: 'udp' as const },
        connect: vi.fn(async () => undefined),
        consume: vi.fn(async () => ({ id: 'c-1', closed: false, close: vi.fn() })),
        produce: vi.fn(async () => ({ id: 'ai-p-1', kind: 'audio' as const, closed: false, close: vi.fn() })),
        close: vi.fn(),
      })),
    };
    const mockWorker = Object.assign(new EventEmitter(), {
      pid: 777,
      closed: false,
      close: vi.fn(),
      createRouter: vi.fn(async () => mockRouter),
    });

    const pool = new WorkerPool(config, (async () => mockWorker) as never, rootLogger);
    await pool.init();

    const store = new InMemoryRoomStore(rootLogger);
    const roomManager = new RoomManager(config, pool, store, rootLogger);
    await roomManager.init();

    const mockGeminiSession = {
      sendRealtimeInput: vi.fn(),
      sendClientContent: vi.fn(),
      close: vi.fn(),
    };
    const aiManager = new AiAgentManager({
      config,
      roomManager,
      logger: rootLogger,
      geminiSessionFactoryFactory: () => ({
        connect: vi.fn(async (params) => {
          params.callbacks.onopen();
          queueMicrotask(() => params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage));
          return mockGeminiSession;
        }),
      }),
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
    });

    const { RoomRegistry } = await import('../src/mediasoup/RoomRegistry.js');
    const roomRegistry = new RoomRegistry({
      config,
      workerPool: pool,
      logger: rootLogger,
      roomManagerFactory: () => roomManager,
      aiAgentManagerFactory: () => aiManager,
    });
    const server = new SignalingServer({
      config,
      workerPool: pool,
      roomRegistry,
      logger: rootLogger,
    });
    const addr = await server.listen(0, '127.0.0.1');

    await fetch(`${addr.url}/health`);
    const client = ioClient(addr.url, { transports: ['websocket'], forceNew: true });
    await new Promise<void>((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
    });
    await new Promise<void>((resolve) => {
      client.emit('room:join', { roomId: 'test-room', displayName: 'LoggerTester' }, () => resolve());
    });
    await aiManager.invite();

    // Also exercise direct low-level helpers with injected rootLogger
    new RtpPacketizer({ payloadType: 111, ssrc: 1, logger: rootLogger }).createPacket(Buffer.from([1]));
    const opusCodec = new OpusAudioCodec(rootLogger);
    opusCodec.dispose();
    const bridge = new AudioBridge(opusCodec, { onPcm16k: vi.fn(), onDrained: vi.fn() }, { logger: rootLogger });
    await bridge.start();
    await bridge.close();
    const directAgent = new GeminiLiveAgent(
      config,
      {
        connect: vi.fn(async (p) => {
          p.callbacks.onopen();
          queueMicrotask(() => p.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage));
          return mockGeminiSession;
        }),
      },
      { onStateChange: vi.fn(), onModelAudio24k: vi.fn(), onModelTurnComplete: vi.fn() },
      rootLogger,
    );
    await directAgent.connect();
    directAgent.disconnect();

    createComponentLogger(rootLogger, 'ai.tools').debug('tools registry ready');
    createComponentLogger(rootLogger, 'ai.mcp').debug('mcp discovery ready');
    createComponentLogger(rootLogger, 'session.store').debug('session store ready');

    client.disconnect();
    await aiManager.remove();
    await server.close();
    await roomManager.close();
    await pool.close();

    const seenComponents = new Set(
      mem
        .getRecords()
        .map((r) => r.component)
        .filter((c): c is string => typeof c === 'string'),
    );

    for (const expected of BACKEND_COMPONENTS.filter((c) => c !== 'app')) {
      expect(seenComponents.has(expected), `Missing logs for component "${expected}"`).toBe(true);
    }

    // Verify entrypoint src/index.ts wires app logger + rootLogger
    const indexSrc = await fs.readFile(path.join(backendRoot, 'src', 'index.ts'), 'utf8');
    expect(indexSrc).toContain("createComponentLogger(rootLogger, 'app')");
    expect(indexSrc).toContain('logConfigSummary(config, rootLogger)');
  });
});

describe('REQ-17.4: Env and Docker logging configuration', () => {
  it('declares LOG_LEVEL and LOG_PRETTY in .env.example and docker-compose.yml', async () => {
    const envExample = await fs.readFile(path.join(backendRoot, '.env.example'), 'utf8');
    expect(envExample).toContain('LOG_LEVEL=');
    expect(envExample).toContain('LOG_PRETTY=');

    const compose = await fs.readFile(path.join(backendRoot, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('LOG_LEVEL:');
    expect(compose).toContain('LOG_PRETTY:');
  });
});
