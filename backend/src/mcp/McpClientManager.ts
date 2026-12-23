import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type { AgentToolDefinition, AgentToolModule } from '../tools/types.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import type { HttpMcpServerConfig, McpServerConfig } from './McpConfig.js';

export interface McpServerStatus {
  id: string;
  name: string;
  connected: boolean;
  toolCount: number;
  error?: string;
}

export interface McpClientManagerOptions {
  connectTimeoutMs?: number;
  logger?: AppLogger;
  transportFactory?: (config: McpServerConfig) => Transport;
  toolRegistry?: ToolRegistry;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

interface ManagedConnection {
  config: McpServerConfig;
  client: Client;
  transport: Transport;
}

function sanitizeToolName(rawName: string): string {
  const cleaned = rawName.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const prefixed = /^[a-zA-Z_]/.test(cleaned) ? cleaned : `t_${cleaned}`;
  if (prefixed.length <= 64) return prefixed;
  const hash = createHash('sha256').update(prefixed).digest('hex').slice(0, 8);
  return `${prefixed.slice(0, 55)}_${hash}`;
}

function buildNamespacedToolName(serverId: string, toolName: string): string {
  return sanitizeToolName(`${serverId}__${toolName}`);
}

function parseMcpToolResult(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  if ('toolResult' in result) {
    return result.toolResult;
  }
  if (result.structuredContent && Object.keys(result.structuredContent).length > 0) {
    return result.structuredContent;
  }
  const textParts = (result.content ?? [])
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text);

  if (textParts.length === 1) {
    const trimmed = textParts[0].trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        return textParts[0];
      }
    }
    return textParts[0];
  }
  if (textParts.length > 1) {
    return textParts.join('\n');
  }
  return result.content ?? {};
}

/**
 * Manages client connections to discovered MCP servers (stdio & Streamable HTTP/SSE)
 * and wraps each healthy server into an `AgentToolModule` for `ToolRegistry`.
 */
export class McpClientManager {
  private readonly log: AppLogger;
  private readonly connectTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly statusMap = new Map<string, McpServerStatus>();
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly reconnectAttempts = new Map<string, number>();
  private closed = false;

  constructor(private readonly options: McpClientManagerOptions = {}) {
    this.log = createComponentLogger(options.logger ?? createSilentLogger(), 'ai.mcp');
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 2000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30000;
  }

  getServerStatuses(): McpServerStatus[] {
    return Array.from(this.statusMap.values(), (s) => ({ ...s }));
  }

  private buildToolDefinitions(
    cfg: McpServerConfig,
    client: Client,
    rawTools: Awaited<ReturnType<Client['listTools']>>['tools'],
  ): AgentToolDefinition[] {
    return (rawTools ?? []).map((mcpTool) => {
      const namespaced = buildNamespacedToolName(cfg.id, mcpTool.name);
      return {
        name: namespaced,
        displayName: mcpTool.annotations?.title ?? mcpTool.name,
        description: mcpTool.description ?? `MCP tool ${mcpTool.name} from ${cfg.name}`,
        parametersJsonSchema: (mcpTool.inputSchema ?? {
          type: 'object',
          properties: {},
        }) as Record<string, unknown>,
        source: 'mcp',
        serverId: cfg.id,
        execute: async (args, ctx) => {
          if (ctx.signal.aborted) {
            return { ok: false, error: 'Tool execution aborted' };
          }
          const callRes = await client.callTool(
            { name: mcpTool.name, arguments: args },
            undefined,
            { signal: ctx.signal },
          );
          const parsed = parseMcpToolResult(callRes);
          if ('isError' in callRes && callRes.isError) {
            return {
              ok: false,
              error: typeof parsed === 'string' ? parsed : JSON.stringify(parsed),
            };
          }
          return { ok: true, data: parsed };
        },
      };
    });
  }

  /**
   * Connects to an isolated remote HTTP/SSE MCP server for a single room without
   * registering it globally on `options.toolRegistry` or `statusMap`.
   */
  async connectScopedHttpServer(cfg: HttpMcpServerConfig): Promise<AgentToolModule> {
    const { client, transport } = await this.establishClient(cfg);
    try {
      const listResponse = await client.listTools(undefined, { timeout: this.connectTimeoutMs });
      const tools = this.buildToolDefinitions(cfg, client, listResponse.tools ?? []);

      return {
        id: `mcp:scoped:${cfg.id}`,
        name: cfg.name,
        instructionsHint: cfg.instructionsHint,
        getTools: () => tools,
        dispose: async () => {
          await client.close().catch(() => undefined);
          await transport.close().catch(() => undefined);
        },
      };
    } catch (err) {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      throw err;
    }
  }

  async connectAll(configs: McpServerConfig[]): Promise<AgentToolModule[]> {
    this.closed = false;
    this.clearReconnectTimers();
    this.statusMap.clear();
    this.reconnectAttempts.clear();

    const results = await Promise.all(
      configs.map(async (cfg): Promise<AgentToolModule | null> => {
        try {
          const mod = await this.connectOne(cfg);
          this.options.toolRegistry?.registerModule(mod);
          return mod;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed connecting MCP server';
          this.log.warn({ serverId: cfg.id, name: cfg.name, err: message }, 'MCP server connection failed; skipping');
          this.statusMap.set(cfg.id, {
            id: cfg.id,
            name: cfg.name,
            connected: false,
            toolCount: 0,
            error: message,
          });
          this.scheduleReconnect(cfg);
          return null;
        }
      }),
    );

    return results.filter((mod): mod is AgentToolModule => mod !== null);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    this.clearReconnectTimers();
    const list = Array.from(this.connections.values());
    this.connections.clear();
    for (const conn of list) {
      await conn.client.close().catch(() => undefined);
      await conn.transport.close().catch(() => undefined);
    }
  }

  private clearReconnectTimers(): void {
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
  }

  private scheduleReconnect(cfg: McpServerConfig): void {
    if (this.closed || !this.autoReconnect) return;
    if (this.reconnectTimers.has(cfg.id)) return;

    const attempt = (this.reconnectAttempts.get(cfg.id) ?? 0) + 1;
    this.reconnectAttempts.set(cfg.id, attempt);
    const delayMs = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * 2 ** (attempt - 1));

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(cfg.id);
      if (this.closed) return;
      void this.attemptReconnect(cfg);
    }, delayMs);
    timer.unref?.();
    this.reconnectTimers.set(cfg.id, timer);
  }

  private async attemptReconnect(cfg: McpServerConfig): Promise<void> {
    if (this.closed) return;
    try {
      const mod = await this.connectOne(cfg);
      this.options.toolRegistry?.registerModule(mod);
      this.log.info({ serverId: cfg.id, name: cfg.name }, 'Reconnected MCP server module');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed reconnecting MCP server';
      this.log.debug({ serverId: cfg.id, err: message }, 'MCP server reconnect attempt failed');
      this.statusMap.set(cfg.id, {
        id: cfg.id,
        name: cfg.name,
        connected: false,
        toolCount: 0,
        error: message,
      });
      this.scheduleReconnect(cfg);
    }
  }

  private async connectOne(cfg: McpServerConfig): Promise<AgentToolModule> {
    const { client, transport } = await this.establishClient(cfg);

    try {
      const listRes = await client.listTools(undefined, { timeout: this.connectTimeoutMs });
      const tools = this.buildToolDefinitions(cfg, client, listRes.tools ?? []);

      const managed: ManagedConnection = { config: cfg, client, transport };
      this.connections.set(cfg.id, managed);
      this.reconnectAttempts.delete(cfg.id);
      this.statusMap.set(cfg.id, {
        id: cfg.id,
        name: cfg.name,
        connected: true,
        toolCount: tools.length,
      });

      const prevOnClose = transport.onclose;
      transport.onclose = () => {
        prevOnClose?.();
        if (this.closed || this.connections.get(cfg.id) !== managed) return;
        this.connections.delete(cfg.id);
        this.statusMap.set(cfg.id, {
          id: cfg.id,
          name: cfg.name,
          connected: false,
          toolCount: 0,
          error: 'Connection closed',
        });
        this.options.toolRegistry?.unregisterModule(`mcp:${cfg.id}`);
        this.log.warn({ serverId: cfg.id, name: cfg.name }, 'MCP server disconnected; scheduling reconnect');
        this.scheduleReconnect(cfg);
      };

      this.log.info(
        { serverId: cfg.id, name: cfg.name, toolCount: tools.length },
        'Connected MCP server module',
      );

      return {
        id: `mcp:${cfg.id}`,
        name: cfg.name,
        instructionsHint: cfg.instructionsHint,
        getTools: () => tools,
        dispose: async () => {
          await client.close().catch(() => undefined);
          await transport.close().catch(() => undefined);
        },
      };
    } catch (err) {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      throw err;
    }
  }

  private async establishClient(
    cfg: McpServerConfig,
  ): Promise<{ client: Client; transport: Transport }> {
    if (this.options.transportFactory) {
      const transport = this.options.transportFactory(cfg);
      const client = this.createClient();
      await this.connectWithTimeout(client, transport);
      return { client, transport };
    }

    if (cfg.transport === 'stdio') {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        cwd: cfg.cwd,
        ...(cfg.env ? { env: { ...getDefaultEnvironment(), ...cfg.env } } : {}),
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (text) {
          this.log.debug({ serverId: cfg.id, stderr: text }, 'MCP stdio server stderr');
        }
      });
      const client = this.createClient();
      await this.connectWithTimeout(client, transport);
      return { client, transport };
    }

    const url = new URL(cfg.url);
    const requestInit = cfg.headers ? { headers: cfg.headers } : undefined;
    const streamable = new StreamableHTTPClientTransport(url, { requestInit });
    const streamClient = this.createClient();
    try {
      await this.connectWithTimeout(streamClient, streamable);
      return { client: streamClient, transport: streamable };
    } catch (streamErr) {
      await streamClient.close().catch(() => undefined);
      await streamable.close().catch(() => undefined);
      this.log.debug(
        { serverId: cfg.id, err: streamErr },
        'Streamable HTTP connection failed; falling back to SSE transport',
      );
      const sse = new SSEClientTransport(url, { requestInit });
      const sseClient = this.createClient();
      await this.connectWithTimeout(sseClient, sse);
      return { client: sseClient, transport: sse };
    }
  }

  private createClient(): Client {
    return new Client({ name: 'ai-vidcall-backend', version: '1.0.0' }, { capabilities: {} });
  }

  private async connectWithTimeout(client: Client, transport: Transport): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        client.connect(transport, { timeout: this.connectTimeoutMs }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`MCP connect timed out after ${this.connectTimeoutMs}ms`));
          }, this.connectTimeoutMs);
        }),
      ]);
    } catch (err) {
      await transport.close().catch(() => undefined);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
