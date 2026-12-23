import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LiveServerMessage, LiveSendToolResponseParameters } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiLiveSession,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import type { CallArtifact } from '../src/sessions/types.js';
import { CardGenerationModule } from '../src/tools/modules/CardGenerationModule.js';
import { TranscriptSummaryModule } from '../src/tools/modules/TranscriptSummaryModule.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';

function createToolTestSessionFactory() {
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

describe('Card deduplication & pure tool responses', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });
  it('REQ-1: GeminiLiveAgent sends pure { output } in sendToolResponse without artifactDisplayed side effects', async () => {
    const mock = createToolTestSessionFactory();
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    registry.registerModule({
      id: 'test-mcp',
      name: 'Test MCP',
      getTools: () => [
        {
          name: 'it_incidents__get_incident',
          displayName: 'Get Incident',
          description: 'Fetch incident',
          source: 'mcp',
          parametersJsonSchema: { type: 'object', properties: {} },
          execute: async () => ({
            ok: true,
            data: { id: 'INC-1035', title: 'TLS Expiry' },
          }),
        },
        {
          name: 'it_incidents__list_incidents',
          displayName: 'List Incidents',
          description: 'List incidents',
          source: 'mcp',
          parametersJsonSchema: { type: 'object', properties: {} },
          execute: async () => ({
            ok: true,
            data: { incidents: [{ id: 'INC-1035' }] },
          }),
        },
      ],
    });

    const config = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-key' });
    const agent = new GeminiLiveAgent(
      config,
      mock.factory,
      {
        onStateChange: vi.fn(),
        onModelAudio24k: vi.fn(),
        onModelTurnComplete: vi.fn(),
      },
      undefined,
      {
        toolRegistry: registry,
      },
    );

    await agent.connect();

    mock.emitServerMessage({
      toolCall: {
        functionCalls: [
          { id: 'call-1', name: 'it_incidents__get_incident', args: { incidentId: 'INC-1035' } },
          { id: 'call-2', name: 'it_incidents__list_incidents', args: {} },
        ],
      },
    } as LiveServerMessage);

    await vi.waitFor(() => {
      expect(mock.sentToolResponses).toHaveLength(1);
    });

    const responses = mock.sentToolResponses[0].functionResponses ?? [];
    expect(responses).toHaveLength(2);

    const getResp = responses.find((r) => r.name === 'it_incidents__get_incident');
    expect(getResp?.response).toEqual({
      output: { id: 'INC-1035', title: 'TLS Expiry' },
    });

    const listResp = responses.find((r) => r.name === 'it_incidents__list_incidents');
    expect(listResp?.response).toEqual({
      output: { incidents: [{ id: 'INC-1035' }] },
    });

    agent.disconnect();
  });

  it('REQ-2: CardGenerationModule and TranscriptSummaryModule hints guide tool chaining into Workspace', async () => {
    const sessionManager = new SessionManager({
      store: new FileSessionStore(process.cwd()),
    });
    const config = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-key' });
    const cardGenMod = new CardGenerationModule(sessionManager);
    const summaryMod = new TranscriptSummaryModule({ sessionManager, config });
    expect(cardGenMod.instructionsHint).toMatch(/generate_card/i);
    expect(summaryMod.instructionsHint).toMatch(/generate_card/i);

    const mock = createToolTestSessionFactory();
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    registry.registerModule(cardGenMod);
    registry.registerModule(summaryMod);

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
    const systemInstruction = mock.getParams().config.systemInstruction;
    expect(systemInstruction).toMatch(/generate_card/i);
    expect(systemInstruction).toMatch(/chain/i);
    agent.disconnect();
  });

  it('REQ-3: SessionManager.addArtifact deduplicates generate_card with same normalized title unless dismissed, while allowing distinct titles', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'req3-dedup-'));
    tempDirs.push(dir);
    const added: CallArtifact[] = [];
    const sessionManager = new SessionManager({
      store: new FileSessionStore(dir),
      callbacks: { onArtifactAdded: (a) => added.push(a) },
    });

    const first = await sessionManager.addArtifact({
      id: 'art-1',
      kind: 'Incident',
      title: 'INC-1035: Webhook Delivery Failures',
      sourceTool: 'it_incidents__get_incident',
      createdAt: 1000,
    });
    expect(added).toHaveLength(1);

    const dup = await sessionManager.addArtifact({
      id: 'art-2',
      kind: 'card',
      title: '  inc-1035: webhook delivery failures  ',
      sourceTool: 'generate_card',
      createdAt: 2000,
    });
    expect(dup.id).toBe(first.id);
    expect(sessionManager.getActiveSession()?.artifacts).toHaveLength(1);
    expect(added).toHaveLength(1);

    const distinct = await sessionManager.addArtifact({
      id: 'art-3',
      kind: 'card',
      title: 'INC-1035 Action Plan',
      sourceTool: 'generate_card',
      createdAt: 3000,
    });
    expect(distinct.id).toBe('art-3');
    expect(sessionManager.getActiveSession()?.artifacts).toHaveLength(2);
    expect(added).toHaveLength(2);

    const dismissed = await sessionManager.dismissArtifact('art-1');
    expect(dismissed).toBe(true);

    const rePresented = await sessionManager.addArtifact({
      id: 'art-4',
      kind: 'card',
      title: 'INC-1035: Webhook Delivery Failures',
      sourceTool: 'generate_card',
      createdAt: 4000,
    });
    expect(rePresented.id).toBe('art-4');
    expect(sessionManager.getActiveSession()?.artifacts).toHaveLength(2);
    expect(added).toHaveLength(3);
  });
});
