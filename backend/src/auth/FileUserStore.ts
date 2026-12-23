import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { renameWithWindowsRetry } from '../storage/atomicJson.js';
import type { PersistedGlobalRole, StoredUserRecord, UserRecord } from './types.js';
import {
  UserStoreError,
  type CreateLocalUserInput,
  type EnsureBootstrapAdminOptions,
  type UserListFilter,
  type UserStore,
} from './UserStore.js';

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function toPublicUser(record: StoredUserRecord): UserRecord {
  const publicUser: UserRecord = {
    userId: record.userId,
    email: record.email,
    displayName: record.displayName,
    ...(record.avatarUrl ? { avatarUrl: record.avatarUrl } : {}),
    globalRole: record.globalRole,
    teamId: record.teamId,
    isActive: record.isActive,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastLoginAt: record.lastLoginAt,
  };
  return publicUser;
}

function isStoredUserRecord(value: unknown): value is StoredUserRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.userId === 'string' &&
    obj.userId.length > 0 &&
    typeof obj.email === 'string' &&
    typeof obj.displayName === 'string' &&
    typeof obj.globalRole === 'string'
  );
}

/**
 * File-backed UserStore storing one JSON file per user (`<userId>.json`)
 * inside `dataDir`, serialized through an in-process queue.
 */
export class FileUserStore implements UserStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dataDir: string) {}

  private enqueue<R>(fn: () => Promise<R>): Promise<R> {
    const next = this.queue.catch(() => undefined).then(fn);
    this.queue = next;
    return next;
  }

  private userFilePath(userId: string): string {
    const safeId = path.basename(userId);
    return path.join(this.dataDir, `${safeId}.json`);
  }

  private async readUserFile(filePath: string): Promise<StoredUserRecord | null> {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!isStoredUserRecord(parsed)) {
        return null;
      }
      return {
        ...parsed,
        passwordHash: typeof parsed.passwordHash === 'string' ? parsed.passwordHash : null,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return null;
      }
      // Skip malformed partial/legacy JSON files safely rather than failing directory scans
      return null;
    }
  }

  private async writeUserFile(record: StoredUserRecord): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    const targetPath = this.userFilePath(record.userId);
    const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify(record, null, 2);
    try {
      await fs.writeFile(tmpPath, payload, 'utf8');
      await renameWithWindowsRetry(tmpPath, targetPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async readAllStoredUsers(): Promise<StoredUserRecord[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dataDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const users: StoredUserRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      // Ignore legacy monolithic users.json if still present
      if (entry === 'users.json') continue;
      const record = await this.readUserFile(path.join(this.dataDir, entry));
      if (record) {
        users.push(record);
      }
    }
    return users;
  }

  async getById(userId: string): Promise<UserRecord | null> {
    return this.enqueue(async () => {
      const found = await this.readUserFile(this.userFilePath(userId));
      return found ? toPublicUser(found) : null;
    });
  }

  async getByEmail(email: string): Promise<UserRecord | null> {
    const stored = await this.getStoredByEmail(email);
    return stored ? toPublicUser(stored) : null;
  }

  async getStoredByEmail(email: string): Promise<StoredUserRecord | null> {
    const normalized = normalizeEmail(email);
    if (!normalized) return null;
    return this.enqueue(async () => {
      const users = await this.readAllStoredUsers();
      const found = users.find((u) => normalizeEmail(u.email) === normalized);
      return found ? { ...found } : null;
    });
  }

  async createLocalUser(input: CreateLocalUserInput): Promise<UserRecord> {
    const email = normalizeEmail(input.email);
    if (!email) {
      throw new UserStoreError('INVALID_EMAIL', 'Email or username is required');
    }
    const displayName = input.displayName?.trim() || email;

    return this.enqueue(async () => {
      const existingUsers = await this.readAllStoredUsers();
      if (existingUsers.some((u) => normalizeEmail(u.email) === email)) {
        throw new UserStoreError('EMAIL_ALREADY_EXISTS', `Account already exists for ${email}`);
      }

      const created: StoredUserRecord = {
        userId: crypto.randomUUID(),
        email,
        displayName,
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        passwordHash: input.passwordHash,
        globalRole: input.defaultRole,
        teamId: input.defaultTeamId ?? null,
        isActive: true,
        createdAt: input.now,
        updatedAt: input.now,
        lastLoginAt: input.now,
      };
      await this.writeUserFile(created);
      return toPublicUser(created);
    });
  }

  async setPasswordHash(
    userId: string,
    passwordHash: string,
    now = Date.now(),
  ): Promise<UserRecord> {
    return this.mutateUser(userId, (user) => ({
      ...user,
      passwordHash,
      updatedAt: now,
    }));
  }

  async recordLogin(userId: string, now = Date.now()): Promise<UserRecord> {
    return this.mutateUser(userId, (user) => ({
      ...user,
      lastLoginAt: now,
      updatedAt: now,
    }));
  }

  async ensureBootstrapAdmin(
    email: string,
    options: EnsureBootstrapAdminOptions = {},
  ): Promise<UserRecord> {
    const normalized = normalizeEmail(email);
    if (!normalized) {
      throw new UserStoreError('INVALID_EMAIL', 'Admin email is required');
    }
    const now = options.now ?? Date.now();

    return this.enqueue(async () => {
      const users = await this.readAllStoredUsers();
      const existing = users.find((u) => normalizeEmail(u.email) === normalized);

      if (!existing) {
        const displayName = normalized.split('@')[0] || normalized;
        const created: StoredUserRecord = {
          userId: crypto.randomUUID(),
          email: normalized,
          displayName,
          passwordHash: options.passwordHash ?? null,
          globalRole: 'admin',
          teamId: null,
          isActive: true,
          createdAt: now,
          updatedAt: now,
          lastLoginAt: 0,
        };
        await this.writeUserFile(created);
        return toPublicUser(created);
      }

      const nextPasswordHash =
        existing.passwordHash === null && options.passwordHash
          ? options.passwordHash
          : existing.passwordHash;

      if (
        existing.globalRole === 'admin' &&
        existing.isActive &&
        nextPasswordHash === existing.passwordHash
      ) {
        return toPublicUser(existing);
      }

      const updated: StoredUserRecord = {
        ...existing,
        globalRole: 'admin',
        isActive: true,
        passwordHash: nextPasswordHash,
        updatedAt: now,
      };
      await this.writeUserFile(updated);
      return toPublicUser(updated);
    });
  }

  async list(filter: UserListFilter = {}): Promise<{ users: UserRecord[]; total: number }> {
    const users = await this.enqueue(() => this.readAllStoredUsers());
    const query = filter.query?.trim().toLowerCase();

    const filtered = users.filter((u) => {
      if (filter.role !== undefined && u.globalRole !== filter.role) return false;
      if (filter.teamId !== undefined && u.teamId !== filter.teamId) return false;
      if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
      if (query) {
        const matchEmail = u.email.toLowerCase().includes(query);
        const matchName = u.displayName.toLowerCase().includes(query);
        if (!matchEmail && !matchName) return false;
      }
      return true;
    });

    filtered.sort((a, b) => a.createdAt - b.createdAt);
    const offset = Math.max(0, filter.offset ?? 0);
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    return {
      users: filtered.slice(offset, offset + limit).map(toPublicUser),
      total: filtered.length,
    };
  }

  async countActiveAdmins(): Promise<number> {
    const users = await this.enqueue(() => this.readAllStoredUsers());
    return users.filter((u) => u.globalRole === 'admin' && u.isActive).length;
  }

  async updateGlobalRole(
    userId: string,
    role: PersistedGlobalRole,
    now = Date.now(),
  ): Promise<UserRecord> {
    return this.mutateUser(userId, (user) => ({
      ...user,
      globalRole: role,
      updatedAt: now,
    }));
  }

  async assignTeam(
    userId: string,
    teamId: string | null,
    now = Date.now(),
  ): Promise<UserRecord> {
    return this.mutateUser(userId, (user) => ({
      ...user,
      teamId,
      updatedAt: now,
    }));
  }

  async setActive(userId: string, isActive: boolean, now = Date.now()): Promise<UserRecord> {
    return this.mutateUser(userId, (user) => ({
      ...user,
      isActive,
      updatedAt: now,
    }));
  }

  private async mutateUser(
    userId: string,
    transform: (user: StoredUserRecord) => StoredUserRecord,
  ): Promise<UserRecord> {
    return this.enqueue(async () => {
      const existing = await this.readUserFile(this.userFilePath(userId));
      if (!existing) {
        throw new UserStoreError('USER_NOT_FOUND', `User not found: ${userId}`);
      }
      const next = transform(existing);
      await this.writeUserFile(next);
      return toPublicUser(next);
    });
  }
}
