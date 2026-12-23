import { ThinkingLevel, type LiveServerMessage } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { ConfigValidationError, loadConfig } from '../src/config/env.js';

function createCompatMockFactory(
  behavior: 'ok' | 'reject-thinking-once' | 'reject-other' = 'ok',
) {
  const attempts: GeminiLiveConnectParams[] = [];

  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
    sendToolResponse: vi.fn(),
    close: vi.fn(),
  };

  const factory: IGeminiSessionFactory = {
    connect: vi.fn(async (params: GeminiLiveConnectParams) => {
      attempts.push(params);
      const attemptNum = attempts.length;
      params.callbacks.onopen();

      if (behavior === 'reject-thinking-once' && attemptNum === 1) {
        queueMicrotask(() => {
          params.callbacks.onclose('Thinking level is not supported for this model.');
        });
        return session;
      }

      if (behavior === 'reject-other') {
        queueMicrotask(() => {
          params.callbacks.onclose('API key not valid.');
        });
        return session;
      }

      queueMicrotask(() => {
        params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return session;
    }),
  };

  return { factory, attempts };
}

describe('Gemini Live thinkingConfig Compatibility', () => {
  it('REQ-1 & REQ-2: defaults GEMINI_THINKING_LEVEL to undefined and omits thinkingConfig from connect()', async () => {
    const defaultCfg = loadConfig({ GEMINI_API_KEY: 'test-key' });
    expect(defaultCfg.GEMINI_THINKING_LEVEL).toBeUndefined();

    const blankCfg = loadConfig({ GEMINI_API_KEY: 'test-key', GEMINI_THINKING_LEVEL: '   ' });
    expect(blankCfg.GEMINI_THINKING_LEVEL).toBeUndefined();

    expect(() =>
      loadConfig({ GEMINI_API_KEY: 'test-key', GEMINI_THINKING_LEVEL: 'EXTREME' }),
    ).toThrow(ConfigValidationError);

    const explicitCfg = loadConfig({ GEMINI_API_KEY: 'test-key', GEMINI_THINKING_LEVEL: 'MEDIUM' });
    expect(explicitCfg.GEMINI_THINKING_LEVEL).toBe('MEDIUM');

    const { factory, attempts } = createCompatMockFactory('ok');
    const agent = new GeminiLiveAgent(defaultCfg, factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });

    await agent.connect();
    expect(attempts).toHaveLength(1);
    expect(attempts[0].config.thinkingConfig).toBeUndefined();
    expect('thinkingConfig' in attempts[0].config).toBe(false);
    expect(agent.getState()).toBe('listening');

    const { factory: explicitFactory, attempts: explicitAttempts } = createCompatMockFactory('ok');
    const explicitAgent = new GeminiLiveAgent(explicitCfg, explicitFactory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });
    await explicitAgent.connect();
    expect(explicitAttempts[0].config.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.MEDIUM,
    });
  });

  it('REQ-3: retries connect once without thinkingConfig if handshake rejects unsupported thinking level, and fails immediately on unrelated errors', async () => {
    const explicitCfg = loadConfig({ GEMINI_API_KEY: 'test-key', GEMINI_THINKING_LEVEL: 'MEDIUM' });

    const { factory: fallbackFactory, attempts: fallbackAttempts } =
      createCompatMockFactory('reject-thinking-once');
    const fallbackStates: string[] = [];
    const agent = new GeminiLiveAgent(explicitCfg, fallbackFactory, {
      onStateChange: (s) => fallbackStates.push(s),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });

    await agent.connect();
    expect(fallbackAttempts).toHaveLength(2);
    expect(fallbackAttempts[0].config.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.MEDIUM,
    });
    expect(fallbackAttempts[1].config.thinkingConfig).toBeUndefined();
    expect('thinkingConfig' in fallbackAttempts[1].config).toBe(false);
    expect(agent.getState()).toBe('listening');
    expect(fallbackStates).not.toContain('error');

    // Unrelated error must not retry
    const { factory: otherErrFactory, attempts: otherAttempts } =
      createCompatMockFactory('reject-other');
    const otherAgent = new GeminiLiveAgent(explicitCfg, otherErrFactory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });

    await expect(otherAgent.connect()).rejects.toThrow(/API key not valid/i);
    expect(otherAttempts).toHaveLength(1);
    expect(otherAgent.getState()).toBe('error');
  });
});
