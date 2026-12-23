import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LiveSendToolResponseParameters, LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { loadConfig } from '../src/config/env.js';
import type { AiAgentState } from '../src/mediasoup/RoomStore.js';
import { McpClientManager } from '../src/mcp/McpClientManager.js';
import { discoverMcpServers } from '../src/mcp/McpConfig.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import type { CallArtifact } from '../src/sessions/types.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { CardGenerationModule } from '../src/tools/modules/CardGenerationModule.js';
import {
  TranscriptSummaryModule,
  type ITranscriptSummaryClient,
} from '../src/tools/modules/TranscriptSummaryModule.js';

function createChainTestSessionFactory() {
  const sentToolResponses: LiveSendToolResponseParameters[] = [];
  let capturedCallbacks: GeminiLiveConnectParams['callbacks'] | undefined;
  let capturedParams: GeminiLiveConnectParams | undefined;

  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
    sendToolResponse: vi.fn((params) => {
      sentToolResponses.push(params);
    }),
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
    sentToolResponses,
    getParams: () => capturedParams!,
    emitServerMessage: (msg: LiveServerMessage) => capturedCallbacks?.onmessage(msg),
  };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Tool Chaining & Pure Transcript Summary', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-1: TranscriptSummaryModule returns pure transcript summary data with zero card or artifact side effects', async () => {
    const dir = await makeTempDir('req1-transcript-summary-');
    const onArtifactAdded = vi.fn();
    const sessionManager = new SessionManager({
      store: new FileSessionStore(dir),
      callbacks: { onArtifactAdded },
    });

    const summaryClient: ITranscriptSummaryClient = {
      generateSummary: vi.fn(async ({ transcriptText, focus }) => {
        return `Summary (${focus ?? 'general'}): ${transcriptText.split('\n').length} lines covered.`;
      }),
    };

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    registry.registerModule(new TranscriptSummaryModule({ sessionManager, config, summaryClient }));

    const decls = registry.getGeminiFunctionDeclarations();
    expect(decls).toHaveLength(1);
    expect(decls[0].name).toBe('summarize_transcript');
    expect(registry.getTool('summarize_transcript')?.displayName).toBe('Transcript Summary');
    expect(
      Object.keys((decls[0].parametersJsonSchema as { properties: Record<string, unknown> }).properties),
    ).toEqual(['focus']);

    // No active session -> returns error without calling text client
    const noSessionRes = await registry.executeTool('summarize_transcript', {});
    expect(noSessionRes.ok).toBe(false);
    expect(summaryClient.generateSummary).not.toHaveBeenCalled();

    // Empty transcript -> returns error without calling text client
    await sessionManager.ensureActiveSession('Alice');
    const emptyTranscriptRes = await registry.executeTool('summarize_transcript', {});
    expect(emptyTranscriptRes.ok).toBe(false);
    expect(summaryClient.generateSummary).not.toHaveBeenCalled();

    // Add unsorted transcript entries (including non-final/empty ignored)
    await sessionManager.addTranscriptEntry({
      id: 't-2',
      speaker: 'Gemini',
      role: 'ai',
      text: 'I will restart the checkout workers.',
      timestamp: 2000,
      final: true,
    });
    await sessionManager.addTranscriptEntry({
      id: 't-1',
      speaker: 'Alice',
      role: 'user',
      text: 'Latency spiked on checkout-api.',
      timestamp: 1000,
      final: true,
    });
    await sessionManager.addTranscriptEntry({
      id: 't-3',
      speaker: 'Alice',
      role: 'user',
      text: '   ',
      timestamp: 3000,
      final: true,
    });

    const okRes = await registry.executeTool('summarize_transcript', { focus: 'action items' });
    expect(okRes.ok).toBe(true);
    expect(summaryClient.generateSummary).toHaveBeenCalledTimes(1);
    expect(summaryClient.generateSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        model: config.GEMINI_TEXT_MODEL,
        focus: 'action items',
        transcriptText: '[Alice]: Latency spiked on checkout-api.\n[Gemini]: I will restart the checkout workers.',
      }),
    );

    const data = okRes.data as {
      summary: string;
      entryCount: number;
      participants: string[];
      _artifact?: unknown;
    };
    expect(data.summary).toContain('Summary (action items)');
    expect(data.entryCount).toBe(2);
    expect(data.participants).toEqual(['Alice', 'Gemini']);
    expect(data._artifact).toBeUndefined();

    // Pure data return: zero artifacts/cards created
    expect(onArtifactAdded).not.toHaveBeenCalled();
    expect(sessionManager.getActiveSession()?.artifacts).toEqual([]);

    // Missing GEMINI_API_KEY when using default client -> returns ok: false
    const noKeyConfig = loadConfig({ GEMINI_API_KEY: '' });
    const noKeyRegistry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    noKeyRegistry.registerModule(
      new TranscriptSummaryModule({ sessionManager, config: noKeyConfig }),
    );
    const missingKeyRes = await noKeyRegistry.executeTool('summarize_transcript', {});
    expect(missingKeyRes.ok).toBe(false);
    expect(missingKeyRes.error).toMatch(/GEMINI_API_KEY/i);
  });

  it('REQ-2: removes autoDisplay/_artifact side effects from ToolRegistry and it_incidents while still accepting legacy autoDisplayTools in mcp.json', async () => {
    const legacyDir = await makeTempDir('req2-legacy-mcp-');
    const modDir = path.join(legacyDir, 'legacy-mod');
    await fs.mkdir(modDir, { recursive: true });
    await fs.writeFile(
      path.join(modDir, 'mcp.json'),
      JSON.stringify({
        id: 'legacy_srv',
        name: 'Legacy MCP',
        transport: 'http',
        url: 'https://legacy.example.com/mcp',
        autoDisplayTools: ['some_tool'],
      }),
    );

    const legacyConfigs = await discoverMcpServers({ modulesDir: legacyDir });
    expect(legacyConfigs).toHaveLength(1);
    expect('autoDisplayTools' in legacyConfigs[0]).toBe(false);

    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mcpConfigs = await discoverMcpServers({
      modulesDir: config.MCP_MODULES_DIR,
      configPath: config.MCP_CONFIG_PATH,
      baseDir: process.cwd(),
    });
    const manager = new McpClientManager();
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    const modules = await manager.connectAll(mcpConfigs);
    for (const mod of modules) registry.registerModule(mod);

    try {
      const toolDef = registry.getTool('it_incidents__get_incident');
      expect(toolDef).toBeDefined();
      expect('autoDisplay' in (toolDef ?? {})).toBe(false);

      const res = await registry.executeTool('it_incidents__get_incident', {
        incidentId: 'INC-1042',
      });
      expect(res.ok).toBe(true);
      expect('artifactEmitted' in res).toBe(false);
      const data = res.data as Record<string, unknown>;
      expect(data.id).toBe('INC-1042');
      expect(data._artifact).toBeUndefined();
    } finally {
      await manager.closeAll();
    }
  });

  it('REQ-3 & REQ-6: supports multi-step single-turn tool chaining (summarize_transcript -> generate_card) without premature turn unlock', async () => {
    const dir = await makeTempDir('req3-req6-chain-');
    const addedArtifacts: CallArtifact[] = [];
    const sessionManager = new SessionManager({
      store: new FileSessionStore(dir),
      callbacks: { onArtifactAdded: (a) => addedArtifacts.push(a) },
    });
    await sessionManager.ensureActiveSession('Alice');
    await sessionManager.addTranscriptEntry({
      id: 't-1',
      speaker: 'Alice',
      role: 'user',
      text: 'Can you summarize our discussion and put it on a card?',
      timestamp: 1000,
      final: true,
    });
    await sessionManager.addTranscriptEntry({
      id: 't-2',
      speaker: 'Gemini',
      role: 'ai',
      text: 'We agreed to deploy the hotfix and monitor p99 latency.',
      timestamp: 2000,
      final: true,
    });

    let resolveSummary!: (val: string) => void;
    const summaryGate = new Promise<string>((resolve) => {
      resolveSummary = resolve;
    });

    const summaryClient: ITranscriptSummaryClient = {
      generateSummary: vi.fn(async () => summaryGate),
    };

    const config = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-key' });
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    registry.registerModule(new TranscriptSummaryModule({ sessionManager, config, summaryClient }));
    registry.registerModule(new CardGenerationModule(sessionManager));

    const mock = createChainTestSessionFactory();
    const states: AiAgentState[] = [];
    const agent = new GeminiLiveAgent(
      config,
      mock.factory,
      {
        onStateChange: (s) => states.push(s),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      { toolRegistry: registry },
    );

    await agent.connect();
    agent.sendAudio16k(new Int16Array([100, -100]));
    expect(agent.getState()).toBe('listening');

    // Step 1: Model calls summarize_transcript (in-flight)
    mock.emitServerMessage({
      toolCall: {
        functionCalls: [{ id: 'c1', name: 'summarize_transcript', args: { focus: 'decisions' } }],
      },
    } as LiveServerMessage);

    // Non-blocking tool call keeps agent listening even if turnComplete/playbackDrained arrives
    mock.emitServerMessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
    agent.notifyPlaybackDrained();
    expect(agent.getState()).toBe('listening');

    resolveSummary('- Deploy hotfix\n- Monitor p99 latency');
    await vi.waitFor(() => {
      expect(mock.sentToolResponses).toHaveLength(1);
    });

    const step1Resp = mock.sentToolResponses[0].functionResponses?.[0];
    expect(step1Resp?.name).toBe('summarize_transcript');
    expect(step1Resp?.response).toEqual({
      output: {
        summary: '- Deploy hotfix\n- Monitor p99 latency',
        entryCount: 2,
        participants: ['Alice', 'Gemini'],
      },
    });
    expect('artifactDisplayed' in (step1Resp?.response ?? {})).toBe(false);
    expect(addedArtifacts).toHaveLength(0);
    expect(sessionManager.getActiveSession()?.artifacts).toEqual([]);
    expect(agent.getState()).toBe('listening');

    // Step 2: Model chains into generate_card using the returned summary
    const summaryText = (step1Resp?.response as { output: { summary: string } }).output.summary;
    mock.emitServerMessage({
      toolCall: {
        functionCalls: [
          {
            id: 'c2',
            name: 'generate_card',
            args: {
              title: 'Call Summary',
              content: `## Decisions\n${summaryText}`,
            },
          },
        ],
      },
    } as LiveServerMessage);

    await vi.waitFor(() => {
      expect(mock.sentToolResponses).toHaveLength(2);
    });

    const step2Resp = mock.sentToolResponses[1].functionResponses?.[0];
    expect(step2Resp?.name).toBe('generate_card');
    expect(addedArtifacts).toHaveLength(1);
    expect(addedArtifacts[0]).toMatchObject({
      kind: 'card',
      title: 'Call Summary',
      sourceTool: 'generate_card',
      bodyMarkdown: '## Decisions\n- Deploy hotfix\n- Monitor p99 latency',
    });

    // Final audio + turnComplete + playback drain unlocks to listening
    const pcm = Buffer.alloc(640).toString('base64');
    mock.emitServerMessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: pcm, mimeType: 'audio/pcm;rate=24000' } }] },
        turnComplete: true,
      },
    } as LiveServerMessage);
    expect(agent.getState()).toBe('speaking');
    agent.notifyPlaybackDrained();
    expect(agent.getState()).toBe('listening');

    agent.disconnect();
  });

  it('REQ-4: enforces maxToolChainSteps per turn and resets depth on the next turn', async () => {
    const config = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-key' });
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    const execMock = vi.fn(async () => ({ ok: true, data: { step: 'ok' } }));
    registry.registerModule({
      id: 'step-mod',
      name: 'Step Mod',
      getTools: () => [
        {
          name: 'step_tool',
          displayName: 'Step Tool',
          description: 'Step',
          source: 'builtin',
          parametersJsonSchema: { type: 'object', properties: {} },
          execute: execMock,
        },
      ],
    });

    const mock = createChainTestSessionFactory();
    const agent = new GeminiLiveAgent(
      config,
      mock.factory,
      {
        onStateChange: vi.fn(),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      { toolRegistry: registry, maxToolChainSteps: 2 },
    );

    await agent.connect();
    agent.sendAudio16k(new Int16Array([100, -100]));

    // Chain steps 1 and 2 succeed
    mock.emitServerMessage({
      toolCall: { functionCalls: [{ id: 's1', name: 'step_tool', args: {} }] },
    } as LiveServerMessage);
    await vi.waitFor(() => expect(mock.sentToolResponses).toHaveLength(1));

    mock.emitServerMessage({
      toolCall: { functionCalls: [{ id: 's2', name: 'step_tool', args: {} }] },
    } as LiveServerMessage);
    await vi.waitFor(() => expect(mock.sentToolResponses).toHaveLength(2));

    // Chain step 3 in the same turn is blocked
    mock.emitServerMessage({
      toolCall: { functionCalls: [{ id: 's3', name: 'step_tool', args: {} }] },
    } as LiveServerMessage);
    await vi.waitFor(() => expect(mock.sentToolResponses).toHaveLength(3));

    expect(execMock).toHaveBeenCalledTimes(2);
    const errResp = mock.sentToolResponses[2].functionResponses?.[0]?.response as { error?: string };
    expect(errResp.error).toMatch(/maximum tool chain depth/i);

    // Finish turn -> next turn resets depth
    mock.emitServerMessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
    expect(agent.getState()).toBe('listening');

    agent.sendAudio16k(new Int16Array([100, -100]));
    mock.emitServerMessage({
      toolCall: { functionCalls: [{ id: 's4', name: 'step_tool', args: {} }] },
    } as LiveServerMessage);
    await vi.waitFor(() => expect(mock.sentToolResponses).toHaveLength(4));
    expect(execMock).toHaveBeenCalledTimes(3);

    agent.disconnect();
  });

  it('REQ-5: GeminiLiveAgent systemInstruction documents multi-step tool chaining and pure data tools', async () => {
    const dir = await makeTempDir('req5-prompt-');
    const sessionManager = new SessionManager({ store: new FileSessionStore(dir) });
    const config = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-key' });
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    registry.registerModule(new TranscriptSummaryModule({ sessionManager, config }));
    registry.registerModule(new CardGenerationModule(sessionManager));

    const mock = createChainTestSessionFactory();
    const agent = new GeminiLiveAgent(
      config,
      mock.factory,
      {
        onStateChange: vi.fn(),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      { toolRegistry: registry },
    );

    await agent.connect();
    const sys = mock.getParams().config.systemInstruction;
    expect(sys).toMatch(/chain/i);
    expect(sys).toMatch(/generate_card/i);
    expect(sys).toMatch(/summarize_transcript/i);
    expect(sys).toMatch(/Workspace/i);
    expect(sys).not.toMatch(/artifactDisplayed/i);

    agent.disconnect();
  });
});
