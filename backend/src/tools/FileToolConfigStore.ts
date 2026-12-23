import crypto from 'node:crypto';
import path from 'node:path';
import type { MeetingDefaults } from '../auth/types.js';
import { AtomicJsonFile } from '../storage/atomicJson.js';
import {
  ToolConfigStoreError,
  validateRemoteMcpUrl,
  type McpToolConfigRecord,
  type ToolConfigScope,
  type ToolConfigStore,
  type UserSettingsRecord,
} from './ToolConfigStore.js';

interface PersistedToolConfigData {
  configs: McpToolConfigRecord[];
  userSettings: UserSettingsRecord[];
}

function cloneSettings(settings: MeetingDefaults): MeetingDefaults {
  return {
    ...settings,
    enabledBuiltInTools: [...settings.enabledBuiltInTools],
  };
}

export class FileToolConfigStore implements ToolConfigStore {
  private readonly file: AtomicJsonFile<PersistedToolConfigData>;

  constructor(dataDir: string) {
    this.file = new AtomicJsonFile<PersistedToolConfigData>(
      path.join(dataDir, 'tool-configs.json'),
      () => ({ configs: [], userSettings: [] }),
    );
  }

  async createToolConfig(
    input: Omit<McpToolConfigRecord, 'configId' | 'createdAt' | 'updatedAt'> & { now: number },
  ): Promise<McpToolConfigRecord> {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new ToolConfigStoreError('INVALID_TOOL_NAME', 'Tool name is required');
    }
    const validatedUrl = validateRemoteMcpUrl(input.url).toString();

    const record: McpToolConfigRecord = {
      configId: crypto.randomUUID(),
      scope: input.scope,
      ownerId: input.ownerId,
      name: cleanName,
      transport: 'http',
      url: validatedUrl,
      ...(input.encryptedHeaders !== undefined
        ? { encryptedHeaders: input.encryptedHeaders }
        : {}),
      enabled: input.enabled,
      ...(input.instructionsHint?.trim()
        ? { instructionsHint: input.instructionsHint.trim() }
        : {}),
      createdAt: input.now,
      updatedAt: input.now,
    };

    return this.file.update((current) => ({
      next: { ...current, configs: [...current.configs, record] },
      result: { ...record },
    }));
  }

  async getToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
  ): Promise<McpToolConfigRecord | null> {
    const data = await this.file.read();
    const found = data.configs.find(
      (c) => c.scope === scope && c.ownerId === ownerId && c.configId === configId,
    );
    return found ? { ...found } : null;
  }

  async listToolConfigsForScope(
    scope: ToolConfigScope,
    ownerId: string,
    filter: { enabledOnly?: boolean } = {},
  ): Promise<McpToolConfigRecord[]> {
    const data = await this.file.read();
    return data.configs
      .filter((c) => {
        if (c.scope !== scope || c.ownerId !== ownerId) return false;
        if (filter.enabledOnly && !c.enabled) return false;
        return true;
      })
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((c) => ({ ...c }));
  }

  async updateToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
    patch: Partial<
      Pick<McpToolConfigRecord, 'name' | 'url' | 'encryptedHeaders' | 'enabled' | 'instructionsHint'>
    > & { now: number },
  ): Promise<McpToolConfigRecord> {
    return this.file.update((current) => {
      const idx = current.configs.findIndex(
        (c) => c.scope === scope && c.ownerId === ownerId && c.configId === configId,
      );
      if (idx === -1) {
        throw new ToolConfigStoreError('TOOL_NOT_FOUND', `Tool config not found: ${configId}`);
      }

      const existing = current.configs[idx];
      const nextUrl =
        patch.url !== undefined ? validateRemoteMcpUrl(patch.url).toString() : existing.url;
      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (!nextName) {
        throw new ToolConfigStoreError('INVALID_TOOL_NAME', 'Tool name is required');
      }

      const updated: McpToolConfigRecord = {
        ...existing,
        name: nextName,
        url: nextUrl,
        ...(patch.encryptedHeaders !== undefined
          ? { encryptedHeaders: patch.encryptedHeaders }
          : existing.encryptedHeaders !== undefined
            ? { encryptedHeaders: existing.encryptedHeaders }
            : {}),
        enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
        ...(patch.instructionsHint !== undefined
          ? { instructionsHint: patch.instructionsHint.trim() || undefined }
          : {}),
        updatedAt: patch.now,
      };
      const configs = [...current.configs];
      configs[idx] = updated;
      return {
        next: { ...current, configs },
        result: { ...updated },
      };
    });
  }

  async deleteToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
  ): Promise<boolean> {
    return this.file.update((current) => {
      const before = current.configs.length;
      const configs = current.configs.filter(
        (c) => !(c.scope === scope && c.ownerId === ownerId && c.configId === configId),
      );
      if (configs.length === before) {
        return { next: current, result: false };
      }
      return {
        next: { ...current, configs },
        result: true,
      };
    });
  }

  async getUserSettings(userId: string): Promise<UserSettingsRecord | null> {
    const data = await this.file.read();
    const found = data.userSettings.find((s) => s.userId === userId);
    return found
      ? { userId: found.userId, settings: cloneSettings(found.settings), updatedAt: found.updatedAt }
      : null;
  }

  async saveUserSettings(
    userId: string,
    settings: MeetingDefaults,
    now: number,
  ): Promise<UserSettingsRecord> {
    return this.file.update((current) => {
      const record: UserSettingsRecord = {
        userId,
        settings: cloneSettings(settings),
        updatedAt: now,
      };
      const idx = current.userSettings.findIndex((s) => s.userId === userId);
      const userSettings = [...current.userSettings];
      if (idx === -1) {
        userSettings.push(record);
      } else {
        userSettings[idx] = record;
      }
      return {
        next: { ...current, userSettings },
        result: {
          userId: record.userId,
          settings: cloneSettings(record.settings),
          updatedAt: record.updatedAt,
        },
      };
    });
  }
}
