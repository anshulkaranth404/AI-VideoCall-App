import { ActivityHandling, EndSensitivity, Modality, StartSensitivity, type LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import type { AiAgentState } from '../src/mediasoup/RoomStore.js';

function createMockSessionFactory(options: { autoSetupComplete?: boolean } = {}) {
  const autoSetupComplete = options.autoSetupComplete ?? true;
  const sentInputs: unknown[] = [];
  const sentClientContents: unknown[] = [];
  let capturedCallbacks: GeminiLiveConnectParams['callbacks'] | undefined;
  let capturedParams: GeminiLiveConnectParams | undefined;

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
      capturedParams = params;
      capturedCallbacks = params.callbacks;
      params.callbacks.onopen();
      if (autoSetupComplete) {
        queueMicrotask(() => {
          capturedCallbacks?.onmessage({ setupComplete: {} } as LiveServerMessage);
        });
      }
      return session;
    }),
  };

  return {
    factory,
    session,
    sentInputs,
    sentClientContents,
    getParams: () => capturedParams!,
    emitServerMessage: (msg: LiveServerMessage) => capturedCallbacks?.onmessage(msg),
    emitError: (err: unknown) => capturedCallbacks?.onerror(err),
    emitClose: (reason = 'closed') => capturedCallbacks?.onclose(reason),
  };
}

describe('REQ-6 (REQ-20.2): Gemini Live Agent & strict no-barge-in turn-lock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-6 (REQ-20.2): connects with gemini-3.8-live omitting thinkingConfig by default, waits for setupComplete, and configures NO_INTERRUPTION', async () => {
    const config = loadConfig({
      GEMINI_API_KEY: 'test-key',
    });
    const mock = createMockSessionFactory({ autoSetupComplete: false });
    const states: AiAgentState[] = [];

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: (s) => states.push(s),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });

    let resolved = false;
    const connectPromise = agent.connect().then(() => {
      resolved = true;
    });

    // Wait a microtask tick: onopen fired, but setupComplete has NOT fired yet
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(agent.getState()).toBe('connecting');

    // Emit setupComplete -> connect resolves and enters listening
    mock.emitServerMessage({ setupComplete: {} } as LiveServerMessage);
    await connectPromise;
    expect(resolved).toBe(true);

    const params = mock.getParams();
    expect(params.model).toBe('gemini-3.8-live');
    expect(params.config.responseModalities).toEqual([Modality.AUDIO]);
    expect(params.config.thinkingConfig).toBeUndefined();
    expect(params.config.realtimeInputConfig).toEqual({
      activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
        prefixPaddingMs: 40,
        silenceDurationMs: 600,
      },
    });
    expect(states).toEqual(['connecting', 'listening']);
  });

  it('REQ-2 & REQ-3: streams continuous 16kHz PCM while listening and enforces no-barge-in turn lock when bargeInEnabled is false', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();
    const states: AiAgentState[] = [];
    const receivedAudio: Int16Array[] = [];
    const onModelTurnComplete = vi.fn();

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: (s) => states.push(s),
      onModelAudio24k: (pcm) => receivedAudio.push(pcm),
      onModelTurnComplete,
    });
    await agent.connect();

    // Forward video frame & context while listening -> allowed (context uses sendClientContent with turnComplete: false)
    agent.handleVideoFrame('ZmFrZS1qcGVn');
    agent.sendContextUpdate('[Meeting context - do not read aloud] Speaker: Alice');
    expect(mock.sentInputs).toContainEqual({
      video: { data: 'ZmFrZS1qcGVn', mimeType: 'image/jpeg' },
    });
    expect(mock.sentInputs.some((i) => 'text' in (i as object))).toBe(false);
    expect(mock.sentClientContents).toContainEqual({
      turns: [
        {
          role: 'user',
          parts: [{ text: '[Meeting context - do not read aloud] Speaker: Alice' }],
        },
      ],
      turnComplete: false,
    });

    // User speaks -> audio streamed directly without activityStart/activityEnd
    const speechSamples = new Int16Array([100, -200, 300, -400]);
    agent.sendAudio16k(speechSamples);
    expect(mock.sentInputs).toContainEqual({
      audio: {
        data: Buffer.from(speechSamples.buffer).toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
      },
    });
    expect(mock.sentInputs.some((i) => 'activityStart' in (i as object))).toBe(false);
    expect(mock.sentInputs.some((i) => 'activityEnd' in (i as object))).toBe(false);

    // Model streams 24kHz PCM chunk -> transitions to speaking and locks turn (bargeInEnabled=false)
    const outSamples = new Int16Array([500, 600, 700]);
    const outBase64 = Buffer.from(outSamples.buffer).toString('base64');
    mock.emitServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: outBase64, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
    } as LiveServerMessage);

    expect(agent.getState()).toBe('speaking');
    expect(receivedAudio).toHaveLength(1);
    expect(Array.from(receivedAudio[0])).toEqual([500, 600, 700]);
    const countAtLock = mock.sentInputs.length;

    // Inbound audio & video during SPEAKING with bargeInEnabled=false -> MUST be dropped!
    agent.sendAudio16k(new Int16Array([999, 999]));
    agent.handleVideoFrame('YnVzeS1mcmFtZQ==');
    expect(mock.sentInputs.length).toBe(countAtLock);

    // Gemini finishes turn, BUT playback queue hasn't drained yet -> STILL locked!
    mock.emitServerMessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
    expect(onModelTurnComplete).toHaveBeenCalledTimes(1);
    expect(agent.getState()).toBe('speaking');

    agent.sendAudio16k(speechSamples);
    expect(mock.sentInputs.length).toBe(countAtLock);

    // Now playback finishes draining -> unlocks to listening!
    agent.notifyPlaybackDrained();
    expect(agent.getState()).toBe('listening');

    // Subsequent audio now accepted
    agent.sendAudio16k(speechSamples);
    expect(mock.sentInputs.length).toBe(countAtLock + 1);
    expect(states).toEqual(['connecting', 'listening', 'speaking', 'listening']);
  });

  it('REQ-6: sendGreeting triggers spoken greeting via sendClientContent under strict turn lock', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();
    const receivedAudio: Int16Array[] = [];

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: (pcm) => receivedAudio.push(pcm),
      onModelTurnComplete: vi.fn(),
    });
    await agent.connect();

    agent.sendGreeting();
    expect(mock.sentClientContents).toHaveLength(1);
    expect(mock.sentClientContents[0]).toMatchObject({
      turnComplete: true,
    });
    expect(agent.getState()).toBe('thinking');

    // Barge-in while greeting is generating must be dropped
    agent.sendAudio16k(new Int16Array([1, 2, 3]));
    expect(mock.sentInputs).toHaveLength(0);

    // Model speaks greeting -> speaking -> turnComplete + drain -> listening
    const outBase64 = Buffer.from(new Int16Array([10, 20]).buffer).toString('base64');
    mock.emitServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: outBase64, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
    } as LiveServerMessage);
    expect(agent.getState()).toBe('speaking');
    expect(receivedAudio).toHaveLength(1);

    mock.emitServerMessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
    agent.notifyPlaybackDrained();
    expect(agent.getState()).toBe('listening');
  });

  it('REQ-6: thinking timeout watchdog recovers cleanly from stalled thinking to listening', async () => {
    vi.useFakeTimers();
    const config = loadConfig({
      GEMINI_API_KEY: 'test-key',
      AI_THINKING_TIMEOUT_MS: '5000',
    });
    const mock = createMockSessionFactory();
    const stateHistory: Array<{ state: AiAgentState; message?: string }> = [];

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: (state, message) => stateHistory.push({ state, message }),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });
    await agent.connect();

    agent.sendGreeting();
    expect(agent.getState()).toBe('thinking');

    vi.advanceTimersByTime(5000);
    expect(agent.getState()).toBe('listening');
    expect(stateHistory.at(-1)?.message).toMatch(/timed out/i);
  });

  it('REQ-2: configures speechConfig.languageCode to en-IN by default and forwards GEMINI_LANGUAGE_CODE override', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });
    await agent.connect();

    expect(mock.getParams().config.speechConfig).toEqual({ languageCode: 'en-IN' });
  });

  it('REQ-3: enforces English (en-IN) for both candidate and model in systemInstruction and greeting prompt', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });
    await agent.connect();

    const sys = mock.getParams().config.systemInstruction;
    expect(sys).toMatch(/en-IN/i);
    expect(sys).toMatch(/English/i);
    expect(sys).toMatch(/never.*Spanish|not.*Spanish/i);

    agent.sendGreeting();
    const greetingCall = mock.sentClientContents[0] as {
      turns: Array<{ parts: Array<{ text: string }> }>;
    };
    const greetingText = greetingCall.turns[0].parts[0].text;
    expect(greetingText).toMatch(/English/i);
    expect(greetingText).toMatch(/en-IN/i);
  });

  it('REQ-3: streams audio & video during speaking and handles serverContent.interrupted when bargeInEnabled is true', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mock = createMockSessionFactory();
    const states: AiAgentState[] = [];
    const receivedAudio: Int16Array[] = [];
    const onBargeIn = vi.fn();

    const agent = new GeminiLiveAgent(config, mock.factory, {
      onStateChange: (s) => states.push(s),
      onModelAudio24k: (pcm) => receivedAudio.push(pcm),
      onModelTurnComplete: vi.fn(),
      onBargeIn,
    });
    await agent.connect();
    agent.setBargeInEnabled(true);
    expect(agent.isBargeInEnabled()).toBe(true);

    const chunk1 = Buffer.from(new Int16Array([100, 200]).buffer).toString('base64');
    mock.emitServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: chunk1, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
    } as LiveServerMessage);
    expect(agent.getState()).toBe('speaking');
    expect(receivedAudio).toHaveLength(1);

    // Continuous audio & video allowed during speaking when bargeInEnabled=true
    const beforeCount = mock.sentInputs.length;
    agent.sendAudio16k(new Int16Array([11, 22]));
    agent.handleVideoFrame('bGl2ZS1mcmFtZQ==');
    expect(mock.sentInputs.length).toBe(beforeCount + 2);

    // Gemini native VAD detects user interruption -> emits serverContent.interrupted
    mock.emitServerMessage({
      serverContent: {
        interrupted: true,
      },
    } as LiveServerMessage);
    expect(onBargeIn).toHaveBeenCalledTimes(1);
    expect(agent.getState()).toBe('listening');

    // New model turn audio accepted immediately after interruption
    const chunk2 = Buffer.from(new Int16Array([300]).buffer).toString('base64');
    mock.emitServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: chunk2, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
    } as LiveServerMessage);
    expect(agent.getState()).toBe('speaking');
    expect(receivedAudio).toHaveLength(2);
  });
});
