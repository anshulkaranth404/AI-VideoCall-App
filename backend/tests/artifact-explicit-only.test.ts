import fs from 'node:fs/promises';
import path from 'node:path';
import type { LiveServerMessage } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { loadConfig } from '../src/config/env.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { CardGenerationModule } from '../src/tools/modules/CardGenerationModule.js';
import { TranscriptSummaryModule } from '../src/tools/modules/TranscriptSummaryModule.js';

function createPromptCaptureFactory() {
  let capturedParams: GeminiLiveConnectParams | undefined;
  const session: IGeminiLiveSession = {
    sendRealtimeInput: vi.fn(),
    sendClientContent: vi.fn(),
    sendToolResponse: vi.fn(),
    close: vi.fn(),
  };

  const factory: IGeminiSessionFactory = {
    connect: vi.fn(async (params: GeminiLiveConnectParams) => {
      capturedParams = params;
      params.callbacks.onopen();
      queueMicrotask(() => {
        params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return session;
    }),
  };

  return {
    factory,
    getParams: () => capturedParams!,
  };
}

describe('Explicit-Only Artifact Creation Guidance', () => {
  it('REQ-1: instructs the model to narrate summaries and ticket details by default and only call generate_card when explicitly requested', async () => {
    const sessionManager = new SessionManager({
      store: new FileSessionStore(process.cwd()),
    });
    const config = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-key' });

    const cardGenMod = new CardGenerationModule(sessionManager);
    const summaryMod = new TranscriptSummaryModule({ sessionManager, config });
    const generateCardTool = cardGenMod.getTools().find((t) => t.name === 'generate_card');

    expect(cardGenMod.instructionsHint).not.toMatch(/whenever you want/i);
    expect(cardGenMod.instructionsHint).toMatch(/explicitly/i);
    expect(cardGenMod.instructionsHint).toMatch(/narrate|speak/i);
    expect(generateCardTool?.description).toMatch(/explicitly/i);

    expect(summaryMod.instructionsHint).toMatch(/explicitly/i);
    expect(summaryMod.instructionsHint).toMatch(/do not call generate_card/i);

    const mcpJsonRaw = await fs.readFile(
      path.resolve(process.cwd(), 'mcp-servers/it-incidents/mcp.json'),
      'utf8',
    );
    const mcpJson = JSON.parse(mcpJsonRaw) as { instructionsHint?: string };
    expect(mcpJson.instructionsHint).toMatch(/explicitly/i);
    expect(mcpJson.instructionsHint).toMatch(/narrate|speak/i);

    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    registry.registerModule(cardGenMod);
    registry.registerModule(summaryMod);

    const mock = createPromptCaptureFactory();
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

    expect(sys).not.toMatch(/supported and expected/i);
    expect(sys).toMatch(/explicitly/i);
    expect(sys).toMatch(/narrate|speak/i);
    expect(sys).toMatch(/generate_card/i);
    expect(sys).toMatch(/summarize_transcript/i);
    expect(sys).toMatch(/chain/i);
    expect(sys).toMatch(/Workspace/i);

    agent.disconnect();
  });
});
