import crypto from 'node:crypto';
import path from 'node:path';
import { AtomicJsonFile } from '../storage/atomicJson.js';
import {
  AgentStoreError,
  cloneAgentRecord,
  normalizeBuiltInTools,
  normalizeStringIdList,
  validateAgentName,
  validateAgentPrompt,
  validateAgentVoice,
  type AgentStore,
  type CreateAgentInput,
  type UpdateAgentPatch,
} from './AgentStore.js';
import {
  MAX_AGENTS_PER_OWNER,
  type AgentConfigRecord,
  type AgentScope,
} from './types.js';

interface PersistedAgentsFile {
  agents: AgentConfigRecord[];
}

function sanitizeOwnerKey(ownerId: string): string {
  const clean = ownerId.trim();
  if (!clean) {
    throw new AgentStoreError('INVALID_OWNER_ID', 'Owner ID is required');
  }
  return encodeURIComponent(clean);
}

/**
 * Atomic JSON-backed AgentStore storing per-user Personal agents and per-team Team agents
 * under `<dataDir>/personal/<ownerId>.json` and `<dataDir>/team/<ownerId>.json`.
 */
export class FileAgentStore implements AgentStore {
  private readonly files = new Map<string, AtomicJsonFile<PersistedAgentsFile>>();

  constructor(private readonly dataDir: string) {}

  private getFile(scope: AgentScope, ownerId: string): AtomicJsonFile<PersistedAgentsFile> {
    const safeOwner = sanitizeOwnerKey(ownerId);
    const cacheKey = `${scope}:${safeOwner}`;
    let file = this.files.get(cacheKey);
    if (!file) {
      const filePath = path.join(this.dataDir, scope, `${safeOwner}.json`);
      file = new AtomicJsonFile<PersistedAgentsFile>(filePath, () => ({ agents: [] }));
      this.files.set(cacheKey, file);
    }
    return file;
  }

  async listAgents(scope: AgentScope, ownerId: string): Promise<AgentConfigRecord[]> {
    const data = await this.getFile(scope, ownerId).read();
    return [...data.agents]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(cloneAgentRecord);
  }

  async getAgent(
    scope: AgentScope,
    ownerId: string,
    agentId: string,
  ): Promise<AgentConfigRecord | null> {
    const data = await this.getFile(scope, ownerId).read();
    const found = data.agents.find((a) => a.agentId === agentId);
    return found ? cloneAgentRecord(found) : null;
  }

  async createAgent(input: CreateAgentInput): Promise<AgentConfigRecord> {
    const name = validateAgentName(input.name);
    const customPrompt = validateAgentPrompt(input.customPrompt);
    const voice = validateAgentVoice(input.voice);
    const enabledBuiltInTools = normalizeBuiltInTools(input.enabledBuiltInTools);
    const enabledServerMcpIds = normalizeStringIdList(input.enabledServerMcpIds);
    const enabledToolConfigIds = normalizeStringIdList(input.enabledToolConfigIds);

    return this.getFile(input.scope, input.ownerId).update((current) => {
      if (current.agents.length >= MAX_AGENTS_PER_OWNER) {
        throw new AgentStoreError(
          'MAX_AGENTS_EXCEEDED',
          `Maximum of ${MAX_AGENTS_PER_OWNER} agents allowed per ${input.scope} scope`,
        );
      }

      const record: AgentConfigRecord = {
        agentId: crypto.randomUUID(),
        scope: input.scope,
        ownerId: input.ownerId,
        name,
        customPrompt,
        voice,
        enabledBuiltInTools,
        enabledServerMcpIds,
        enabledToolConfigIds,
        createdAt: input.now,
        updatedAt: input.now,
      };

      return {
        next: { agents: [...current.agents, record] },
        result: cloneAgentRecord(record),
      };
    });
  }

  async updateAgent(
    scope: AgentScope,
    ownerId: string,
    agentId: string,
    patch: UpdateAgentPatch,
  ): Promise<AgentConfigRecord> {
    return this.getFile(scope, ownerId).update((current) => {
      const idx = current.agents.findIndex((a) => a.agentId === agentId);
      if (idx === -1) {
        throw new AgentStoreError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`);
      }

      const existing = current.agents[idx];
      const next: AgentConfigRecord = {
        ...existing,
        name: patch.name !== undefined ? validateAgentName(patch.name) : existing.name,
        customPrompt:
          patch.customPrompt !== undefined
            ? validateAgentPrompt(patch.customPrompt)
            : existing.customPrompt,
        voice: patch.voice !== undefined ? validateAgentVoice(patch.voice) : existing.voice,
        enabledBuiltInTools:
          patch.enabledBuiltInTools !== undefined
            ? normalizeBuiltInTools(patch.enabledBuiltInTools)
            : [...existing.enabledBuiltInTools],
        enabledServerMcpIds:
          patch.enabledServerMcpIds !== undefined
            ? normalizeStringIdList(patch.enabledServerMcpIds)
            : [...existing.enabledServerMcpIds],
        enabledToolConfigIds:
          patch.enabledToolConfigIds !== undefined
            ? normalizeStringIdList(patch.enabledToolConfigIds)
            : [...existing.enabledToolConfigIds],
        updatedAt: patch.now,
      };

      const agents = [...current.agents];
      agents[idx] = next;
      return {
        next: { agents },
        result: cloneAgentRecord(next),
      };
    });
  }

  async deleteAgent(scope: AgentScope, ownerId: string, agentId: string): Promise<boolean> {
    return this.getFile(scope, ownerId).update((current) => {
      const filtered = current.agents.filter((a) => a.agentId !== agentId);
      if (filtered.length === current.agents.length) {
        return { next: current, result: false };
      }
      return { next: { agents: filtered }, result: true };
    });
  }
}
