import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileToolConfigStore } from '../src/tools/FileToolConfigStore.js';
import {
  ToolConfigStoreError,
  decryptToolHeaders,
  encryptToolHeaders,
  maskToolConfig,
  validateRemoteMcpUrl,
} from '../src/tools/ToolConfigStore.js';
import { DEFAULT_MEETING_DEFAULTS } from '../src/auth/rbac.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-toolstore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('REQ-5: Database-Ready ToolConfigStore & FileToolConfigStore', () => {
  it('enforces strict scope isolation between team and personal MCP tool configs', async () => {
    const dir = await makeTempDir();
    const store = new FileToolConfigStore(dir);

    const teamTool = await store.createToolConfig({
      scope: 'team',
      ownerId: 'team-1',
      name: 'Jira MCP',
      transport: 'http',
      url: 'https://mcp.example.com/jira',
      enabled: true,
      now: 1000,
    });
    const personalTool = await store.createToolConfig({
      scope: 'personal',
      ownerId: 'user-1',
      name: 'Personal Notes MCP',
      transport: 'http',
      url: 'https://mcp.example.com/notes',
      enabled: true,
      now: 1000,
    });

    const teamList = await store.listToolConfigsForScope('team', 'team-1');
    expect(teamList.map((t) => t.configId)).toEqual([teamTool.configId]);

    const personalList = await store.listToolConfigsForScope('personal', 'user-1');
    expect(personalList.map((t) => t.configId)).toEqual([personalTool.configId]);

    // Cross-scope lookup returns null / rejects update
    expect(await store.getToolConfigForScope('personal', 'user-1', teamTool.configId)).toBeNull();
    expect(await store.getToolConfigForScope('team', 'team-1', personalTool.configId)).toBeNull();
    await expect(
      store.updateToolConfigForScope('personal', 'user-1', teamTool.configId, {
        enabled: false,
        now: 1100,
      }),
    ).rejects.toThrow(ToolConfigStoreError);

    expect(await store.deleteToolConfigForScope('personal', 'user-1', teamTool.configId)).toBe(false);
    expect(await store.deleteToolConfigForScope('team', 'team-1', teamTool.configId)).toBe(true);
  });

  it('encrypts/decrypts custom headers with AES-256-GCM and masks secrets in DTOs', () => {
    const secret = 's'.repeat(32);
    const encrypted = encryptToolHeaders({ Authorization: 'Bearer secret-token-123' }, secret);
    expect(encrypted).not.toContain('secret-token-123');
    expect(decryptToolHeaders(encrypted, secret)).toEqual({
      Authorization: 'Bearer secret-token-123',
    });

    const masked = maskToolConfig({
      configId: 'cfg-1',
      scope: 'team',
      ownerId: 'team-1',
      name: 'CRM',
      transport: 'http',
      url: 'https://crm.example.com/mcp',
      encryptedHeaders: encrypted,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(masked.hasHeaders).toBe(true);
    expect(JSON.stringify(masked)).not.toContain(encrypted);
  });

  it('rejects non-http(s) and SSRF/private/metadata MCP URLs', () => {
    expect(() => validateRemoteMcpUrl('https://mcp.example.com/sse')).not.toThrow();
    expect(() => validateRemoteMcpUrl('file:///etc/passwd')).toThrow(ToolConfigStoreError);
    expect(() => validateRemoteMcpUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      ToolConfigStoreError,
    );
    expect(() => validateRemoteMcpUrl('http://127.0.0.1:8080/mcp')).toThrow(ToolConfigStoreError);
    expect(() => validateRemoteMcpUrl('http://10.0.0.5/mcp')).toThrow(ToolConfigStoreError);
    expect(() => validateRemoteMcpUrl('http://localhost:3001/mcp')).toThrow(ToolConfigStoreError);
  });

  it('persists and retrieves UserSettingsRecord per user', async () => {
    const dir = await makeTempDir();
    const store = new FileToolConfigStore(dir);

    expect(await store.getUserSettings('user-1')).toBeNull();
    const saved = await store.saveUserSettings(
      'user-1',
      {
        ...DEFAULT_MEETING_DEFAULTS,
        aiBargeInEnabled: true,
        defaultJoinRole: 'viewer',
      },
      2000,
    );
    expect(saved.settings.aiBargeInEnabled).toBe(true);
    expect(saved.settings.defaultJoinRole).toBe('viewer');

    const loaded = await store.getUserSettings('user-1');
    expect(loaded?.settings.defaultJoinRole).toBe('viewer');
  });
});
