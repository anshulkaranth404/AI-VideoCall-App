import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { McpClientManager } from '../src/mcp/McpClientManager.js';
import { discoverMcpServers } from '../src/mcp/McpConfig.js';
import { FileSessionStore } from '../src/sessions/FileSessionStore.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import type { CallArtifact } from '../src/sessions/types.js';
import { CardGenerationModule } from '../src/tools/modules/CardGenerationModule.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Agent Tools: ArtifactsModule & it-incidents MCP tools', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-5: backend/.env explicitly configures GEMINI_TEXT_MODEL=gemini-4-hydrogen', async () => {
    const envPath = path.resolve(process.cwd(), '.env');
    const raw = await fs.readFile(envPath, 'utf8');
    const parsed = dotenv.parse(raw);
    expect(parsed.GEMINI_TEXT_MODEL).toBe('gemini-4-hydrogen');
  });

  it('REQ-1 & REQ-2: CardGenerationModule exposes generate_card (title + Markdown content) and persists cards to SessionManager', async () => {
    const dir = await makeTempDir('req1-card-gen-');
    const added: CallArtifact[] = [];
    const sessionManager = new SessionManager({
      store: new FileSessionStore(dir),
      callbacks: { onArtifactAdded: (a) => added.push(a) },
    });
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });
    const mod = new CardGenerationModule(sessionManager);
    registry.registerModule(mod);

    const decls = registry.getGeminiFunctionDeclarations();
    expect(decls).toHaveLength(1);
    expect(decls[0].name).toBe('generate_card');
    expect(Object.keys((decls[0].parametersJsonSchema as { properties: Record<string, unknown> }).properties)).toEqual([
      'title',
      'content',
    ]);

    const badEmptyContent = await registry.executeTool('generate_card', {
      title: 'Runbook Checklist',
      content: '   ',
    });
    expect(badEmptyContent.ok).toBe(false);
    expect(added).toHaveLength(0);

    const res = await registry.executeTool(
      'generate_card',
      {
        title: 'Runbook Checklist',
        content: '## Steps\n- Step 1\n- Step 2',
      },
    );

    expect(res.ok).toBe(true);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      kind: 'card',
      title: 'Runbook Checklist',
      sourceTool: 'generate_card',
      bodyMarkdown: '## Steps\n- Step 1\n- Step 2',
    });
    expect(sessionManager.getActiveSession()?.artifacts).toHaveLength(1);
  });

  it('REQ-4: discovers and executes all it-incidents MCP tools via McpClientManager + ToolRegistry returning pure data', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    const mcpConfigs = await discoverMcpServers({
      modulesDir: config.MCP_MODULES_DIR,
      configPath: config.MCP_CONFIG_PATH,
      baseDir: process.cwd(),
    });
    expect(mcpConfigs.some((c) => c.id === 'it_incidents')).toBe(true);

    const mcpClientManager = new McpClientManager();
    const registry = new ToolRegistry({ defaultTimeoutMs: config.AI_TOOL_TIMEOUT_MS });
    const modules = await mcpClientManager.connectAll(mcpConfigs);
    for (const mod of modules) {
      registry.registerModule(mod);
    }

    try {
      const toolNames = registry.listTools().map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'it_incidents__list_incidents',
          'it_incidents__search_incidents',
          'it_incidents__get_incident',
        ]),
      );

      const listRes = await registry.executeTool('it_incidents__list_incidents', {});
      expect(listRes.ok).toBe(true);
      const listData = listRes.data as { incidents: Array<{ id: string }> };
      expect(Array.isArray(listData.incidents)).toBe(true);
      expect(listData.incidents.length).toBeGreaterThan(0);

      const firstId = listData.incidents[0].id;
      const searchRes = await registry.executeTool('it_incidents__search_incidents', {
        query: firstId,
      });
      expect(searchRes.ok).toBe(true);

      const getRes = await registry.executeTool('it_incidents__get_incident', {
        incidentId: firstId,
      });
      expect(getRes.ok).toBe(true);
      expect('artifactEmitted' in getRes).toBe(false);
      expect((getRes.data as Record<string, unknown>).id).toBe(firstId);
      expect((getRes.data as Record<string, unknown>)._artifact).toBeUndefined();

      const missingRes = await registry.executeTool('it_incidents__get_incident', {
        incidentId: 'INC-DOES-NOT-EXIST',
      });
      expect(missingRes.ok).toBe(false);
    } finally {
      await registry.dispose();
    }
  });
});
