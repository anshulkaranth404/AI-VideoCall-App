import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentStoreError } from '../src/agents/AgentStore.js';
import { FileAgentStore } from '../src/agents/FileAgentStore.js';
import { MAX_AGENTS_PER_OWNER } from '../src/agents/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-agentstore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('REQ-1: Agent Store & Persistence (FileAgentStore)', () => {
  it('supports Personal and Team CRUD with atomic persistence across reloads', async () => {
    const dir = await makeTempDir();
    const store = new FileAgentStore(dir);

    const personalAgent = await store.createAgent({
      scope: 'personal',
      ownerId: 'user-1',
      name: 'Lydia',
      customPrompt: 'Be concise and supportive.',
      voice: 'Aoede',
      enabledBuiltInTools: ['generate_card'],
      enabledServerMcpIds: ['it-incidents'],
      enabledToolConfigIds: ['mcp-1'],
      now: 1000,
    });

    const teamAgent = await store.createAgent({
      scope: 'team',
      ownerId: 'team-1',
      name: 'Audit Agent',
      customPrompt: 'Verify compliance checkpoints.',
      voice: 'Charon',
      enabledBuiltInTools: ['summarize_transcript'],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 2000,
    });

    expect(personalAgent.agentId).toBeTruthy();
    expect(personalAgent.name).toBe('Lydia');
    expect(teamAgent.name).toBe('Audit Agent');

    const reloaded = new FileAgentStore(dir);
    expect(await reloaded.listAgents('personal', 'user-1')).toEqual([personalAgent]);
    expect(await reloaded.listAgents('team', 'team-1')).toEqual([teamAgent]);
    expect(await reloaded.getAgent('personal', 'user-1', personalAgent.agentId)).toEqual(personalAgent);

    const updated = await reloaded.updateAgent('personal', 'user-1', personalAgent.agentId, {
      name: 'Lydia Senior',
      voice: 'Kore',
      enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
      now: 3000,
    });
    expect(updated.name).toBe('Lydia Senior');
    expect(updated.voice).toBe('Kore');
    expect(updated.updatedAt).toBe(3000);

    expect(await reloaded.deleteAgent('personal', 'user-1', personalAgent.agentId)).toBe(true);
    expect(await reloaded.listAgents('personal', 'user-1')).toEqual([]);
    expect(await reloaded.deleteAgent('personal', 'user-1', personalAgent.agentId)).toBe(false);
  });

  it('isolates agents strictly by scope and ownerId', async () => {
    const dir = await makeTempDir();
    const store = new FileAgentStore(dir);

    const p1 = await store.createAgent({
      scope: 'personal',
      ownerId: 'user-1',
      name: 'Lydia',
      customPrompt: '',
      voice: 'default',
      enabledBuiltInTools: [],
      enabledServerMcpIds: [],
      enabledToolConfigIds: [],
      now: 1000,
    });

    expect(await store.listAgents('personal', 'user-2')).toEqual([]);
    expect(await store.listAgents('team', 'user-1')).toEqual([]);
    expect(await store.getAgent('personal', 'user-2', p1.agentId)).toBeNull();
    expect(await store.getAgent('team', 'user-1', p1.agentId)).toBeNull();
    await expect(
      store.updateAgent('personal', 'user-2', p1.agentId, { name: 'Hijack', now: 1100 }),
    ).rejects.toThrow(AgentStoreError);
    expect(await store.deleteAgent('personal', 'user-2', p1.agentId)).toBe(false);
  });

  it('validates name, customPrompt, voice, and MAX_AGENTS_PER_OWNER (20)', async () => {
    const dir = await makeTempDir();
    const store = new FileAgentStore(dir);

    await expect(
      store.createAgent({
        scope: 'personal',
        ownerId: 'user-1',
        name: '   ',
        customPrompt: '',
        voice: 'default',
        enabledBuiltInTools: [],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
        now: 1000,
      }),
    ).rejects.toThrow(AgentStoreError);

    await expect(
      store.createAgent({
        scope: 'personal',
        ownerId: 'user-1',
        name: 'A'.repeat(81),
        customPrompt: '',
        voice: 'default',
        enabledBuiltInTools: [],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
        now: 1000,
      }),
    ).rejects.toThrow(AgentStoreError);

    await expect(
      store.createAgent({
        scope: 'personal',
        ownerId: 'user-1',
        name: 'Lydia',
        customPrompt: 'X'.repeat(8001),
        voice: 'default',
        enabledBuiltInTools: [],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
        now: 1000,
      }),
    ).rejects.toThrow(AgentStoreError);

    await expect(
      store.createAgent({
        scope: 'personal',
        ownerId: 'user-1',
        name: 'Lydia',
        customPrompt: '',
        voice: 'InvalidVoice' as never,
        enabledBuiltInTools: [],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
        now: 1000,
      }),
    ).rejects.toThrow(AgentStoreError);

    for (let i = 0; i < MAX_AGENTS_PER_OWNER; i++) {
      await store.createAgent({
        scope: 'personal',
        ownerId: 'user-cap',
        name: `Agent ${i + 1}`,
        customPrompt: '',
        voice: 'default',
        enabledBuiltInTools: [],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
        now: 1000 + i,
      });
    }

    await expect(
      store.createAgent({
        scope: 'personal',
        ownerId: 'user-cap',
        name: 'Agent 21',
        customPrompt: '',
        voice: 'default',
        enabledBuiltInTools: [],
        enabledServerMcpIds: [],
        enabledToolConfigIds: [],
        now: 2000,
      }),
    ).rejects.toThrow(AgentStoreError);
  });
});
