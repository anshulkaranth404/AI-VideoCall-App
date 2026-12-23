import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LiveServerMessage } from '@google/genai';
import jpeg from 'jpeg-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { AiAgentManager, resolveUniquePeerLabels } from '../src/ai/AiAgentManager.js';
import { AudioBridge } from '../src/ai/AudioBridge.js';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import { RtpPacketizer } from '../src/ai/RtpPacket.js';
import { VideoCompositor } from '../src/ai/VideoCompositor.js';
import { loadConfig } from '../src/config/env.js';
import { InMemoryRoomStore } from '../src/mediasoup/RoomStore.js';
import { RoomManager } from '../src/mediasoup/RoomManager.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import {
  SignalingServer,
  type AckResult,
  type VideoFramePayload,
} from '../src/signaling/SignalingServer.js';

function createMockWorker() {
  const emitter = new EventEmitter();
  let tSeq = 0;
  let pSeq = 0;
  let cSeq = 0;

  const alo = Object.assign(new EventEmitter(), {
    id: 'alo',
    closed: false,
    addProducer: vi.fn(async () => undefined),
    close: vi.fn(),
  });

  const router = {
    id: 'router-1',
    rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
    closed: false,
    close: vi.fn(),
    canConsume: vi.fn(() => true),
    createAudioLevelObserver: vi.fn(async () => alo),
    createWebRtcTransport: vi.fn(async () => {
      const id = `t-${++tSeq}`;
      return {
        id,
        iceParameters: { usernameFragment: 'u', password: 'p' },
        iceCandidates: [],
        dtlsParameters: { role: 'auto', fingerprints: [] },
        closed: false,
        connect: vi.fn(async () => undefined),
        close: vi.fn(),
        produce: vi.fn(
          async ({ kind, appData }: { kind: 'audio' | 'video'; appData?: Record<string, unknown> }) => ({
            id: `p-${++pSeq}`,
            kind,
            paused: false,
            closed: false,
            appData: appData ?? {},
            pause: vi.fn(async function (this: { paused: boolean }) {
              this.paused = true;
            }),
            resume: vi.fn(async function (this: { paused: boolean }) {
              this.paused = false;
            }),
            close: vi.fn(),
          }),
        ),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => ({
          id: `c-${++cSeq}`,
          producerId,
          kind: 'audio' as const,
          rtpParameters: { codecs: [] },
          paused: true,
          closed: false,
          resume: vi.fn(async () => undefined),
          setPreferredLayers: vi.fn(async () => undefined),
          close: vi.fn(),
        })),
      };
    }),
  };

  return Object.assign(emitter, {
    pid: 1001,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => router),
  });
}

function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<AckResult<T>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: AckResult<T>) => resolve(res));
  });
}

describe('REQ-1: Per-peer video rate-limiting & server-side producer gating', () => {
  const clients: ClientSocket[] = [];
  let server: SignalingServer | null = null;

  afterEach(async () => {
    for (const c of clients) {
      c.disconnect();
    }
    clients.length = 0;
    if (server) {
      await server.close();
      server = null;
    }
  });

  async function connectClient(baseUrl: string): Promise<ClientSocket> {
    const client = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
    clients.push(client);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', reject);
    });
    return client;
  }

  it('REQ-1: RoomStore tracks paused state and RoomManager.setProducerPaused syncs RoomStore for late joiners', async () => {
    const config = loadConfig({ MEDIASOUP_WORKERS: '1' });
    const pool = new WorkerPool(config, (async () => createMockWorker()) as never);
    await pool.init();
    const store = new InMemoryRoomStore();
    const room = new RoomManager(config, pool, store);
    await room.init();

    await room.joinPeer('peer-a', 'Alice');
    const sendT = await room.createWebRtcTransport('peer-a', 'send');
    const camProd = await room.createProducer(
      'peer-a',
      sendT.id,
      'video',
      { codecs: [] } as never,
      { source: 'webcam' },
    );

    expect((await store.getProducer(camProd.producerId))?.paused).toBe(false);

    await room.setProducerPaused('peer-a', camProd.producerId, true);
    expect((await store.getProducer(camProd.producerId))?.paused).toBe(true);

    const lateJoin = await room.joinPeer('peer-b', 'Bob');
    expect(lateJoin.existingProducers).toContainEqual(
      expect.objectContaining({
        producerId: camProd.producerId,
        peerId: 'peer-a',
        paused: true,
      }),
    );

    await room.setProducerPaused('peer-a', camProd.producerId, false);
    expect((await store.getProducer(camProd.producerId))?.paused).toBe(false);

    await room.close();
    await pool.close();
  });

  it('REQ-1: SignalingServer throttles independently per peerId:source, gates on active unpaused producer, and emits lifecycle hooks', async () => {
    const config = loadConfig({ MEDIASOUP_WORKERS: '1', CORS_ORIGIN: '*' });
    const pool = new WorkerPool(config, (async () => createMockWorker()) as never);
    await pool.init();
    const { RoomRegistry } = await import('../src/mediasoup/RoomRegistry.js');
    const registry = new RoomRegistry({ config, workerPool: pool });

    const frames: VideoFramePayload[] = [];
    const onProducerPaused = vi.fn();
    const onProducerResumed = vi.fn();
    const onProducerClosed = vi.fn();
    const onPeerLeft = vi.fn();

    server = new SignalingServer({
      config,
      workerPool: pool,
      roomRegistry: registry,
      onVideoFrame: (frame) => frames.push(frame),
      onProducerPaused,
      onProducerResumed,
      onProducerClosed,
      onPeerLeft,
    });
    const { url } = await server.listen(0, '127.0.0.1');

    const cAlice = await connectClient(url);
    const cBob = await connectClient(url);

    const joinA = await emitAck<{ peerId: string }>(cAlice, 'room:join', { roomId: 'test-room', displayName: 'Alice' });
    const joinB = await emitAck<{ peerId: string }>(cBob, 'room:join', { roomId: 'test-room', displayName: 'Bob' });
    expect(joinA.ok && joinB.ok).toBe(true);
    if (!joinA.ok || !joinB.ok) return;

    const sendA = await emitAck<{ id: string }>(cAlice, 'transport:create', { direction: 'send' });
    const sendB = await emitAck<{ id: string }>(cBob, 'transport:create', { direction: 'send' });
    if (!sendA.ok || !sendB.ok) return;

    const small = Buffer.from('tiny-jpeg').toString('base64');

    // No producer yet -> webcam frame MUST be dropped
    cAlice.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(frames).toHaveLength(0);

    // Create webcam + screen for Alice and webcam for Bob
    const prodACam = await emitAck<{ producerId: string }>(cAlice, 'producer:create', {
      transportId: sendA.data.id,
      kind: 'video',
      rtpParameters: { codecs: [] },
      appData: { source: 'webcam' },
    });
    const prodAScr = await emitAck<{ producerId: string }>(cAlice, 'producer:create', {
      transportId: sendA.data.id,
      kind: 'video',
      rtpParameters: { codecs: [] },
      appData: { source: 'screen' },
    });
    const prodBCam = await emitAck<{ producerId: string }>(cBob, 'producer:create', {
      transportId: sendB.data.id,
      kind: 'video',
      rtpParameters: { codecs: [] },
      appData: { source: 'webcam' },
    });
    if (!prodACam.ok || !prodAScr.ok || !prodBCam.ok) return;

    // Concurrent frames within 900ms across Alice webcam, Alice screen, AND Bob webcam are ALL accepted
    cAlice.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    cAlice.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'screen',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    cBob.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });

    await vi.waitFor(() => {
      expect(frames).toHaveLength(3);
    });
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ peerId: joinA.data.peerId, source: 'webcam' }),
        expect.objectContaining({ peerId: joinA.data.peerId, source: 'screen' }),
        expect.objectContaining({ peerId: joinB.data.peerId, source: 'webcam' }),
      ]),
    );

    // Duplicate Alice webcam within 900ms is throttled
    cAlice.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(frames).toHaveLength(3);

    // Pause Bob's webcam -> triggers onProducerPaused & rejects Bob's frames even after interval
    await emitAck(cBob, 'producer:pause', { producerId: prodBCam.data.producerId });
    expect(onProducerPaused).toHaveBeenCalledWith(joinB.data.peerId, prodBCam.data.producerId);

    // Force-bypass throttle time isn't needed if we test >900ms or check pause immediately drops before throttle check
    await new Promise((r) => setTimeout(r, 950));
    cBob.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(frames).toHaveLength(3);

    // Resume Bob's webcam -> triggers onProducerResumed & allows Bob's frame again
    await emitAck(cBob, 'producer:resume', { producerId: prodBCam.data.producerId });
    expect(onProducerResumed).toHaveBeenCalledWith(joinB.data.peerId, prodBCam.data.producerId);

    cBob.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'webcam',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    await vi.waitFor(() => {
      expect(frames).toHaveLength(4);
    });

    // Close Alice's screen producer -> onProducerClosed receives producerId, peerId, source; subsequent screen frames dropped
    await emitAck(cAlice, 'producer:close', { producerId: prodAScr.data.producerId });
    expect(onProducerClosed).toHaveBeenCalledWith(
      prodAScr.data.producerId,
      joinA.data.peerId,
      'screen',
    );
    await new Promise((r) => setTimeout(r, 950));
    cAlice.emit('ai:videoFrame', {
      jpegBase64: small,
      source: 'screen',
      width: 640,
      height: 360,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(frames).toHaveLength(4);

    // Disconnect Bob -> triggers onPeerLeft
    cBob.disconnect();
    await vi.waitFor(() => {
      expect(onPeerLeft).toHaveBeenCalledWith(joinB.data.peerId);
    });
  });
});

function makeSolidJpegBase64(width: number, height: number, r: number, g: number, b: number): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = 255;
  }
  return jpeg.encode({ width, height, data: rgba }, 85).data.toString('base64');
}

function sampleRegionColors(
  img: { width: number; height: number; data: Uint8Array | Buffer },
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  let redHits = 0;
  let blueHits = 0;
  let greenHits = 0;
  let yellowHits = 0;
  let brightWhiteHits = 0;
  let emeraldBorderHits = 0;

  for (let y = Math.max(0, y0); y < Math.min(img.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x1); x++) {
      const idx = (y * img.width + x) * 4;
      const r = img.data[idx];
      const g = img.data[idx + 1];
      const b = img.data[idx + 2];

      if (r > 170 && g < 80 && b < 80) redHits++;
      if (b > 170 && r < 80 && g < 100) blueHits++;
      if (g > 150 && r < 80 && b < 100) greenHits++;
      if (r > 170 && g > 160 && b < 80) yellowHits++;
      if (r > 210 && g > 210 && b > 210) brightWhiteHits++;
      if (r < 70 && g > 140 && b >= 90 && b < 170) emeraldBorderHits++;
    }
  }
  return { redHits, blueHits, greenHits, yellowHits, brightWhiteHits, emeraldBorderHits };
}

describe('REQ-2: Multi-candidate simultaneous labelled video compositing (VideoCompositor)', () => {
  it('REQ-2: renders 1-feed, 2-feed stacked, and 4-feed 2x2 grids with distinct candidate pixels, labels, and active-speaker highlight', () => {
    const compositor = new VideoCompositor();
    const now = 10_000;

    const aliceRed = makeSolidJpegBase64(320, 180, 230, 20, 20);
    const bobBlue = makeSolidJpegBase64(320, 180, 20, 40, 230);
    const aliceScreenGreen = makeSolidJpegBase64(320, 180, 20, 200, 40);
    const charlieYellow = makeSolidJpegBase64(320, 180, 230, 220, 20);

    // 1 feed: 640 x 388 (28px header + 360px tile)
    compositor.upsertFrame({
      peerId: 'p1',
      label: 'Alice',
      source: 'webcam',
      jpegBase64: aliceRed,
      receivedAt: now,
    });
    const oneFeed = compositor.renderComposite({ now });
    expect(oneFeed).not.toBeNull();
    expect(oneFeed!.width).toBe(640);
    expect(oneFeed!.height).toBe(388);
    expect(oneFeed!.feedCount).toBe(1);

    const decodedOne = jpeg.decode(Buffer.from(oneFeed!.jpegBase64, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    // Header bar has bright label text pixels
    expect(sampleRegionColors(decodedOne, 0, 0, 640, 28).brightWhiteHits).toBeGreaterThan(20);
    // Tile body has Alice red pixels and bottom-left label white pixels
    expect(sampleRegionColors(decodedOne, 20, 40, 620, 340).redHits).toBeGreaterThan(10_000);
    expect(sampleRegionColors(decodedOne, 8, 345, 220, 384).brightWhiteHits).toBeGreaterThan(15);

    // 2 feeds: stacked 1x2 -> 640 x 748 (Alice top, Bob bottom with active speaker border)
    compositor.upsertFrame({
      peerId: 'p2',
      label: 'Bob',
      source: 'webcam',
      jpegBase64: bobBlue,
      receivedAt: now,
    });
    const twoFeed = compositor.renderComposite({
      activeSpeakerPeerId: 'p2',
      activeSpeakerName: 'Bob',
      now,
    });
    expect(twoFeed!.width).toBe(640);
    expect(twoFeed!.height).toBe(748);
    expect(twoFeed!.feedCount).toBe(2);

    const decodedTwo = jpeg.decode(Buffer.from(twoFeed!.jpegBase64, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    const topTile = sampleRegionColors(decodedTwo, 20, 40, 620, 340);
    const botTile = sampleRegionColors(decodedTwo, 20, 400, 620, 710);
    expect(topTile.redHits).toBeGreaterThan(10_000);
    expect(topTile.blueHits).toBe(0);
    expect(botTile.blueHits).toBeGreaterThan(10_000);
    expect(botTile.redHits).toBe(0);
    // Bob's tile top border at y=388..392 has emerald active-speaker border
    expect(sampleRegionColors(decodedTwo, 10, 388, 630, 393).emeraldBorderHits).toBeGreaterThan(500);

    // 4 feeds: 2x2 -> 960 x 568 (28px header + 540px grid; each tile 480x270)
    compositor.upsertFrame({
      peerId: 'p1',
      label: 'Alice (Screen)',
      source: 'screen',
      jpegBase64: aliceScreenGreen,
      receivedAt: now,
    });
    compositor.upsertFrame({
      peerId: 'p3',
      label: 'Charlie',
      source: 'webcam',
      jpegBase64: charlieYellow,
      receivedAt: now,
    });
    const fourFeed = compositor.renderComposite({ now });
    expect(fourFeed!.width).toBe(960);
    expect(fourFeed!.height).toBe(568);
    expect(fourFeed!.feedCount).toBe(4);

    const decodedFour = jpeg.decode(Buffer.from(fourFeed!.jpegBase64, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    // Order: p1 webcam (top-left red), p1 screen (top-right green), p2 webcam (bottom-left blue), p3 webcam (bottom-right yellow)
    expect(sampleRegionColors(decodedFour, 15, 40, 460, 260).redHits).toBeGreaterThan(5_000);
    expect(sampleRegionColors(decodedFour, 495, 40, 940, 260).greenHits).toBeGreaterThan(5_000);
    expect(sampleRegionColors(decodedFour, 15, 310, 460, 520).blueHits).toBeGreaterThan(5_000);
    expect(sampleRegionColors(decodedFour, 495, 310, 940, 520).yellowHits).toBeGreaterThan(5_000);
  });

  it('REQ-2: expires stale frames past TTL, ignores corrupt JPEGs, normalizes non-ASCII labels, and renders all-cameras-off frame', () => {
    const compositor = new VideoCompositor({ staleTtlMs: 5000 });
    const red = makeSolidJpegBase64(160, 90, 230, 20, 20);
    const blue = makeSolidJpegBase64(160, 90, 20, 40, 230);

    compositor.upsertFrame({
      peerId: 'p1',
      label: 'José',
      source: 'webcam',
      jpegBase64: red,
      receivedAt: 1000,
    });
    compositor.upsertFrame({
      peerId: 'p2',
      label: 'Bob',
      source: 'webcam',
      jpegBase64: blue,
      receivedAt: 4000,
    });
    // Corrupt base64 / non-JPEG must not throw or corrupt valid feeds
    expect(() =>
      compositor.upsertFrame({
        peerId: 'p3',
        label: 'Broken',
        source: 'webcam',
        jpegBase64: 'not-a-valid-jpeg!!!',
        receivedAt: 4000,
      }),
    ).not.toThrow();

    // At t = 7000, p1 (receivedAt=1000) is 6000ms old (> 5000ms TTL) and excluded; p2 stays active
    expect(compositor.getActiveEntries(7000).map((e) => e.peerId)).toEqual(['p2']);
    const composite = compositor.renderComposite({ now: 7000 });
    expect(composite?.feedCount).toBe(1);
    const decoded = jpeg.decode(Buffer.from(composite!.jpegBase64, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    const colors = sampleRegionColors(decoded, 20, 40, 620, 340);
    expect(colors.blueHits).toBeGreaterThan(10_000);
    expect(colors.redHits).toBe(0);

    // Non-ASCII label still renders safely while fresh
    expect(() => compositor.renderComposite({ now: 4500 })).not.toThrow();

    // renderAllCamerasOffFrame renders dark frame with white text and zero candidate colors
    const offFrame = compositor.renderAllCamerasOffFrame(['José', 'Bob']);
    const decodedOff = jpeg.decode(Buffer.from(offFrame.jpegBase64, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    const offColors = sampleRegionColors(decodedOff, 0, 0, offFrame.width, offFrame.height);
    expect(offColors.redHits).toBe(0);
    expect(offColors.blueHits).toBe(0);
    expect(offColors.brightWhiteHits).toBeGreaterThan(40);
  });
});

function createAiManagerTestRoom() {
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
    createPlainTransport: vi.fn(async () => {
      const idx = ++ptSeq;
      return Object.assign(new EventEmitter(), {
        id: `plain-${idx}`,
        closed: false,
        tuple: { localIp: '127.0.0.1', localPort: 46000 + idx, protocol: 'udp' as const },
        connect: vi.fn(async () => undefined),
        consume: vi.fn(async ({ producerId }: { producerId: string }) => {
          const ssrc = 0x40000000 + ++consSeq;
          return {
            id: `plain-cons-${consSeq}`,
            producerId,
            rtpParameters: { encodings: [{ ssrc }] },
            closed: false,
            close: vi.fn(function (this: { closed: boolean }) {
              this.closed = true;
            }),
          };
        }),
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
      });
    }),
  };
  const worker = Object.assign(new EventEmitter(), {
    pid: 333,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => router),
  });
  return { worker, router, alo };
}

function createRecordingGeminiFactory() {
  let callbacks: GeminiLiveConnectParams['callbacks'] | undefined;
  let params: GeminiLiveConnectParams | undefined;
  const sentRealtimeInputs: Array<Record<string, unknown>> = [];
  const sentClientContents: Array<unknown> = [];

  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn((p) => {
      sentRealtimeInputs.push(p as Record<string, unknown>);
    }),
    sendClientContent: vi.fn((p) => {
      sentClientContents.push(p);
    }),
    close: vi.fn(),
  };

  const factory: IGeminiSessionFactory = {
    connect: vi.fn(async (connectParams) => {
      params = connectParams;
      callbacks = connectParams.callbacks;
      connectParams.callbacks.onopen();
      queueMicrotask(() => {
        callbacks?.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return session;
    }),
  };

  return {
    factory,
    session,
    sentRealtimeInputs,
    sentClientContents,
    getParams: () => params!,
    emitModelAudioAndComplete: () => {
      const pcm = Buffer.from(new Int16Array([10, 20]).buffer).toString('base64');
      callbacks?.onmessage({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: pcm, mimeType: 'audio/pcm;rate=24000' } }] },
        },
      } as LiveServerMessage);
      callbacks?.onmessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
    },
    emitTurnComplete: () => {
      callbacks?.onmessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
    },
  };
}

function createNoopCodec(): IOpusCodec {
  return {
    decodeOpusTo16k: vi.fn(() => new Int16Array(320)),
    encode48kFrame: vi.fn(() => Buffer.from([1, 2])),
    dispose: vi.fn(),
  };
}

describe('REQ-3: AiAgentManager multi-candidate compositing & strict camera-off visual eviction', () => {
  it('REQ-3: composites all active candidates, evicts immediately on pause/close/leave, sends single all-off frame, and defers flush while turn-locked', async () => {
    const env = createAiManagerTestRoom();
    const config = loadConfig({ NODE_ENV: 'test', MEDIASOUP_WORKERS: '1', GEMINI_API_KEY: 'live-key' });
    const pool = new WorkerPool(config, (async () => env.worker) as never);
    await pool.init();
    const store = new InMemoryRoomStore();
    const room = new RoomManager(config, pool, store);
    await room.init();

    await store.addPeer({ peerId: 'peer-a', displayName: 'Alice' });
    await store.addPeer({ peerId: 'peer-b', displayName: 'Bob' });
    await store.addProducer({
      producerId: 'vid-a',
      peerId: 'peer-a',
      kind: 'video',
      appData: { source: 'webcam' },
      paused: false,
    });
    await store.addProducer({
      producerId: 'vid-b',
      peerId: 'peer-b',
      kind: 'video',
      appData: { source: 'webcam' },
      paused: false,
    });

    const geminiMock = createRecordingGeminiFactory();
    const manager = new AiAgentManager({
      config,
      roomManager: room,
      greetingDelayMs: 0,
      videoCompositeIntervalMs: 30,
      geminiSessionFactoryFactory: () => geminiMock.factory,
      codecFactory: createNoopCodec,
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
    });

    await manager.invite();
    geminiMock.emitTurnComplete(); // listening

    const aliceRed = makeSolidJpegBase64(160, 90, 230, 20, 20);
    const bobBlue = makeSolidJpegBase64(160, 90, 20, 40, 230);

    manager.handleVideoFrame({
      peerId: 'peer-a',
      jpegBase64: aliceRed,
      source: 'webcam',
      width: 160,
      height: 90,
      timestamp: Date.now(),
    });
    manager.handleVideoFrame({
      peerId: 'peer-b',
      jpegBase64: bobBlue,
      source: 'webcam',
      width: 160,
      height: 90,
      timestamp: Date.now(),
    });

    const getSentVideos = () =>
      geminiMock.sentRealtimeInputs
        .filter((i) => 'video' in i)
        .map((i) => i.video as { data: string; mimeType: string });

    // Composite frame should contain BOTH Alice's red and Bob's blue simultaneously
    await vi.waitFor(() => {
      expect(getSentVideos().length).toBeGreaterThanOrEqual(1);
    });
    const firstComposite = jpeg.decode(Buffer.from(getSentVideos().at(-1)!.data, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    const firstColors = sampleRegionColors(
      firstComposite,
      0,
      0,
      firstComposite.width,
      firstComposite.height,
    );
    expect(firstColors.redHits).toBeGreaterThan(5_000);
    expect(firstColors.blueHits).toBeGreaterThan(5_000);

    // Bob turns camera off -> immediate eviction & composite now contains ONLY Alice's red
    await store.setProducerPaused('vid-b', true);
    manager.handleProducerPaused('peer-b', 'vid-b');

    await vi.waitFor(() => {
      const latest = jpeg.decode(Buffer.from(getSentVideos().at(-1)!.data, 'base64'), {
        useTArray: true,
        formatAsRGBA: true,
      });
      const c = sampleRegionColors(latest, 0, 0, latest.width, latest.height);
      expect(c.redHits).toBeGreaterThan(5_000);
      expect(c.blueHits).toBe(0);
    });

    // Alice turns camera off -> sends ONE all-cameras-off frame, then sends 0 more frames across ticks
    const countBeforeAllOff = getSentVideos().length;
    await store.setProducerPaused('vid-a', true);
    manager.handleProducerPaused('peer-a', 'vid-a');

    await vi.waitFor(() => {
      expect(getSentVideos().length).toBe(countBeforeAllOff + 1);
    });
    const allOffDecoded = jpeg.decode(Buffer.from(getSentVideos().at(-1)!.data, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    const offColors = sampleRegionColors(
      allOffDecoded,
      0,
      0,
      allOffDecoded.width,
      allOffDecoded.height,
    );
    expect(offColors.redHits).toBe(0);
    expect(offColors.blueHits).toBe(0);
    expect(offColors.brightWhiteHits).toBeGreaterThan(40);

    // Wait multiple intervals -> NO additional frames sent while all cameras remain off
    await new Promise((r) => setTimeout(r, 110));
    expect(getSentVideos().length).toBe(countBeforeAllOff + 1);

    // Re-enable Alice, lock agent in thinking state, then close Alice's producer while turn-locked!
    await store.setProducerPaused('vid-a', false);
    manager.handleProducerResumed('peer-a', 'vid-a');
    manager.handleVideoFrame({
      peerId: 'peer-a',
      jpegBase64: aliceRed,
      source: 'webcam',
      width: 160,
      height: 90,
      timestamp: Date.now(),
    });
    await vi.waitFor(() => {
      expect(getSentVideos().length).toBeGreaterThan(countBeforeAllOff + 1);
    });

    // Trigger turn lock (thinking) via private agent reference
    const activeAgent = (manager as unknown as { active: { agent: { sendGreeting: () => void } } }).active
      .agent;
    activeAgent.sendGreeting();
    const countWhileLocked = getSentVideos().length;

    // Close Alice's video producer while AI is thinking -> deferred, NOT sent while locked
    await store.removeProducer('vid-a');
    manager.handleProducerClosed('vid-a', 'peer-a', 'webcam');
    await new Promise((r) => setTimeout(r, 80));
    expect(getSentVideos().length).toBe(countWhileLocked);

    // Unlock back to listening -> deferred all-cameras-off flush fires automatically
    geminiMock.emitTurnComplete();
    await vi.waitFor(() => {
      expect(getSentVideos().length).toBe(countWhileLocked + 1);
    });
    const deferredOff = jpeg.decode(Buffer.from(getSentVideos().at(-1)!.data, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    expect(
      sampleRegionColors(deferredOff, 0, 0, deferredOff.width, deferredOff.height).redHits,
    ).toBe(0);

    // Test handlePeerLeft cleanup as well
    await store.addProducer({
      producerId: 'vid-b-2',
      peerId: 'peer-b',
      kind: 'video',
      appData: { source: 'webcam' },
      paused: false,
    });
    manager.handleVideoFrame({
      peerId: 'peer-b',
      jpegBase64: bobBlue,
      source: 'webcam',
      width: 160,
      height: 90,
      timestamp: Date.now(),
    });
    await vi.waitFor(() => {
      const latest = jpeg.decode(Buffer.from(getSentVideos().at(-1)!.data, 'base64'), {
        useTArray: true,
        formatAsRGBA: true,
      });
      expect(sampleRegionColors(latest, 0, 0, latest.width, latest.height).blueHits).toBeGreaterThan(
        5_000,
      );
    });

    const countBeforeLeave = getSentVideos().length;
    await store.removePeer('peer-b');
    manager.handlePeerLeft('peer-b');
    await vi.waitFor(() => {
      expect(getSentVideos().length).toBe(countBeforeLeave + 1);
    });
    const afterLeave = jpeg.decode(Buffer.from(getSentVideos().at(-1)!.data, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
    });
    expect(
      sampleRegionColors(afterLeave, 0, 0, afterLeave.width, afterLeave.height).blueHits,
    ).toBe(0);

    await manager.remove();
    await room.close();
    await pool.close();
  });
});

describe('REQ-5: Real-time per-SSRC speaker attribution (AudioBridge & AiAgentManager)', () => {
  it('REQ-5: AudioBridge emits InboundAudioMeta with dominantSsrc and ssrcRms on both direct and mixed paths', async () => {
    const outCodec: IOpusCodec = {
      decodeOpusTo16k: vi.fn((payload: Buffer) => {
        const val = payload.readInt16BE(0);
        return new Int16Array(320).fill(val);
      }),
      encode48kFrame: vi.fn(() => null),
      dispose: vi.fn(),
    };

    const inboundCodecFactory = vi.fn((): IOpusCodec => ({
      decodeOpusTo16k: vi.fn((payload: Buffer) => {
        const val = payload.readInt16BE(0);
        return new Int16Array(320).fill(val);
      }),
      encode48kFrame: vi.fn(() => null),
      dispose: vi.fn(),
    }));

    const captured: Array<{ pcm16k: Int16Array; dominantSsrc: number | null; rmsMap: Map<number, number> }> = [];
    const bridge = new AudioBridge(
      outCodec,
      {
        onPcm16k: (pcm16k, meta) => {
          captured.push({
            pcm16k,
            dominantSsrc: meta?.dominantSsrc ?? null,
            rmsMap: new Map(meta?.ssrcRms ?? []),
          });
        },
        onDrained: vi.fn(),
      },
      {
        inboundCodecFactory,
        mixIntervalMs: 15,
        activeStreamWindowMs: 250,
      },
    );

    await bridge.start();
    const ssrc1 = 0x11111111;
    const ssrc2 = 0x22222222;
    const p1 = new RtpPacketizer({ payloadType: 111, ssrc: ssrc1 });
    const p2 = new RtpPacketizer({ payloadType: 111, ssrc: ssrc2 });
    const sender = dgram.createSocket('udp4');

    const payloadVal = (v: number) => {
      const b = Buffer.alloc(2);
      b.writeInt16BE(v, 0);
      return b;
    };

    // 1. Direct single-stream loud packet -> dominantSsrc === ssrc1
    bridge.registerInboundSsrc(ssrc1);
    sender.send(p1.createPacket(payloadVal(3000)), bridge.inboundPort, '127.0.0.1');
    await vi.waitFor(() => {
      expect(captured).toHaveLength(1);
    });
    expect(captured[0].dominantSsrc).toBe(ssrc1);
    expect(captured[0].rmsMap.get(ssrc1)).toBeGreaterThan(2900);

    // 2. Direct single-stream silence below floor -> dominantSsrc === null
    sender.send(p1.createPacket(payloadVal(5)), bridge.inboundPort, '127.0.0.1');
    await vi.waitFor(() => {
      expect(captured).toHaveLength(2);
    });
    expect(captured[1].dominantSsrc).toBeNull();

    // 3. Multi-speaker mixed path: ssrc1 loud (4000), ssrc2 silent (0) -> dominantSsrc === ssrc1
    bridge.registerInboundSsrc(ssrc2);
    captured.length = 0;
    sender.send(p1.createPacket(payloadVal(4000)), bridge.inboundPort, '127.0.0.1');
    sender.send(p2.createPacket(payloadVal(0)), bridge.inboundPort, '127.0.0.1');
    await vi.waitFor(() => {
      expect(captured.length).toBeGreaterThanOrEqual(1);
    });
    expect(captured[0].dominantSsrc).toBe(ssrc1);

    // 4. Switch speakers in mixed path: ssrc1 quiet (10), ssrc2 loud (5000) -> dominantSsrc === ssrc2
    captured.length = 0;
    sender.send(p1.createPacket(payloadVal(10)), bridge.inboundPort, '127.0.0.1');
    sender.send(p2.createPacket(payloadVal(5000)), bridge.inboundPort, '127.0.0.1');
    await vi.waitFor(() => {
      expect(captured.length).toBeGreaterThanOrEqual(1);
    });
    expect(captured[0].dominantSsrc).toBe(ssrc2);

    sender.close();
    await bridge.close();
  });

  it('REQ-5: AiAgentManager disambiguates duplicate names, tracks single/overlapping speakers per VAD turn, and supports fallback', async () => {
    expect(
      Array.from(
        resolveUniquePeerLabels([
          { peerId: 'p1', displayName: 'Alex' },
          { peerId: 'p2', displayName: 'Alex' },
          { peerId: 'p3', displayName: 'Bob' },
        ]).entries(),
      ),
    ).toEqual([
      ['p1', 'Alex'],
      ['p2', 'Alex (2)'],
      ['p3', 'Bob'],
    ]);

    const env = createAiManagerTestRoom();
    const config = loadConfig({
      NODE_ENV: 'test',
      MEDIASOUP_WORKERS: '1',
      GEMINI_API_KEY: 'live-key',
    });
    const pool = new WorkerPool(config, (async () => env.worker) as never);
    await pool.init();
    const store = new InMemoryRoomStore();
    const room = new RoomManager(config, pool, store);
    await room.init();

    await store.addPeer({ peerId: 'peer-a', displayName: 'Alice' });
    await store.addProducer({
      producerId: 'mic-a',
      peerId: 'peer-a',
      kind: 'audio',
      appData: { source: 'mic' },
    });
    await store.addPeer({ peerId: 'peer-b', displayName: 'Bob' });
    await store.addProducer({
      producerId: 'mic-b',
      peerId: 'peer-b',
      kind: 'audio',
      appData: { source: 'mic' },
    });

    const geminiMock = createRecordingGeminiFactory();
    const manager = new AiAgentManager({
      config,
      roomManager: room,
      greetingDelayMs: 0,
      geminiSessionFactoryFactory: () => geminiMock.factory,
      codecFactory: () => ({
        decodeOpusTo16k: vi.fn((payload: Buffer) => new Int16Array(512).fill(payload.readInt16BE(0))),
        encode48kFrame: vi.fn(() => Buffer.from([1, 2])),
        dispose: vi.fn(),
      }),
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
    });

    await manager.invite();
    geminiMock.emitTurnComplete(); // listening

    const active = (
      manager as unknown as {
        active: {
          bridge: AudioBridge;
          inputConsumers: Map<string, { ssrc?: number }>;
        };
      }
    ).active;
    const ssrcAlice = active.inputConsumers.get('mic-a')!.ssrc!;
    const ssrcBob = active.inputConsumers.get('mic-b')!.ssrc!;

    const sender = dgram.createSocket('udp4');
    const pAlice = new RtpPacketizer({ payloadType: 111, ssrc: ssrcAlice });
    const pBob = new RtpPacketizer({ payloadType: 111, ssrc: ssrcBob });
    const valBuf = (v: number) => {
      const b = Buffer.alloc(2);
      b.writeInt16BE(v, 0);
      return b;
    };

    // Window 1: Bob speaks loudly while Alice is silent
    sender.send(pAlice.createPacket(valBuf(0)), active.bridge.inboundPort, '127.0.0.1');
    sender.send(pBob.createPacket(valBuf(4500)), active.bridge.inboundPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 40));

    await vi.waitFor(() => {
      expect(manager.getLastSpeakerSummary()).toEqual({
        peerId: 'peer-b',
        label: 'Bob',
      });
    });

    // Window 2: Overlapping speakers (Alice louder 9000, Bob 3500 -> >=35% of Alice, Alice primary even within 1.5s window)
    sender.send(pAlice.createPacket(valBuf(9000)), active.bridge.inboundPort, '127.0.0.1');
    sender.send(pBob.createPacket(valBuf(3500)), active.bridge.inboundPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 40));

    await vi.waitFor(() => {
      expect(manager.getLastSpeakerSummary()).toEqual({
        peerId: 'peer-a',
        label: 'Alice, Bob (primary: Alice)',
      });
    });

    // Fallback: When rolling window has no mapped SSRC energy, falls back to RoomManager's speaker:active peer ('peer-b')
    await new Promise((r) => setTimeout(r, 40));
    (
      manager as unknown as { active: { recentSpeakerSamples: unknown[] } }
    ).active.recentSpeakerSamples.length = 0;
    room.emit('speaker:active', 'peer-b', null);
    const pUnknown = new RtpPacketizer({ payloadType: 111, ssrc: 0x99999999 });
    sender.send(pUnknown.createPacket(valBuf(3000)), active.bridge.inboundPort, '127.0.0.1');

    await vi.waitFor(() => {
      expect(manager.getLastSpeakerSummary()).toEqual({
        peerId: 'peer-b',
        label: 'Bob',
      });
    });

    sender.close();
    await manager.remove();
    await room.close();
    await pool.close();
  });
});

describe('REQ-6: Speaker-aware & camera-aware Gemini Live prompting and turn context', () => {
  it('REQ-6: GeminiLiveAgent systemInstruction covers labelled multi-video grid, speaker name recognition, and strict camera-off rules; injects context on greeting and speechEnd', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const geminiMock = createRecordingGeminiFactory();

    const agent = new GeminiLiveAgent(config, geminiMock.factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });
    await agent.connect();

    const sys = geminiMock.getParams().config.systemInstruction;
    expect(sys).toMatch(/en-IN/i);
    expect(sys).toMatch(/English/i);
    expect(sys).toMatch(/never.*Spanish/i);
    expect(sys).toMatch(/label|tile/i);
    expect(sys).toMatch(/speaker/i);
    expect(sys).toMatch(/camera.*off|turned.*off/i);

    agent.sendGreeting('[Meeting context] Participants in call: Alice (camera ON), Bob (camera OFF).');
    const greetingCall = geminiMock.sentClientContents[0] as {
      turns: Array<{ parts: Array<{ text: string }> }>;
      turnComplete: boolean;
    };
    const greetingText = greetingCall.turns[0].parts[0].text;
    expect(greetingText).toContain('Alice (camera ON)');
    expect(greetingText).toContain('Bob (camera OFF)');
    expect(greetingText).toMatch(/en-IN/i);

    geminiMock.emitTurnComplete();

    // Stream audio & send context update directly without manual activityStart/activityEnd
    const turnCtx = '[Meeting context] Speaker: Bob | Visible video: Alice | Camera off: Bob';
    agent.sendAudio16k(new Int16Array([100, -100]));
    agent.sendContextUpdate(turnCtx);

    expect(geminiMock.sentRealtimeInputs.some((i) => 'audio' in (i as object))).toBe(true);
    expect(geminiMock.sentRealtimeInputs.some((i) => 'text' in (i as object))).toBe(false);
    expect(geminiMock.sentClientContents.at(-1)).toEqual({
      turns: [{ role: 'user', parts: [{ text: turnCtx }] }],
      turnComplete: false,
    });
  });

  it('REQ-6: AiAgentManager passes participant roster in greeting and per-turn speaker + visible/off camera context before activityEnd', async () => {
    const env = createAiManagerTestRoom();
    const config = loadConfig({
      NODE_ENV: 'test',
      MEDIASOUP_WORKERS: '1',
      GEMINI_API_KEY: 'live-key',
    });
    const pool = new WorkerPool(config, (async () => env.worker) as never);
    await pool.init();
    const store = new InMemoryRoomStore();
    const room = new RoomManager(config, pool, store);
    await room.init();

    await store.addPeer({ peerId: 'peer-a', displayName: 'Alice' });
    await store.addProducer({
      producerId: 'mic-a',
      peerId: 'peer-a',
      kind: 'audio',
      appData: { source: 'mic' },
    });
    await store.addProducer({
      producerId: 'vid-a',
      peerId: 'peer-a',
      kind: 'video',
      appData: { source: 'webcam' },
      paused: false,
    });
    await store.addPeer({ peerId: 'peer-b', displayName: 'Bob' });
    await store.addProducer({
      producerId: 'mic-b',
      peerId: 'peer-b',
      kind: 'audio',
      appData: { source: 'mic' },
    });

    const geminiMock = createRecordingGeminiFactory();
    const manager = new AiAgentManager({
      config,
      roomManager: room,
      greetingDelayMs: 0,
      videoCompositeIntervalMs: 25,
      geminiSessionFactoryFactory: () => geminiMock.factory,
      codecFactory: () => ({
        decodeOpusTo16k: vi.fn((payload: Buffer) => new Int16Array(512).fill(payload.readInt16BE(0))),
        encode48kFrame: vi.fn(() => Buffer.from([1, 2])),
        dispose: vi.fn(),
      }),
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
    });

    await manager.invite();

    // Greeting includes Alice (camera ON) and Bob (camera OFF)
    const greetingCall = geminiMock.sentClientContents[0] as {
      turns: Array<{ parts: Array<{ text: string }> }>;
    };
    const greetingText = greetingCall.turns[0].parts[0].text;
    expect(greetingText).toContain('Alice (camera ON)');
    expect(greetingText).toContain('Bob (camera OFF)');

    geminiMock.emitTurnComplete(); // listening

    // Alice sends webcam video frame; Bob has no camera
    const aliceRed = makeSolidJpegBase64(160, 90, 230, 20, 20);
    manager.handleVideoFrame({
      peerId: 'peer-a',
      jpegBase64: aliceRed,
      source: 'webcam',
      width: 160,
      height: 90,
      timestamp: Date.now(),
    });

    await vi.waitFor(() => {
      expect(geminiMock.sentRealtimeInputs.some((i) => 'video' in i)).toBe(true);
    });

    // Bob speaks while Alice is silent
    const active = (
      manager as unknown as {
        active: {
          bridge: AudioBridge;
          inputConsumers: Map<string, { ssrc?: number }>;
        };
      }
    ).active;
    const ssrcAlice = active.inputConsumers.get('mic-a')!.ssrc!;
    const ssrcBob = active.inputConsumers.get('mic-b')!.ssrc!;

    const sender = dgram.createSocket('udp4');
    const pAlice = new RtpPacketizer({ payloadType: 111, ssrc: ssrcAlice });
    const pBob = new RtpPacketizer({ payloadType: 111, ssrc: ssrcBob });
    const valBuf = (v: number) => {
      const b = Buffer.alloc(2);
      b.writeInt16BE(v, 0);
      return b;
    };

    sender.send(pAlice.createPacket(valBuf(0)), active.bridge.inboundPort, '127.0.0.1');
    sender.send(pBob.createPacket(valBuf(4500)), active.bridge.inboundPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 40));

    await vi.waitFor(() => {
      expect(manager.getLastSpeakerSummary()).toEqual({
        peerId: 'peer-b',
        label: 'Bob',
      });
    });
    // Pure realtimeInput while listening: only the initial greeting uses sendClientContent
    expect(geminiMock.sentClientContents).toHaveLength(1);
    expect(geminiMock.sentRealtimeInputs.some((i) => 'audio' in (i as object))).toBe(true);

    sender.close();
    await manager.remove();
    await room.close();
    await pool.close();
  });
});

describe('REQ-7: Entrypoint wiring between SignalingServer and AiAgentManager', () => {
  it('REQ-7: backend/src/index.ts wires RoomRegistry into SignalingServer and SignalingServer forwards media lifecycle to per-room AiAgentManager', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const indexSrc = await fs.readFile(path.resolve(testDir, '../src/index.ts'), 'utf8');
    const signalingSrc = await fs.readFile(
      path.resolve(testDir, '../src/signaling/SignalingServer.ts'),
      'utf8',
    );

    expect(indexSrc).toContain('new RoomRegistry(');
    expect(indexSrc).toContain('roomRegistry,');
    expect(signalingSrc).toContain('room.aiAgentManager.handleVideoFrame(frame)');
    expect(signalingSrc).toContain('room.aiAgentManager.handleProducerPaused(peerId, producerId)');
    expect(signalingSrc).toContain('room.aiAgentManager.handleProducerResumed(peerId, producerId)');
    expect(signalingSrc).toContain('room.aiAgentManager.handleProducerClosed(');
    expect(signalingSrc).toContain('room.aiAgentManager.handlePeerLeft(peerId)');
  });
});





