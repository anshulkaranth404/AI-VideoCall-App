import type { Behavior } from '@google/genai';

export interface ToolExecutionContext {
  signal: AbortSignal;
  roomId?: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface AgentToolDefinition {
  name: string;
  displayName: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
  source: 'builtin' | 'mcp';
  serverId?: string;
  behavior?: Behavior;
  execute(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}

export interface AgentToolModule {
  id: string;
  name: string;
  instructionsHint?: string;
  getTools(): AgentToolDefinition[];
  dispose?(): Promise<void>;
}
