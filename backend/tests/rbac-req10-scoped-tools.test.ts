import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEETING_DEFAULTS } from '../src/auth/rbac.js';
import { loadConfig } from '../src/config/env.js';
import { McpClientManager } from '../src/mcp/McpClientManager.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';
import { FileToolConfigStore } from '../src/tools/FileToolConfigStore.js';
import { encryptToolHeaders } from '../src/tools/ToolConfigStore.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import type { AgentToolModule } from '../src/tools/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-scopedtools-'));
  tempDirs.push(dir);
  return dir;
}

function createMockWorkerPool(): WorkerPool {
  const worker = Object.assign(new EventEmitter(), {
    pid: 1,
    closed: false,
    close: vi.fn(),
    createRouter: vi.fn(async () => ({
      id: 'r-1',
      rtpCapabilities: { codecs: [] },
      closed: false,
      close: vi.fn(),
      canConsume: vi.fn(() => true),
      createAudioLevelObserver: vi.fn(async () =>
        Object.assign(new EventEmitter(), { id: 'alo', addProducer: vi.fn(), close: vi.fn() }),
      ),
      createWebRtcTransport: vi.fn(),
    })),
  });
  return {
    size: 1,
    getNextWorker: () => worker,
    close: vi.fn(),
  } as unknown as WorkerPool;
}

function makeDummyModule(id: string, toolName: string): AgentToolModule {
  return {
    id,
    name: id,
    getTools: () => [
      {
        name: toolName,
        description: `Tool ${toolName}`,
        parametersJsonSchema: { type: 'object', properties: {} },
        execute: async () => ({ ok: true, data: { toolName } }),
      },
    ],
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-10: Per-Room Scoped ToolRegistry & Isolated MCP Binding', () => {
  it('filters built-in tools and enforces an allowlist on executeTool in createScopedRegistry', async () => {
    const baseRegistry = new ToolRegistry();
    baseRegistry.registerModule(makeDummyModule('builtin:card', 'generate_card'));
    baseRegistry.registerModule(makeDummyModule('builtin:summary', 'summarize_transcript'));
    baseRegistry.registerModule(makeDummyModule('mcp:global-leak', 'secret_global_tool'));

    const scoped = baseRegistry.createScopedRegistry({
      allowedToolNames: ['generate_card'],
      extraModules: [makeDummyModule('mcp:scoped-1', 'personal_notes__search')],
    });

    expect(scoped.listTools().map((t) => t.name).sort()).toEqual([
      'generate_card',
      'personal_notes__search',
    ]);
    expect(scoped.getGeminiFunctionDeclarations().map((d) => d.name).sort()).toEqual([
      'generate_card',
      'personal_notes__search',
    ]);

    const okRes = await scoped.executeTool('generate_card', {});
    expect(okRes.ok).toBe(true);

    const blockedRes = await scoped.executeTool('secret_global_tool', {});
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.error).toContain('Unknown tool');

    const disabledBuiltinRes = await scoped.executeTool('summarize_transcript', {});
    expect(disabledBuiltinRes.ok).toBe(false);
  });

  it('binds team MCPs only to team rooms and personal MCPs only to personal rooms without leakage', async () => {
    const dir = await makeTempDir();
    const secret = 's'.repeat(32);
    const config = loadConfig({ AUTH_ENABLED: 'true', SESSION_SECRET: secret });
    const teamStore = new FileTeamStore(dir);
    const toolConfigStore = new FileToolConfigStore(dir);

    const team = await teamStore.createTeam({
      name: 'Eng',
      ownerUserId: 'u-owner',
      settings: { ...DEFAULT_MEETING_DEFAULTS, enabledBuiltInTools: ['generate_card'] },
      now: 100,
    });
    const teamMcp = await toolConfigStore.createToolConfig({
      scope: 'team',
      ownerId: team.teamId,
      name: 'Team Jira',
      transport: 'http',
      url: 'https://mcp.example.com/jira',
      encryptedHeaders: encryptToolHeaders({ Authorization: 'Bearer t-secret' }, secret),
      enabled: true,
      now: 100,
    });
    const personalMcp = await toolConfigStore.createToolConfig({
      scope: 'personal',
      ownerId: 'u-member',
      name: 'My Notion',
      transport: 'http',
      url: 'https://mcp.example.com/notion',
      enabled: true,
      now: 100,
    });

    const baseRegistry = new ToolRegistry();
    baseRegistry.registerModule(makeDummyModule('builtin:card', 'generate_card'));
    baseRegistry.registerModule(makeDummyModule('builtin:summary', 'summarize_transcript'));

    const connectScopedSpy = vi.fn(async (cfg: { id: string; name: string }) =>
      makeDummyModule(`mcp:${cfg.id}`, `${cfg.id}__query`),
    );
    const mcpClientManager = {
      connectScopedHttpServer: connectScopedSpy,
    } as unknown as McpClientManager;

    const capturedRegistries: Record<string, ToolRegistry> = {};
    const roomRegistry = new RoomRegistry({
      config,
      workerPool: createMockWorkerPool(),
      toolRegistry: baseRegistry,
      mcpClientManager,
      teamStore,
      toolConfigStore,
      aiAgentManagerFactory: ({ roomId, toolRegistry }) => {
        if (toolRegistry) capturedRegistries[roomId] = toolRegistry;
        return {
          isActiveOrConnecting: () => false,
          getState: () => 'absent',
          handleRoomEmpty: async () => undefined,
          invite: async () => 'listening',
          remove: async () => 'absent',
          setStandby: async () => 'standby',
          setBargeInEnabled: async () => false,
          handleHumanAudioProducer: () => undefined,
          handleProducerPaused: () => undefined,
          handleProducerResumed: () => undefined,
          handleProducerClosed: () => undefined,
          handleVideoFrame: () => undefined,
        } as never;
      },
    });

    // Team room gets ONLY team MCP + team-enabled built-ins
    roomRegistry.setPendingRoomConfig('team-room-1', {
      meetingType: 'team',
      teamId: team.teamId,
      ownerUserId: 'u-owner',
      selectedToolConfigIds: [teamMcp.configId],
      settings: team.settings,
    });
    await roomRegistry.getOrCreateRoom('team-room-1');
    const teamToolNames = capturedRegistries['team-room-1'].listTools().map((t) => t.name);
    expect(teamToolNames).toContain('generate_card');
    expect(teamToolNames).not.toContain('summarize_transcript');
    expect(teamToolNames.some((n) => n.includes(teamMcp.configId))).toBe(true);
    expect(teamToolNames.some((n) => n.includes(personalMcp.configId))).toBe(false);

    // Personal room attempts to include teamMcp.configId -> ignored/excluded; only personalMcp is bound
    roomRegistry.setPendingRoomConfig('personal-room-1', {
      meetingType: 'personal',
      ownerUserId: 'u-member',
      selectedToolConfigIds: [personalMcp.configId, teamMcp.configId],
      settings: DEFAULT_MEETING_DEFAULTS,
    });
    await roomRegistry.getOrCreateRoom('personal-room-1');
    const personalToolNames = capturedRegistries['personal-room-1'].listTools().map((t) => t.name);
    expect(personalToolNames.some((n) => n.includes(personalMcp.configId))).toBe(true);
    expect(personalToolNames.some((n) => n.includes(teamMcp.configId))).toBe(false);

    await roomRegistry.closeAll();
  });
});
