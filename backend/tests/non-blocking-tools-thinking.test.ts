import {
  Behavior,
  ThinkingLevel,
  type LiveServerMessage,
} from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { ConfigValidationError, loadConfig } from '../src/config/env.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';

function createMockSessionFactory() {
  let capturedParams: GeminiLiveConnectParams | undefined;
  let capturedCallbacks: GeminiLiveConnectParams['callbacks'] | undefined;

  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
    sendToolResponse: vi.fn(),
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
    session,
    getParams: () => capturedParams!,
    emitServerMessage: (msg: LiveServerMessage) => capturedCallbacks?.onmessage(msg),
  };
}

describe('Non-Blocking Tool Calls & Medium Thinking Level', () => {
  it('REQ-1: defaults GEMINI_THINKING_LEVEL to undefined, rejects invalid values, and passes thinkingConfig when configured', async () => {
    const defaultConfig = loadConfig({ GEMINI_API_KEY: 'test-key' });
    expect(defaultConfig.GEMINI_THINKING_LEVEL).toBeUndefined();

    expect(() =>
      loadConfig({ GEMINI_API_KEY: 'test-key', GEMINI_THINKING_LEVEL: 'EXTREME' }),
    ).toThrow(ConfigValidationError);

    const config = loadConfig({ GEMINI_API_KEY: 'test-key', GEMINI_THINKING_LEVEL: 'MEDIUM' });
    const { factory, getParams } = createMockSessionFactory();
    const agent = new GeminiLiveAgent(config, factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });

    await agent.connect();

    expect(getParams().config.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.MEDIUM,
    });
  });

  it('REQ-2: ToolRegistry sets Behavior.NON_BLOCKING by default and respects explicit behavior overrides', () => {
    const registry = new ToolRegistry();
    registry.registerModule({
      id: 'test-mod',
      name: 'Test Module',
      getTools: () => [
        {
          name: 'default_async_tool',
          displayName: 'Default Async Tool',
          description: 'Runs non-blocking by default',
          parametersJsonSchema: { type: 'object', properties: {} },
          source: 'builtin',
          execute: async () => ({ ok: true, data: {} }),
        },
        {
          name: 'explicit_blocking_tool',
          displayName: 'Explicit Blocking Tool',
          description: 'Explicitly blocking',
          parametersJsonSchema: { type: 'object', properties: {} },
          source: 'builtin',
          behavior: Behavior.BLOCKING,
          execute: async () => ({ ok: true, data: {} }),
        },
      ],
    });

    const decls = registry.getGeminiFunctionDeclarations();
    expect(decls).toHaveLength(2);
    expect(decls.find((d) => d.name === 'default_async_tool')?.behavior).toBe(
      Behavior.NON_BLOCKING,
    );
    expect(decls.find((d) => d.name === 'explicit_blocking_tool')?.behavior).toBe(
      Behavior.BLOCKING,
    );
  });

  it('REQ-3 & REQ-4: non-blocking tool calls do not lock the turn, allow audio/video and turnComplete unlock, and sendToolResponse without scheduling', async () => {
    let resolveTool!: (val: { ok: boolean; data?: unknown }) => void;
    const toolPromise = new Promise<{ ok: boolean; data?: unknown }>((resolve) => {
      resolveTool = resolve;
    });

    const registry = new ToolRegistry();
    registry.registerModule({
      id: 'slow-mod',
      name: 'Slow Module',
      getTools: () => [
        {
          name: 'slow_lookup',
          displayName: 'Slow Lookup',
          description: 'Takes a while in the background',
          parametersJsonSchema: { type: 'object', properties: {} },
          source: 'builtin',
          execute: () => toolPromise,
        },
      ],
    });

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const { factory, session, emitServerMessage } = createMockSessionFactory();
    const states: string[] = [];
    const toolStatuses: string[] = [];

    const agent = new GeminiLiveAgent(
      config,
      factory,
      {
        onStateChange: (state) => states.push(state),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
        onToolStatus: (ev) => toolStatuses.push(ev.status),
      },
      undefined,
      { toolRegistry: registry },
    );

    await agent.connect();
    expect(agent.getState()).toBe('listening');

    // Trigger non-blocking tool call while listening
    emitServerMessage({
      toolCall: {
        functionCalls: [{ id: 'call-nb-1', name: 'slow_lookup', args: {} }],
      },
    } as LiveServerMessage);

    // REQ-3: Should NOT lock turn or transition to 'thinking'
    expect(agent.getState()).toBe('listening');

    // REQ-3: Audio & video continue forwarding while tool is in flight
    agent.sendAudio16k(new Int16Array([120, -120]));
    agent.handleVideoFrame('ZmFrZQ==');
    expect(session.sendRealtimeInput).toHaveBeenCalledTimes(2);

    // REQ-3: Interim spoken filler + turnComplete + playbackDrained unlocks to listening even while tool is in flight
    const pcmChunk = Buffer.from(new Int16Array([10, 20]).buffer).toString('base64');
    emitServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: pcmChunk, mimeType: 'audio/pcm' } }],
        },
      },
    } as LiveServerMessage);
    expect(agent.getState()).toBe('speaking');

    emitServerMessage({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);
    agent.notifyPlaybackDrained();
    expect(agent.getState()).toBe('listening');

    // REQ-4: Resolve tool and verify sendToolResponse without scheduling
    resolveTool({ ok: true, data: { result: 'done' } });
    await vi.waitFor(() => {
      expect(session.sendToolResponse).toHaveBeenCalledTimes(1);
    });

    const sent = (session.sendToolResponse as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.functionResponses).toHaveLength(1);
    expect(sent.functionResponses[0]).toMatchObject({
      id: 'call-nb-1',
      name: 'slow_lookup',
      response: { output: { result: 'done' } },
    });
    expect(sent.functionResponses[0].scheduling).toBeUndefined();
    expect(toolStatuses).toEqual(['running', 'completed']);
  });

  it('REQ-5: systemInstruction reflects non-blocking background tool execution', async () => {
    const registry = new ToolRegistry();
    registry.registerModule({
      id: 'mod',
      name: 'Mod',
      getTools: () => [
        {
          name: 'ping_tool',
          displayName: 'Ping',
          description: 'Ping',
          parametersJsonSchema: { type: 'object', properties: {} },
          source: 'builtin',
          execute: async () => ({ ok: true, data: {} }),
        },
      ],
    });

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const { factory, getParams } = createMockSessionFactory();
    const agent = new GeminiLiveAgent(
      config,
      factory,
      {
        onStateChange: vi.fn(),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      { toolRegistry: registry },
    );

    await agent.connect();
    expect(getParams().config.systemInstruction).toContain('non-blocking');
  });
});
