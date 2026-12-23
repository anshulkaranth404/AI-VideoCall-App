import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverMcpServers } from '../src/mcp/McpConfig.js';
import { McpClientManager } from '../src/mcp/McpClientManager.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SYNTHETIC_STDIO_MCP_SCRIPT = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined || req.id === null) return;

  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'synthetic-notes-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'get_note',
            description: 'Fetch a synthetic note by ID',
            inputSchema: {
              type: 'object',
              properties: { noteId: { type: 'string' } },
              required: ['noteId'],
            },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    const args = req.params?.arguments || {};
    if (req.params?.name === 'get_note') {
      const payload = {
        id: args.noteId,
        title: 'Synthetic Note ' + args.noteId,
        author: 'TestBot',
        _artifact: {
          kind: 'Note',
          title: 'Synthetic Note ' + args.noteId,
          summary: 'Retrieved from temporary stdio MCP module',
          fields: [{ label: 'Note ID', value: String(args.noteId) }],
        },
      };
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { isError: true, content: [{ type: 'text', text: 'Unknown synthetic tool' }] },
    });
  }
});
`;

describe('MOD REQ-3: Drop-in folder MCP discovery & McpClientManager', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('REQ-3: returns empty list cleanly when MCP_MODULES_DIR does not exist or is deleted', async () => {
    const missingDir = path.join(os.tmpdir(), `nonexistent-mcp-dir-${Date.now()}`);
    const discovered = await discoverMcpServers({ modulesDir: missingDir });
    expect(discovered).toEqual([]);
  });

  it('REQ-3: discovers enabled mcp.json modules, resolves relative paths, substitutes ${ENV}, and skips disabled or invalid manifests', async () => {
    const rootDir = await makeTempDir('mcp-discover-');

    const modA = path.join(rootDir, 'alpha-mod');
    await fs.mkdir(modA, { recursive: true });
    await fs.writeFile(
      path.join(modA, 'mcp.json'),
      JSON.stringify({
        id: 'alpha_kb',
        name: 'Alpha KB',
        enabled: true,
        transport: 'stdio',
        command: 'node',
        args: ['./server.mjs', '--flag'],
        env: { API_TOKEN: '${MY_SECRET_TOKEN}' },
        autoDisplayTools: ['get_note'],
        instructionsHint: 'Use Alpha KB for notes.',
      }),
    );

    const modDisabled = path.join(rootDir, 'disabled-mod');
    await fs.mkdir(modDisabled, { recursive: true });
    await fs.writeFile(
      path.join(modDisabled, 'mcp.json'),
      JSON.stringify({
        id: 'disabled_mod',
        name: 'Disabled Mod',
        enabled: false,
        transport: 'stdio',
        command: 'node',
        args: ['./server.mjs'],
      }),
    );

    const modInvalid = path.join(rootDir, 'broken-mod');
    await fs.mkdir(modInvalid, { recursive: true });
    await fs.writeFile(path.join(modInvalid, 'mcp.json'), '{ invalid json');

    const extraConfigPath = path.join(rootDir, 'extra-mcp.json');
    await fs.writeFile(
      extraConfigPath,
      JSON.stringify({
        servers: [
          {
            id: 'remote_docs',
            name: 'Remote Docs',
            enabled: true,
            transport: 'http',
            url: 'https://docs.example.com/mcp',
            headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' },
          },
          {
            id: 'remote_docs',
            name: 'Duplicate in same file should skip',
            transport: 'http',
            url: 'https://dup.example.com/mcp',
          },
        ],
      }),
    );

    const servers = await discoverMcpServers({
      modulesDir: rootDir,
      configPath: extraConfigPath,
      env: { MY_SECRET_TOKEN: 'secret-alpha', REMOTE_TOKEN: 'secret-remote' },
    });

    expect(servers).toHaveLength(2);
    const alpha = servers.find((s) => s.id === 'alpha_kb');
    const remote = servers.find((s) => s.id === 'remote_docs');

    expect(alpha).toBeDefined();
    expect(alpha?.transport).toBe('stdio');
    if (alpha?.transport === 'stdio') {
      expect(alpha.args[0]).toBe(path.resolve(modA, './server.mjs'));
      expect(alpha.args[1]).toBe('--flag');
      expect(alpha.cwd).toBe(modA);
      expect(alpha.env).toEqual({ API_TOKEN: 'secret-alpha' });
    }
    expect(alpha?.instructionsHint).toBe('Use Alpha KB for notes.');

    expect(remote).toBeDefined();
    if (remote?.transport === 'http') {
      expect(remote.headers).toEqual({ Authorization: 'Bearer secret-remote' });
    }
  });

  it('REQ-3: connects to synthetic stdio MCP module, namespaces tools, returns pure data, and degrades gracefully on broken servers', async () => {
    const rootDir = await makeTempDir('mcp-runtime-');

    const goodModDir = path.join(rootDir, 'synthetic-notes');
    await fs.mkdir(goodModDir, { recursive: true });
    await fs.writeFile(path.join(goodModDir, 'server.mjs'), SYNTHETIC_STDIO_MCP_SCRIPT);
    await fs.writeFile(
      path.join(goodModDir, 'mcp.json'),
      JSON.stringify({
        id: 'notes',
        name: 'Synthetic Notes',
        enabled: true,
        transport: 'stdio',
        command: process.execPath,
        args: ['./server.mjs'],
        autoDisplayTools: ['get_note'],
        instructionsHint: 'Use notes tools for synthetic notes.',
      }),
    );

    const brokenModDir = path.join(rootDir, 'broken-server');
    await fs.mkdir(brokenModDir, { recursive: true });
    await fs.writeFile(
      path.join(brokenModDir, 'mcp.json'),
      JSON.stringify({
        id: 'broken_srv',
        name: 'Broken Server',
        enabled: true,
        transport: 'stdio',
        command: process.execPath,
        args: ['./does-not-exist.mjs'],
      }),
    );

    const configs = await discoverMcpServers({ modulesDir: rootDir });
    const manager = new McpClientManager({ connectTimeoutMs: 4000 });
    const modules = await manager.connectAll(configs);

    try {
      const statuses = manager.getServerStatuses();
      expect(statuses).toHaveLength(2);
      expect(statuses.find((s) => s.id === 'notes')).toMatchObject({
        id: 'notes',
        connected: true,
        toolCount: 1,
      });
      expect(statuses.find((s) => s.id === 'broken_srv')).toMatchObject({
        id: 'broken_srv',
        connected: false,
        toolCount: 0,
      });

      expect(modules).toHaveLength(1);
      const registry = new ToolRegistry();
      for (const mod of modules) {
        registry.registerModule(mod);
      }

      expect(registry.getInstructionHints()).toEqual(['Use notes tools for synthetic notes.']);
      const toolNames = registry.listTools().map((t) => t.name);
      expect(toolNames).toEqual(['notes__get_note']);

      const res = await registry.executeTool('notes__get_note', { noteId: 'N-42' });

      expect(res.ok).toBe(true);
      expect(res.data).toMatchObject({
        id: 'N-42',
        title: 'Synthetic Note N-42',
      });
    } finally {
      await manager.closeAll();
    }
  });
});
