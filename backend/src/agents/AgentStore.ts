import type { BuiltInToolId } from '../auth/types.js';
import { RoomError } from '../mediasoup/RoomManager.js';
import {
  AGENT_VOICES,
  type AgentConfigRecord,
  type AgentScope,
  type AgentVoice,
} from './types.js';

export const MAX_AGENT_NAME_LENGTH = 80;
export const MAX_AGENT_PROMPT_LENGTH = 8000;

const VALID_BUILT_IN_TOOLS = new Set<BuiltInToolId>(['generate_card', 'summarize_transcript']);
const VALID_VOICES = new Set<AgentVoice>(AGENT_VOICES);

export class AgentStoreError extends RoomError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'AgentStoreError';
  }
}

export type CreateAgentInput = Omit<AgentConfigRecord, 'agentId' | 'createdAt' | 'updatedAt'> & {
  now: number;
};

export type UpdateAgentPatch = Partial<
  Pick<
    AgentConfigRecord,
    | 'name'
    | 'customPrompt'
    | 'voice'
    | 'enabledBuiltInTools'
    | 'enabledServerMcpIds'
    | 'enabledToolConfigIds'
  >
> & { now: number };

export interface AgentStore {
  listAgents(scope: AgentScope, ownerId: string): Promise<AgentConfigRecord[]>;
  getAgent(scope: AgentScope, ownerId: string, agentId: string): Promise<AgentConfigRecord | null>;
  createAgent(input: CreateAgentInput): Promise<AgentConfigRecord>;
  updateAgent(
    scope: AgentScope,
    ownerId: string,
    agentId: string,
    patch: UpdateAgentPatch,
  ): Promise<AgentConfigRecord>;
  deleteAgent(scope: AgentScope, ownerId: string, agentId: string): Promise<boolean>;
}

export function validateAgentName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AgentStoreError('INVALID_AGENT_NAME', 'Agent name / designation is required');
  }
  if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
    throw new AgentStoreError(
      'INVALID_AGENT_NAME',
      `Agent name / designation must be at most ${MAX_AGENT_NAME_LENGTH} characters`,
    );
  }
  return trimmed;
}

export function validateAgentPrompt(raw: string): string {
  if (raw.length > MAX_AGENT_PROMPT_LENGTH) {
    throw new AgentStoreError(
      'INVALID_AGENT_PROMPT',
      `Custom prompt must be at most ${MAX_AGENT_PROMPT_LENGTH} characters`,
    );
  }
  return raw;
}

export function validateAgentVoice(raw: string): AgentVoice {
  if (!VALID_VOICES.has(raw as AgentVoice)) {
    throw new AgentStoreError(
      'INVALID_AGENT_VOICE',
      `Invalid agent voice "${raw}". Allowed: ${AGENT_VOICES.join(', ')}`,
    );
  }
  return raw as AgentVoice;
}

export function normalizeBuiltInTools(tools: readonly string[]): BuiltInToolId[] {
  const seen = new Set<BuiltInToolId>();
  const out: BuiltInToolId[] = [];
  for (const item of tools) {
    const trimmed = item.trim() as BuiltInToolId;
    if (!VALID_BUILT_IN_TOOLS.has(trimmed)) {
      throw new AgentStoreError('INVALID_AGENT_TOOLS', `Unknown built-in tool: ${item}`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function normalizeStringIdList(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function cloneAgentRecord(record: AgentConfigRecord): AgentConfigRecord {
  return {
    ...record,
    enabledBuiltInTools: [...record.enabledBuiltInTools],
    enabledServerMcpIds: [...record.enabledServerMcpIds],
    enabledToolConfigIds: [...record.enabledToolConfigIds],
  };
}
