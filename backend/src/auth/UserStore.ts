import { RoomError } from '../mediasoup/RoomManager.js';
import type { PersistedGlobalRole, StoredUserRecord, UserRecord } from './types.js';

export class UserStoreError extends RoomError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'UserStoreError';
  }
}

export interface CreateLocalUserInput {
  email: string;
  passwordHash: string;
  displayName?: string;
  avatarUrl?: string;
  defaultRole: PersistedGlobalRole;
  defaultTeamId?: string | null;
  now: number;
}

export interface EnsureBootstrapAdminOptions {
  passwordHash?: string | null;
  now?: number;
}

export interface UserListFilter {
  role?: PersistedGlobalRole;
  teamId?: string;
  isActive?: boolean;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface UserStore {
  getById(userId: string): Promise<UserRecord | null>;
  getByEmail(email: string): Promise<UserRecord | null>;
  getStoredByEmail(email: string): Promise<StoredUserRecord | null>;
  createLocalUser(input: CreateLocalUserInput): Promise<UserRecord>;
  setPasswordHash(userId: string, passwordHash: string, now?: number): Promise<UserRecord>;
  recordLogin(userId: string, now?: number): Promise<UserRecord>;
  ensureBootstrapAdmin(email: string, options?: EnsureBootstrapAdminOptions): Promise<UserRecord>;
  list(filter?: UserListFilter): Promise<{ users: UserRecord[]; total: number }>;
  countActiveAdmins(): Promise<number>;
  updateGlobalRole(userId: string, role: PersistedGlobalRole, now?: number): Promise<UserRecord>;
  assignTeam(userId: string, teamId: string | null, now?: number): Promise<UserRecord>;
  setActive(userId: string, isActive: boolean, now?: number): Promise<UserRecord>;
}
