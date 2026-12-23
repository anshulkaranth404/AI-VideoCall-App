import { describe, expect, it, vi } from 'vitest';
import { ConfigValidationError, loadConfig } from '../src/config/env.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import type { ITranscriber } from '../src/transcription/GeminiFlashTranscriber.js';
import {
  encodePcm16kWav,
  GeminiFlashTranscriber,
} from '../src/transcription/GeminiFlashTranscriber.js';
import { RoomTranscriptionService } from '../src/transcription/RoomTranscriptionService.js';
import { VadUtteranceSegmenter } from '../src/transcription/VadUtteranceSegmenter.js';

describe('ALWAYS-ON-TRANSCRIPTION: REQ-1 config fields', () => {
  it('REQ-1: loads default transcription configuration', () => {
    const config = loadConfig({});

    expect(config.TRANSCRIPTION_ENABLED).toBe(true);
    expect(config.GEMINI_TRANSCRIPTION_MODEL).toBe('gemini-3.5-flash');
    expect(config.TRANSCRIPTION_VAD_RMS_THRESHOLD).toBe(150);
    expect(config.TRANSCRIPTION_SILENCE_HANGOVER_MS).toBe(900);
    expect(config.TRANSCRIPTION_MAX_UTTERANCE_MS).toBe(15000);
    expect(config.TRANSCRIPTION_MIN_UTTERANCE_MS).toBe(400);
  });

  it('REQ-1: parses overrides and validates bounds', () => {
    const custom = loadConfig({
      TRANSCRIPTION_ENABLED: 'false',
      GEMINI_TRANSCRIPTION_MODEL: 'gemini-3.5-flash-lite',
      TRANSCRIPTION_VAD_RMS_THRESHOLD: '220',
      TRANSCRIPTION_SILENCE_HANGOVER_MS: '1200',
      TRANSCRIPTION_MAX_UTTERANCE_MS: '20000',
      TRANSCRIPTION_MIN_UTTERANCE_MS: '500',
    });

    expect(custom.TRANSCRIPTION_ENABLED).toBe(false);
    expect(custom.GEMINI_TRANSCRIPTION_MODEL).toBe('gemini-3.5-flash-lite');
    expect(custom.TRANSCRIPTION_VAD_RMS_THRESHOLD).toBe(220);
    expect(custom.TRANSCRIPTION_SILENCE_HANGOVER_MS).toBe(1200);
    expect(custom.TRANSCRIPTION_MAX_UTTERANCE_MS).toBe(20000);
    expect(custom.TRANSCRIPTION_MIN_UTTERANCE_MS).toBe(500);

    expect(() => loadConfig({ TRANSCRIPTION_VAD_RMS_THRESHOLD: '0' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ TRANSCRIPTION_MAX_UTTERANCE_MS: '500', TRANSCRIPTION_MIN_UTTERANCE_MS: '1000' })).toThrow(
      ConfigValidationError,
    );
  });
});

function makePcmFrame(amplitude: number, samples = 320): Int16Array {
  const buf = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    buf[i] = i % 2 === 0 ? amplitude : -amplitude;
  }
  return buf;
}

describe('ALWAYS-ON-TRANSCRIPTION: REQ-3 VadUtteranceSegmenter', () => {
  it('REQ-3: captures pre-roll, detects speech onset, and finalizes after silence hangover', () => {
    const seg = new VadUtteranceSegmenter({
      sampleRate: 16000,
      rmsThreshold: 150,
      silenceHangoverMs: 60,
      maxUtteranceMs: 5000,
      minUtteranceMs: 40,
      preRollMs: 40,
    });

    // 3 quiet pre-roll frames (20ms each, amp 20) -> only last 2 (40ms) kept in pre-roll
    expect(seg.pushFrame(1001, makePcmFrame(20), 1000)).toEqual([]);
    expect(seg.pushFrame(1001, makePcmFrame(20), 1020)).toEqual([]);
    expect(seg.pushFrame(1001, makePcmFrame(20), 1040)).toEqual([]);

    // 3 speech frames (60ms total, amp 500)
    expect(seg.pushFrame(1001, makePcmFrame(500), 1060)).toEqual([]);
    expect(seg.pushFrame(1001, makePcmFrame(500), 1080)).toEqual([]);
    expect(seg.pushFrame(1001, makePcmFrame(500), 1100)).toEqual([]);

    // 2 silent frames (40ms < 60ms hangover) -> still open
    expect(seg.pushFrame(1001, makePcmFrame(10), 1120)).toEqual([]);
    expect(seg.pushFrame(1001, makePcmFrame(10), 1140)).toEqual([]);

    // 3rd silent frame reaches 60ms hangover -> emits utterance
    const out = seg.pushFrame(1001, makePcmFrame(10), 1160);
    expect(out).toHaveLength(1);
    expect(out[0].ssrc).toBe(1001);
    // 2 pre-roll + 3 speech + 3 hangover = 8 frames * 320 samples = 2560 samples
    expect(out[0].pcm16k.length).toBe(8 * 320);
    expect(out[0].startedAtMs).toBe(1020);
    expect(out[0].endedAtMs).toBe(1160);
  });

  it('REQ-3: drops short bursts below minUtteranceMs and splits at maxUtteranceMs', () => {
    const seg = new VadUtteranceSegmenter({
      sampleRate: 16000,
      rmsThreshold: 150,
      silenceHangoverMs: 40,
      maxUtteranceMs: 100,
      minUtteranceMs: 60,
      preRollMs: 0,
    });

    // 1 speech frame (20ms < 60ms min) followed by hangover -> dropped
    expect(seg.pushFrame(2001, makePcmFrame(500), 2000)).toEqual([]);
    expect(seg.pushFrame(2001, makePcmFrame(0), 2020)).toEqual([]);
    expect(seg.pushFrame(2001, makePcmFrame(0), 2040)).toEqual([]);

    // Continuous speech >= 100ms -> splits at maxUtteranceMs
    const results = [];
    for (let t = 3000; t <= 3120; t += 20) {
      results.push(...seg.pushFrame(2001, makePcmFrame(500), t));
    }
    expect(results).toHaveLength(1);
    expect(results[0].pcm16k.length).toBe(5 * 320); // 100ms @ 16kHz
  });

  it('REQ-3: isolates concurrent SSRCs and supports flushAll', () => {
    const seg = new VadUtteranceSegmenter({
      sampleRate: 16000,
      rmsThreshold: 150,
      silenceHangoverMs: 200,
      maxUtteranceMs: 5000,
      minUtteranceMs: 40,
      preRollMs: 0,
    });

    seg.pushFrame(111, makePcmFrame(400), 5000);
    seg.pushFrame(222, makePcmFrame(600), 5010);
    seg.pushFrame(111, makePcmFrame(400), 5020);
    seg.pushFrame(222, makePcmFrame(600), 5030);

    const flushed = seg.flushAll(5040);
    expect(flushed).toHaveLength(2);
    expect(flushed.map((u) => u.ssrc).sort()).toEqual([111, 222]);
  });
});

describe('ALWAYS-ON-TRANSCRIPTION: REQ-4 WAV encoding & GeminiFlashTranscriber', () => {
  it('REQ-4: encodes 16 kHz mono 16-bit PCM into a valid RIFF/WAVE buffer', () => {
    const pcm = new Int16Array([0, 1000, -1000, 32767]);
    const wav = encodePcm16kWav(pcm);

    expect(wav.length).toBe(44 + pcm.length * 2);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.length * 2);
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.toString('ascii', 12, 16)).toBe('fmt ');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // Mono
    expect(wav.readUInt32LE(24)).toBe(16000); // Sample rate
    expect(wav.readUInt16LE(34)).toBe(16); // Bits per sample
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(pcm.length * 2);
    expect(wav.readInt16LE(44)).toBe(0);
    expect(wav.readInt16LE(46)).toBe(1000);
    expect(wav.readInt16LE(48)).toBe(-1000);
    expect(wav.readInt16LE(50)).toBe(32767);
  });

  it('REQ-4: calls generateContent with audio/wav inlineData and trims response', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: '  Hello team, let us begin.  ',
    });
    const transcriber = new GeminiFlashTranscriber({
      apiKey: 'test-key',
      model: 'gemini-3.5-flash',
      languageCode: 'en-IN',
      client: { models: { generateContent } },
    });

    const wav = encodePcm16kWav(new Int16Array([100, -100]));
    const result = await transcriber.transcribe(wav);

    expect(result).toBe('Hello team, let us begin.');
    expect(generateContent).toHaveBeenCalledTimes(1);
    const callArg = generateContent.mock.calls[0][0];
    expect(callArg.model).toBe('gemini-3.5-flash');
    expect(callArg.contents[0].parts[0].inlineData).toEqual({
      mimeType: 'audio/wav',
      data: wav.toString('base64'),
    });
  });
});

function createMockOpusCodec(): IOpusCodec {
  return {
    decodeTo16k: () => new Int16Array(320),
    encode48kFrame: () => Buffer.from([1, 2, 3]),
    dispose: vi.fn(),
  };
}

function createMockRoomManager(peers: Array<{ peerId: string; displayName: string }>, producers: Array<{ producerId: string; peerId: string; kind: 'audio' | 'video' }> = []) {
  const createdConsumers: Array<{ id: string; closed: boolean; close: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }> = [];
  const transport = {
    id: 'plain-tap-1',
    closed: false,
    connect: vi.fn().mockResolvedValue(undefined),
    consume: vi.fn().mockImplementation(async ({ producerId }: { producerId: string }) => {
      const consumer = {
        id: `consumer-${producerId}`,
        closed: false,
        rtpParameters: { codecs: [{ payloadType: 111 }], encodings: [{ ssrc: 5001 }] },
        close: vi.fn(() => {
          consumer.closed = true;
        }),
        on: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
      };
      createdConsumers.push(consumer);
      return consumer;
    }),
    close: vi.fn(() => {
      transport.closed = true;
    }),
  };
  const router = {
    rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus' }] },
    createPlainTransport: vi.fn().mockResolvedValue(transport),
  };

  let currentPeers = peers.map((p) => ({ ...p, joinedAt: 1000 }));
  let currentProducers = producers.map((p) => ({
    ...p,
    source: p.kind === 'audio' ? ('mic' as const) : ('webcam' as const),
    paused: false,
  }));

  const roomManager = {
    getRouter: vi.fn().mockResolvedValue(router),
    store: {
      listPeers: vi.fn(async () => currentPeers),
      listProducers: vi.fn(async () => currentProducers),
      getProducer: vi.fn(async (id: string) => currentProducers.find((p) => p.producerId === id) ?? null),
    },
    _setPeers: (next: Array<{ peerId: string; displayName: string }>) => {
      currentPeers = next.map((p) => ({ ...p, joinedAt: 1000 }));
    },
    _setProducers: (next: Array<{ producerId: string; peerId: string; kind: 'audio' | 'video' }>) => {
      currentProducers = next.map((p) => ({
        ...p,
        source: p.kind === 'audio' ? ('mic' as const) : ('webcam' as const),
        paused: false,
      }));
    },
    _transport: transport,
    _router: router,
    _consumers: createdConsumers,
  };

  return roomManager;
}

describe('ALWAYS-ON-TRANSCRIPTION: REQ-2,5,6,7,8 RoomTranscriptionService', () => {
  it('REQ-2: is a no-op when TRANSCRIPTION_ENABLED=false or GEMINI_API_KEY is missing', async () => {
    const rm1 = createMockRoomManager([{ peerId: 'p1', displayName: 'Alice' }]);
    const sm1 = { addTranscriptEntry: vi.fn() };
    const disabledSvc = new RoomTranscriptionService({
      roomId: 'room-1',
      config: loadConfig({ TRANSCRIPTION_ENABLED: 'false', GEMINI_API_KEY: 'k' }),
      roomManager: rm1 as never,
      sessionManager: sm1 as never,
      codecFactory: createMockOpusCodec,
    });
    await disabledSvc.start();
    expect(rm1._router.createPlainTransport).not.toHaveBeenCalled();

    const rm2 = createMockRoomManager([{ peerId: 'p1', displayName: 'Alice' }]);
    const noKeySvc = new RoomTranscriptionService({
      roomId: 'room-1',
      config: loadConfig({ TRANSCRIPTION_ENABLED: 'true' }),
      roomManager: rm2 as never,
      sessionManager: sm1 as never,
      codecFactory: createMockOpusCodec,
    });
    await noKeySvc.start();
    expect(rm2._router.createPlainTransport).not.toHaveBeenCalled();
  });

  it('REQ-2, REQ-5, REQ-8: subscribes to human audio, transcribes utterances, and attributes speaker', async () => {
    const rm = createMockRoomManager(
      [
        { peerId: 'p1', displayName: 'Alice' },
        { peerId: 'p2', displayName: 'Bob' },
      ],
      [
        { producerId: 'prod-p1', peerId: 'p1', kind: 'audio' },
        { producerId: 'prod-ai', peerId: 'ai-agent', kind: 'audio' },
      ],
    );
    const addTranscriptEntry = vi.fn().mockResolvedValue(undefined);
    const transcriber: ITranscriber = {
      transcribe: vi
        .fn()
        .mockResolvedValueOnce('Hello from Alice')
        .mockResolvedValueOnce('   '), // whitespace should be ignored
    };

    const svc = new RoomTranscriptionService({
      roomId: 'room-abc',
      config: loadConfig({
        GEMINI_API_KEY: 'test-key',
        TRANSCRIPTION_VAD_RMS_THRESHOLD: '150',
        TRANSCRIPTION_SILENCE_HANGOVER_MS: '100',
        TRANSCRIPTION_MIN_UTTERANCE_MS: '100',
      }),
      roomManager: rm as never,
      sessionManager: { addTranscriptEntry } as never,
      transcriber,
      codecFactory: createMockOpusCodec,
    });

    await svc.start();
    expect(rm._router.createPlainTransport).toHaveBeenCalledTimes(1);
    expect(rm._transport.consume).toHaveBeenCalledTimes(1); // ai-agent skipped

    // Feed SSRC 5001 (mapped to prod-p1 / Alice): 5 speech frames (100ms) + 100ms hangover
    for (let t = 1000; t < 1100; t += 20) {
      svc.ingestPcmFrameForTest(5001, makePcmFrame(500), t);
    }
    svc.ingestPcmFrameForTest(5001, makePcmFrame(0), 1100);
    svc.ingestPcmFrameForTest(5001, makePcmFrame(0), 1200);

    // Second utterance returns whitespace -> should not emit
    for (let t = 2000; t < 2100; t += 20) {
      svc.ingestPcmFrameForTest(5001, makePcmFrame(500), t);
    }
    svc.ingestPcmFrameForTest(5001, makePcmFrame(0), 2100);
    svc.ingestPcmFrameForTest(5001, makePcmFrame(0), 2200);

    await svc.waitForIdleForTest();

    expect(transcriber.transcribe).toHaveBeenCalledTimes(2);
    expect(addTranscriptEntry).toHaveBeenCalledTimes(1);
    expect(addTranscriptEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        speaker: 'Alice',
        role: 'user',
        text: 'Hello from Alice',
        final: true,
      }),
      'room-abc',
    );

    await svc.close();
  });

  it('REQ-6: flushes active utterance on setPaused(true) and suppresses transcription while paused', async () => {
    const rm = createMockRoomManager(
      [{ peerId: 'p1', displayName: 'Alice' }],
      [{ producerId: 'prod-p1', peerId: 'p1', kind: 'audio' }],
    );
    const addTranscriptEntry = vi.fn().mockResolvedValue(undefined);
    const transcriber: ITranscriber = {
      transcribe: vi.fn().mockResolvedValue('Before AI joined'),
    };

    const svc = new RoomTranscriptionService({
      roomId: 'room-abc',
      config: loadConfig({
        GEMINI_API_KEY: 'test-key',
        TRANSCRIPTION_VAD_RMS_THRESHOLD: '150',
        TRANSCRIPTION_SILENCE_HANGOVER_MS: '500',
        TRANSCRIPTION_MIN_UTTERANCE_MS: '100',
      }),
      roomManager: rm as never,
      sessionManager: { addTranscriptEntry } as never,
      transcriber,
      codecFactory: createMockOpusCodec,
    });

    await svc.start();

    // Start speaking (100ms), then AI joins -> setPaused(true) flushes active utterance
    for (let t = 1000; t < 1100; t += 20) {
      svc.ingestPcmFrameForTest(5001, makePcmFrame(500), t);
    }
    await svc.setPaused(true);
    await svc.waitForIdleForTest();
    expect(addTranscriptEntry).toHaveBeenCalledTimes(1);

    // While paused, speech is ignored
    svc.ingestPcmFrameForTest(5001, makePcmFrame(500), 2000);
    svc.ingestPcmFrameForTest(5001, makePcmFrame(500), 2020);
    await svc.setPaused(false);
    await svc.waitForIdleForTest();
    expect(transcriber.transcribe).toHaveBeenCalledTimes(1);

    await svc.close();
  });

  it('REQ-7: flushes utterance on producer close and survives transcriber errors', async () => {
    const rm = createMockRoomManager(
      [{ peerId: 'p1', displayName: 'Alice' }],
      [{ producerId: 'prod-p1', peerId: 'p1', kind: 'audio' }],
    );
    const addTranscriptEntry = vi.fn().mockResolvedValue(undefined);
    const transcriber: ITranscriber = {
      transcribe: vi
        .fn()
        .mockRejectedValueOnce(new Error('transient 503'))
        .mockResolvedValueOnce('Recovered on close'),
    };

    const svc = new RoomTranscriptionService({
      roomId: 'room-abc',
      config: loadConfig({
        GEMINI_API_KEY: 'test-key',
        TRANSCRIPTION_VAD_RMS_THRESHOLD: '150',
        TRANSCRIPTION_SILENCE_HANGOVER_MS: '100',
        TRANSCRIPTION_MIN_UTTERANCE_MS: '100',
      }),
      roomManager: rm as never,
      sessionManager: { addTranscriptEntry } as never,
      transcriber,
      codecFactory: createMockOpusCodec,
    });

    await svc.start();

    // First utterance errors -> should not throw or break service
    for (let t = 1000; t < 1100; t += 20) {
      svc.ingestPcmFrameForTest(5001, makePcmFrame(500), t);
    }
    svc.ingestPcmFrameForTest(5001, makePcmFrame(0), 1100);
    svc.ingestPcmFrameForTest(5001, makePcmFrame(0), 1200);
    await svc.waitForIdleForTest();
    expect(addTranscriptEntry).toHaveBeenCalledTimes(0);

    // Second utterance interrupted by producer close (peer already removed from store)
    for (let t = 2000; t < 2100; t += 20) {
      svc.ingestPcmFrameForTest(5001, makePcmFrame(500), t);
    }
    rm._setPeers([]);
    await svc.handleProducerClosed('prod-p1');
    await svc.waitForIdleForTest();

    expect(addTranscriptEntry).toHaveBeenCalledTimes(1);
    expect(addTranscriptEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        speaker: 'Alice',
        text: 'Recovered on close',
      }),
      'room-abc',
    );
    expect(rm._consumers[0].close).toHaveBeenCalled();

    await svc.close();
  });

  it('REQ-6, REQ-7: RoomRegistry attaches RoomTranscriptionService, pauses on AI active, resumes on absent, and closes on destroyRoom', async () => {
    const rm = createMockRoomManager([{ peerId: 'p1', displayName: 'Alice' }]);
    const sm = {
      addTranscriptEntry: vi.fn().mockResolvedValue(undefined),
      finalizeActiveSession: vi.fn().mockResolvedValue(undefined),
    };
    let capturedCallbacks: { onStateChange: (s: 'absent' | 'listening' | 'error') => void } | null = null;

    const registry = new RoomRegistry({
      config: loadConfig({ GEMINI_API_KEY: 'test-key' }),
      workerPool: { getWorker: vi.fn() } as never,
      sessionManager: sm as never,
      roomManagerFactory: () =>
        ({
          ...rm,
          init: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          on: vi.fn(),
          off: vi.fn(),
        }) as never,
      aiAgentManagerFactory: (params) => {
        capturedCallbacks = params.callbacks;
        return {
          handleRoomEmpty: vi.fn().mockResolvedValue(undefined),
          isActiveOrConnecting: () => false,
        } as never;
      },
    });

    const room = await registry.getOrCreateRoom('room-wired');
    expect(room.transcriptionService).toBeDefined();
    const setPausedSpy = vi.spyOn(room.transcriptionService!, 'setPaused');
    const closeSpy = vi.spyOn(room.transcriptionService!, 'close');

    capturedCallbacks!.onStateChange('listening');
    expect(setPausedSpy).toHaveBeenCalledWith(true);

    capturedCallbacks!.onStateChange('absent');
    expect(setPausedSpy).toHaveBeenCalledWith(false);

    await registry.destroyRoom('room-wired');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
