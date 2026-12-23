import { Behavior, type FunctionDeclaration } from '@google/genai';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type {
  AgentToolDefinition,
  AgentToolModule,
  ToolExecutionResult,
} from './types.js';

export interface ToolRegistryOptions {
  defaultTimeoutMs?: number;
  logger?: AppLogger;
}

export interface ExecuteToolOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  roomId?: string;
}

export interface ScopedToolRegistryOptions {
  allowedToolNames?: string[];
  allowedServerMcpIds?: string[];
  extraModules?: AgentToolModule[];
}

/**
 * Unified registry of built-in tool modules and MCP server modules.
 * Generates Gemini Live FunctionDeclarations and dispatches tool executions
 * with timeout, cancellation, and error isolation.
 */
export class ToolRegistry {
  private readonly log: AppLogger;
  private readonly defaultTimeoutMs: number;
  private readonly modules = new Map<string, AgentToolModule>();
  private readonly tools = new Map<string, AgentToolDefinition>();
  private readonly moduleToTools = new Map<string, string[]>();

  constructor(options: ToolRegistryOptions = {}) {
    this.log = createComponentLogger(options.logger ?? createSilentLogger(), 'ai.tools');
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;
  }

  registerModule(module: AgentToolModule): void {
    if (this.modules.has(module.id)) {
      this.unregisterModule(module.id);
    }

    const registeredNames: string[] = [];
    for (const tool of module.getTools()) {
      if (this.tools.has(tool.name)) {
        this.log.warn(
          { moduleId: module.id, toolName: tool.name },
          'Overwriting duplicate tool name during module registration',
        );
      }
      this.tools.set(tool.name, tool);
      registeredNames.push(tool.name);
    }

    this.modules.set(module.id, module);
    this.moduleToTools.set(module.id, registeredNames);
    this.log.info(
      { moduleId: module.id, moduleName: module.name, toolCount: registeredNames.length },
      'Registered agent tool module',
    );
  }

  unregisterModule(moduleId: string): void {
    const names = this.moduleToTools.get(moduleId) ?? [];
    for (const name of names) {
      this.tools.delete(name);
    }
    this.moduleToTools.delete(moduleId);
    this.modules.delete(moduleId);
    this.log.debug({ moduleId, removedTools: names.length }, 'Unregistered agent tool module');
  }

  getTool(name: string): AgentToolDefinition | undefined {
    return this.tools.get(name);
  }

  listTools(): AgentToolDefinition[] {
    return Array.from(this.tools.values());
  }

  getInstructionHints(): string[] {
    const hints: string[] = [];
    for (const mod of this.modules.values()) {
      const trimmed = mod.instructionsHint?.trim();
      if (trimmed) {
        hints.push(trimmed);
      }
    }
    return hints;
  }

  getGeminiFunctionDeclarations(): FunctionDeclaration[] {
    return this.listTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.parametersJsonSchema,
      behavior: tool.behavior ?? Behavior.NON_BLOCKING,
    }));
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
    options: ExecuteToolOptions = {},
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, error: `Unknown tool: ${name}` };
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) {
        return { ok: false, error: 'Tool execution aborted' };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Tool "${name}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const result = await Promise.race<ToolExecutionResult>([
        tool.execute(args, {
          signal: controller.signal,
          roomId: options.roomId,
        }),
        new Promise<ToolExecutionResult>((_, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => {
              const reason = controller.signal.reason;
              reject(
                reason instanceof Error
                  ? reason
                  : new Error(timedOut ? `Tool "${name}" timed out after ${timeoutMs}ms` : 'Tool execution aborted'),
              );
            },
            { once: true },
          );
        }),
      ]);

      return result;
    } catch (err) {
      const message =
        timedOut
          ? `Tool "${name}" timed out after ${timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : 'Tool execution failed';
      this.log.warn({ toolName: name, timedOut, message }, 'Tool execution failed');
      return { ok: false, error: message };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  createScopedRegistry(options: ScopedToolRegistryOptions = {}): ToolRegistry {
    const scoped = new ToolRegistry({
      defaultTimeoutMs: this.defaultTimeoutMs,
    });
    const allowed = options.allowedToolNames ? new Set(options.allowedToolNames) : null;
    const allowedServerMcps = options.allowedServerMcpIds
      ? new Set(options.allowedServerMcpIds)
      : null;

    for (const mod of this.modules.values()) {
      const modTools = mod.getTools();
      const filteredTools = modTools.filter((t) => {
        if (t.source === 'mcp' && allowedServerMcps !== null) {
          return Boolean(t.serverId && allowedServerMcps.has(t.serverId));
        }
        return allowed ? allowed.has(t.name) : true;
      });
      if (filteredTools.length === 0) continue;
      scoped.registerModule({
        id: mod.id,
        name: mod.name,
        instructionsHint: mod.instructionsHint,
        getTools: () => filteredTools,
      });
    }

    for (const extra of options.extraModules ?? []) {
      scoped.registerModule(extra);
    }

    return scoped;
  }

  async dispose(): Promise<void> {
    const mods = Array.from(this.modules.values());
    this.modules.clear();
    this.tools.clear();
    this.moduleToTools.clear();
    for (const mod of mods) {
      await mod.dispose?.();
    }
  }
}
