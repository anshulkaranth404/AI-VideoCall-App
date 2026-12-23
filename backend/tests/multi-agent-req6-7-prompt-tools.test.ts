import { describe, expect, it, vi } from 'vitest';
import {
  GeminiLiveAgent,
  buildAgentGreetingPrompt,
  buildAgentSystemInstruction,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { RoomSpeakingCoordinator } from '../src/ai/RoomSpeakingCoordinator.js';
import { loadConfig } from '../src/config/env.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import type { AgentToolModule } from '../src/tools/types.js';

describe('REQ-6 & REQ-7: Agent Identity, Voice, Prompt Layering & Scoped ToolRegistry', () => {
  it('layers custom prompt onto core live-call rules with Name/Designation and multi-agent coordination', () => {
    const promptForName = buildAgentSystemInstruction({
      agentName: 'Lydia',
      customPrompt: 'Always review risks carefully.',
      hasTools: true,
      toolHints: ['Use generate_card only when explicitly requested.'],
      otherActiveAgentNames: ['Audit Agent'],
    });

    expect(promptForName).toContain('Lydia');
    expect(promptForName).toContain('English (en-IN');
    expect(promptForName).toContain('Strict camera-off rule');
    expect(promptForName).toContain('Always review risks carefully.');
    expect(promptForName).toContain('Use generate_card only when explicitly requested.');
    expect(promptForName).toContain('Audit Agent');
    expect(promptForName).toContain('addresses you by your name or designation');

    const greetingPersonal = buildAgentGreetingPrompt('Lydia');
    expect(greetingPersonal).toContain('Lydia');
    expect(greetingPersonal).not.toContain('Gemini');
    expect(greetingPersonal).toMatch(/name/i);

    const greetingDesignation = buildAgentGreetingPrompt('Audit Agent');
    expect(greetingDesignation).toContain('Audit Agent');
    expect(greetingDesignation).toMatch(/designation|role/i);
  });

  it('wires prebuiltVoiceConfig when voice is specified and omits it for default', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const capturedParams: GeminiLiveConnectParams[] = [];

    const factory: IGeminiSessionFactory = {
      connect: vi.fn(async (params: GeminiLiveConnectParams): Promise<IGeminiLiveSession> => {
        capturedParams.push(params);
        queueMicrotask(() => {
          params.callbacks.onopen();
          params.callbacks.onmessage({ setupComplete: {} } as never);
        });
        return {
          sendRealtimeInput: vi.fn(),
          sendClientContent: vi.fn(),
          close: vi.fn(),
        };
      }),
    };

    const agentWithVoice = new GeminiLiveAgent(
      config,
      factory,
      {
        onStateChange: vi.fn(),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      {
        agentId: 'a-1',
        agentName: 'Lydia',
        voice: 'Aoede',
        customPrompt: 'Be helpful.',
      },
    );
    await agentWithVoice.connect();
    agentWithVoice.disconnect();

    expect(capturedParams[0]?.config.speechConfig).toEqual({
      languageCode: config.GEMINI_LANGUAGE_CODE,
      voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } },
    });
    expect(capturedParams[0]?.config.systemInstruction).toContain('Lydia');
    expect(capturedParams[0]?.config.systemInstruction).toContain('Be helpful.');

    const agentDefaultVoice = new GeminiLiveAgent(
      config,
      factory,
      {
        onStateChange: vi.fn(),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      {
        agentId: 'a-2',
        agentName: 'Audit Agent',
        voice: 'default',
      },
    );
    await agentDefaultVoice.connect();
    agentDefaultVoice.disconnect();

    expect(capturedParams[1]?.config.speechConfig).toEqual({
      languageCode: config.GEMINI_LANGUAGE_CODE,
    });
  });

  it('filters built-in tools, server MCPs by allowedServerMcpIds, and scoped remote MCPs in ToolRegistry', () => {
    const registry = new ToolRegistry();
    const makeMod = (id: string, toolName: string, source: 'builtin' | 'mcp', serverId?: string): AgentToolModule => ({
      id,
      name: id,
      getTools: () => [
        {
          name: toolName,
          displayName: toolName,
          description: toolName,
          source,
          ...(serverId ? { serverId } : {}),
          parametersJsonSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true, data: {} }),
        },
      ],
    });

    registry.registerModule(makeMod('builtin:card', 'generate_card', 'builtin'));
    registry.registerModule(makeMod('builtin:summary', 'summarize_transcript', 'builtin'));
    registry.registerModule(makeMod('mcp:it-incidents', 'it-incidents__list', 'mcp', 'it-incidents'));
    registry.registerModule(makeMod('mcp:hr-policy', 'hr-policy__lookup', 'mcp', 'hr-policy'));

    const remoteMod = makeMod('mcp:scoped:remote-1', 'remote-1__ping', 'mcp', 'remote-1');
    const scoped = registry.createScopedRegistry({
      allowedToolNames: ['generate_card'],
      allowedServerMcpIds: ['it-incidents'],
      extraModules: [remoteMod],
    });

    const names = scoped.listTools().map((t) => t.name);
    expect(names).toContain('generate_card');
    expect(names).toContain('it-incidents__list');
    expect(names).toContain('remote-1__ping');
    expect(names).not.toContain('summarize_transcript');
    expect(names).not.toContain('hr-policy__lookup');
  });

  it('enforces RoomSpeakingCoordinator floor lock across agents', () => {
    const coordinator = new RoomSpeakingCoordinator();
    expect(coordinator.tryAcquire('agent-1')).toBe(true);
    expect(coordinator.tryAcquire('agent-1')).toBe(true);
    expect(coordinator.tryAcquire('agent-2')).toBe(false);
    expect(coordinator.isHeldByOther('agent-2')).toBe(true);
    expect(coordinator.isHeldByOther('agent-1')).toBe(false);

    coordinator.release('agent-2');
    expect(coordinator.getHolder()).toBe('agent-1');

    coordinator.release('agent-1');
    expect(coordinator.getHolder()).toBeNull();
    expect(coordinator.tryAcquire('agent-2')).toBe(true);
  });
});
