import type { BuiltInToolId } from '../auth/types.js';
import type { AiAgentState } from '../mediasoup/RoomStore.js';

export type AgentScope = 'personal' | 'team';

export const AGENT_VOICES = ['default', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'] as const;
export type AgentVoice = (typeof AGENT_VOICES)[number];

export const MAX_AGENTS_PER_OWNER = 20;
export const MAX_SIMULTANEOUS_AGENTS_PER_ROOM = 3;
export const FALLBACK_AGENT_ID = 'default-assistant';

export interface AgentConfigRecord {
  agentId: string;
  scope: AgentScope;
  ownerId: string;
  name: string;
  customPrompt: string;
  voice: AgentVoice;
  enabledBuiltInTools: BuiltInToolId[];
  enabledServerMcpIds: string[];
  enabledToolConfigIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentSummary {
  agentId: string;
  scope: AgentScope;
  name: string;
  voice: AgentVoice;
  isFallback?: boolean;
}

export interface ActiveAiAgentInfo {
  agentId: string;
  peerId: string;
  name: string;
  voice: AgentVoice;
  state: AiAgentState;
  message?: string;
}
