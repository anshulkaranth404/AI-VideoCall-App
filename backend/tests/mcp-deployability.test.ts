import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { McpClientManager } from '../src/mcp/McpClientManager.js';
import { discoverMcpServers } from '../src/mcp/McpConfig.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('MCP Deployability', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-2: substitutes ${VAR} in http.url, stdio.command, stdio.args, stdio.cwd, and skips servers with missing env vars', async () => {
    const rootDir = await makeTempDir('mcp-req2-');

    const httpMod = path.join(rootDir, 'http-mod');
    await fs.mkdir(httpMod, { recursive: true });
    await fs.writeFile(
      path.join(httpMod, 'mcp.json'),
      JSON.stringify({
        id: 'remote_api',
        name: 'Remote API',
        transport: 'http',
        url: '${REMOTE_MCP_URL}',
        headers: { Authorization: 'Bearer ${REMOTE_MCP_TOKEN}' },
      }),
    );

    const stdioMod = path.join(rootDir, 'stdio-mod');
    await fs.mkdir(stdioMod, { recursive: true });
    await fs.writeFile(
      path.join(stdioMod, 'mcp.json'),
      JSON.stringify({
        id: 'local_tool',
        name: 'Local Tool',
        transport: 'stdio',
        command: '${NODE_BIN}',
        args: ['${SCRIPT_NAME}', '--port', '${TOOL_PORT}'],
        cwd: '${WORK_DIR}',
      }),
    );

    const missingMod = path.join(rootDir, 'missing-mod');
    await fs.mkdir(missingMod, { recursive: true });
    await fs.writeFile(
      path.join(missingMod, 'mcp.json'),
      JSON.stringify({
        id: 'missing_secret',
        name: 'Missing Secret',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer ${UNSET_SECRET}' },
      }),
    );

    const servers = await discoverMcpServers({
      modulesDir: rootDir,
      env: {
        REMOTE_MCP_URL: 'https://mcp.prod.internal/sse',
        REMOTE_MCP_TOKEN: 'tok-999',
        NODE_BIN: 'node',
        SCRIPT_NAME: './entry.mjs',
        TOOL_PORT: '9090',
        WORK_DIR: './sub',
      },
    });

    expect(servers.map((s) => s.id)).toEqual(['remote_api', 'local_tool']);
    const remote = servers.find((s) => s.id === 'remote_api');
    expect(remote?.transport).toBe('http');
    if (remote?.transport === 'http') {
      expect(remote.url).toBe('https://mcp.prod.internal/sse');
      expect(remote.headers).toEqual({ Authorization: 'Bearer tok-999' });
    }

    const local = servers.find((s) => s.id === 'local_tool');
    expect(local?.transport).toBe('stdio');
    if (local?.transport === 'stdio') {
      expect(local.command).toBe('node');
      expect(local.args).toEqual([path.resolve(stdioMod, './entry.mjs'), '--port', '9090']);
      expect(local.cwd).toBe(path.resolve(stdioMod, './sub'));
    }
  });

  it('REQ-3: enforces precedence MCP_SERVERS_JSON > MCP_CONFIG_PATH > MCP_MODULES_DIR and validates MCP_SERVERS_JSON in loadConfig', async () => {
    const rootDir = await makeTempDir('mcp-req3-');

    const modDir = path.join(rootDir, 'it-incidents');
    await fs.mkdir(modDir, { recursive: true });
    await fs.writeFile(
      path.join(modDir, 'mcp.json'),
      JSON.stringify({
        id: 'srv_a',
        name: 'Drop-in A',
        transport: 'stdio',
        command: 'node',
        args: ['./a.mjs'],
      }),
    );

    const modBDir = path.join(rootDir, 'mod-b');
    await fs.mkdir(modBDir, { recursive: true });
    await fs.writeFile(
      path.join(modBDir, 'mcp.json'),
      JSON.stringify({
        id: 'srv_b',
        name: 'Drop-in B',
        transport: 'stdio',
        command: 'node',
        args: ['./b.mjs'],
      }),
    );

    const configPath = path.join(rootDir, 'mcp-servers.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        servers: [
          {
            id: 'srv_a',
            name: 'Config A',
            transport: 'http',
            url: 'https://config-a.example.com/mcp',
          },
          {
            id: 'srv_c',
            name: 'Config C',
            transport: 'http',
            url: 'https://config-c.example.com/mcp',
          },
        ],
      }),
    );

    const serversJson = JSON.stringify([
      {
        id: 'srv_c',
        name: 'Env C',
        transport: 'http',
        url: 'https://env-c.example.com/mcp',
      },
      {
        id: 'srv_b',
        name: 'Disabled B via Env',
        enabled: false,
        transport: 'stdio',
        command: 'node',
      },
    ]);

    const cfg = loadConfig({ MCP_SERVERS_JSON: serversJson });
    expect(cfg.MCP_SERVERS_JSON).toBe(serversJson);

    const servers = await discoverMcpServers({
      modulesDir: rootDir,
      configPath,
      serversJson: cfg.MCP_SERVERS_JSON,
    });

    expect(servers.map((s) => ({ id: s.id, name: s.name }))).toEqual([
      { id: 'srv_c', name: 'Env C' },
      { id: 'srv_a', name: 'Config A' },
    ]);
  });

  it('REQ-4: filters discovered servers using MCP_ENABLED_SERVERS allowlist and MCP_DISABLED_SERVERS denylist', async () => {
    const cfg = loadConfig({
      MCP_ENABLED_SERVERS: 'srv_a, srv_b',
      MCP_DISABLED_SERVERS: 'srv_b, srv_c',
    });
    expect(cfg.MCP_ENABLED_SERVERS).toEqual(['srv_a', 'srv_b']);
    expect(cfg.MCP_DISABLED_SERVERS).toEqual(['srv_b', 'srv_c']);

    const serversJson = JSON.stringify([
      { id: 'srv_a', name: 'A', transport: 'http', url: 'https://a.example.com/mcp' },
      { id: 'srv_b', name: 'B', transport: 'http', url: 'https://b.example.com/mcp' },
      { id: 'srv_c', name: 'C', transport: 'http', url: 'https://c.example.com/mcp' },
    ]);

    const filtered = await discoverMcpServers({
      modulesDir: path.join(os.tmpdir(), 'missing-req4'),
      serversJson,
      enabledServers: cfg.MCP_ENABLED_SERVERS,
      disabledServers: cfg.MCP_DISABLED_SERVERS,
    });
    expect(filtered.map((s) => s.id)).toEqual(['srv_a']);
  });

  it('REQ-5: configures MCP_CONNECT_TIMEOUT_MS and connects MCP servers in parallel', async () => {
    const defaultCfg = loadConfig({});
    expect(defaultCfg.MCP_CONNECT_TIMEOUT_MS).toBe(8000);
    const customCfg = loadConfig({ MCP_CONNECT_TIMEOUT_MS: '3500' });
    expect(customCfg.MCP_CONNECT_TIMEOUT_MS).toBe(3500);

    const manager = new McpClientManager({
      connectTimeoutMs: 250,
      transportFactory: () =>
        ({
          start: async () => new Promise<void>((resolve) => setTimeout(resolve, 180)),
          send: async () => undefined,
          close: async () => undefined,
        }) as never,
    });

    const configs = ['s1', 's2', 's3'].map((id) => ({
      id,
      name: id,
      enabled: true,
      autoDisplayTools: [],
      transport: 'http' as const,
      url: `https://${id}.example.com/mcp`,
    }));

    const start = Date.now();
    await manager.connectAll(configs);
    const elapsed = Date.now() - start;
    await manager.closeAll();

    // Sequential would be >= 3 * 250ms = 750ms; parallel should finish near ~250ms
    expect(elapsed).toBeLessThan(550);
  });

  it('REQ-6: updates status, unregisters tools on unexpected disconnect, and reconnects with backoff', async () => {
    let attempt = 0;
    let activeTransport: {
      onclose?: () => void;
      onmessage?: (msg: unknown) => void;
      start: () => Promise<void>;
      send: (msg: { id?: number | string; method?: string }) => Promise<void>;
      close: () => Promise<void>;
    } | null = null;

    const registry = new ToolRegistry();
    const manager = new McpClientManager({
      connectTimeoutMs: 1000,
      toolRegistry: registry,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 100,
      transportFactory: () => {
        attempt += 1;
        const currentAttempt = attempt;
        const transport = {
          onclose: undefined as (() => void) | undefined,
          onmessage: undefined as ((msg: unknown) => void) | undefined,
          start: async () => {
            if (currentAttempt === 1) {
              throw new Error('ECONNREFUSED');
            }
          },
          send: async (msg: { id?: number | string; method?: string }) => {
            if (msg.id === undefined) return;
            queueMicrotask(() => {
              if (msg.method === 'initialize') {
                transport.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2024-11-05',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'mock-http', version: '1.0.0' },
                  },
                });
              } else if (msg.method === 'tools/list') {
                transport.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    tools: [
                      {
                        name: 'ping_tool',
                        description: 'Ping',
                        inputSchema: { type: 'object', properties: {} },
                      },
                    ],
                  },
                });
              }
            });
          },
          close: async () => undefined,
        };
        activeTransport = transport;
        return transport as never;
      },
    });

    try {
      await manager.connectAll([
        {
          id: 'flaky',
          name: 'Flaky HTTP',
          enabled: true,
          autoDisplayTools: [],
          transport: 'http',
          url: 'https://flaky.example.com/mcp',
        },
      ]);

      expect(manager.getServerStatuses()[0]).toMatchObject({
        id: 'flaky',
        connected: false,
      });
      expect(registry.listTools()).toHaveLength(0);

      // Wait for initial-failure backoff reconnect (attempt 2)
      await new Promise((r) => setTimeout(r, 120));
      expect(manager.getServerStatuses()[0]).toMatchObject({
        id: 'flaky',
        connected: true,
        toolCount: 1,
      });
      expect(registry.listTools().map((t) => t.name)).toEqual(['flaky__ping_tool']);

      // Simulate unexpected transport drop
      activeTransport!.onclose?.();
      expect(manager.getServerStatuses()[0]).toMatchObject({
        id: 'flaky',
        connected: false,
        toolCount: 0,
      });
      expect(registry.listTools()).toHaveLength(0);

      // Wait for reconnect (attempt 3)
      await new Promise((r) => setTimeout(r, 120));
      expect(manager.getServerStatuses()[0]).toMatchObject({
        id: 'flaky',
        connected: true,
        toolCount: 1,
      });
      expect(registry.listTools().map((t) => t.name)).toEqual(['flaky__ping_tool']);
    } finally {
      await manager.closeAll();
    }
  });

  it('REQ-7: prevents >64-char tool name collisions with deterministic hash suffix and sanitizes /health MCP errors', async () => {
    const longPrefix = 'very_long_operation_name_that_exceeds_sixty_four_characters_total';
    const manager = new McpClientManager({
      connectTimeoutMs: 1000,
      autoReconnect: false,
      transportFactory: () => {
        const transport = {
          onmessage: undefined as ((msg: unknown) => void) | undefined,
          start: async () => undefined,
          send: async (msg: { id?: number | string; method?: string }) => {
            if (msg.id === undefined) return;
            queueMicrotask(() => {
              if (msg.method === 'initialize') {
                transport.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2024-11-05',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'mock', version: '1.0.0' },
                  },
                });
              } else if (msg.method === 'tools/list') {
                transport.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    tools: [
                      { name: `${longPrefix}_alpha`, description: 'A', inputSchema: { type: 'object', properties: {} } },
                      { name: `${longPrefix}_beta`, description: 'B', inputSchema: { type: 'object', properties: {} } },
                    ],
                  },
                });
              }
            });
          },
          close: async () => undefined,
        };
        return transport as never;
      },
    });

    const modules = await manager.connectAll([
      {
        id: 'long_srv',
        name: 'Long Server',
        enabled: true,
        autoDisplayTools: [],
        transport: 'http',
        url: 'https://long.example.com/mcp',
      },
    ]);

    try {
      const registry = new ToolRegistry();
      for (const mod of modules) registry.registerModule(mod);
      const names = registry.listTools().map((t) => t.name);
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(2);
      for (const n of names) {
        expect(n.length).toBeLessThanOrEqual(64);
      }

      const fakeMcpManager = {
        getServerStatuses: () => [
          {
            id: 'secret_srv',
            name: 'Secret Server',
            connected: false,
            toolCount: 0,
            error: 'Fetch failed for https://internal.secret.local/mcp?token=abc123',
          },
        ],
      } as unknown as McpClientManager;

      const server = new SignalingServer({
        config: loadConfig({}),
        workerPool: { size: 1 } as never,
        roomRegistry: {
          getMetrics: () => ({
            activeRooms: 0,
            maxRooms: 50,
            totalParticipants: 0,
            activeAiAgents: 0,
            maxConcurrentAiAgents: 10,
          }),
        } as never,
        mcpClientManager: fakeMcpManager,
      });

      const { url } = await server.listen(0, '127.0.0.1');
      try {
        const res = await fetch(`${url}/health`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          mcpServers: Array<{ id: string; name: string; connected: boolean; toolCount: number; error?: string }>;
        };
        expect(body.mcpServers).toEqual([
          {
            id: 'secret_srv',
            name: 'Secret Server',
            connected: false,
            toolCount: 0,
            error: 'connection_failed',
          },
        ]);
      } finally {
        await server.close();
      }
    } finally {
      await manager.closeAll();
    }
  });
});
