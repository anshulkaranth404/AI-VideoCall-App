import crypto from 'node:crypto';
import type { AppConfig } from '../config/env.js';
import { RoomError } from '../mediasoup/RoomManager.js';
import type { TeamStore } from '../teams/TeamStore.js';
import { hashSessionToken, type AuthSessionStore } from './AuthSessionStore.js';
import { hashPassword, verifyPassword } from './password.js';
import type { AuthActor, PersistedGlobalRole, UserRecord } from './types.js';
import type { UserStore } from './UserStore.js';

export const SESSION_COOKIE_NAME = 'aether_sid';

export class AuthServiceError extends RoomError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'AuthServiceError';
  }
}

export interface AuthServiceDeps {
  config: AppConfig;
  userStore: UserStore;
  teamStore: TeamStore;
  authSessionStore: AuthSessionStore;
}

export interface LocalAuthCredentials {
  email: string;
  password: string;
  displayName?: string;
}

export interface AuthSessionMeta {
  userAgent?: string;
  ipAddress?: string;
  now?: number;
}

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  isAuthEnabled(): boolean {
    return this.deps.config.AUTH_ENABLED;
  }

  allowGuestJoin(): boolean {
    return this.deps.config.ALLOW_GUEST_JOIN;
  }

  async signup(
    input: LocalAuthCredentials,
    meta: AuthSessionMeta = {},
  ): Promise<{ user: UserRecord; rawToken: string; expiresAt: number }> {
    const now = meta.now ?? Date.now();
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new AuthServiceError('VALIDATION_ERROR', 'Email or username is required');
    }
    if (!input.password || input.password.length === 0) {
      throw new AuthServiceError('VALIDATION_ERROR', 'Password is required');
    }

    const passwordHash = await hashPassword(input.password);
    const existing = await this.deps.userStore.getStoredByEmail(normalizedEmail);

    let user: UserRecord;
    if (existing) {
      if (!existing.isActive) {
        throw new AuthServiceError('ACCOUNT_DISABLED', 'User account is disabled');
      }
      if (existing.passwordHash !== null) {
        throw new AuthServiceError(
          'EMAIL_ALREADY_EXISTS',
          `An account already exists for ${normalizedEmail}`,
        );
      }
      user = await this.deps.userStore.setPasswordHash(existing.userId, passwordHash, now);
    } else {
      const adminSet = new Set(this.deps.config.ADMIN_EMAILS ?? []);
      const teamMember = await this.deps.teamStore.getMemberByEmail(normalizedEmail);
      const defaultRole: PersistedGlobalRole = adminSet.has(normalizedEmail) ? 'admin' : 'member';
      user = await this.deps.userStore.createLocalUser({
        email: normalizedEmail,
        passwordHash,
        ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
        defaultRole,
        defaultTeamId: teamMember?.teamId ?? null,
        now,
      });
    }

    return this.finalizeAuthenticatedSession(user, normalizedEmail, meta, now);
  }

  async login(
    input: { email: string; password: string },
    meta: AuthSessionMeta = {},
  ): Promise<{ user: UserRecord; rawToken: string; expiresAt: number }> {
    const now = meta.now ?? Date.now();
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!normalizedEmail || !input.password) {
      throw new AuthServiceError('VALIDATION_ERROR', 'Email and password are required');
    }

    const stored = await this.deps.userStore.getStoredByEmail(normalizedEmail);
    if (!stored) {
      throw new AuthServiceError('INVALID_CREDENTIALS', 'Invalid email or password');
    }

    if (!stored.isActive) {
      throw new AuthServiceError('ACCOUNT_DISABLED', 'User account is disabled');
    }

    const passwordMatches = await verifyPassword(input.password, stored.passwordHash);
    if (!passwordMatches) {
      throw new AuthServiceError('INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const user = await this.deps.userStore.recordLogin(stored.userId, now);
    return this.finalizeAuthenticatedSession(user, normalizedEmail, meta, now);
  }

  private async finalizeAuthenticatedSession(
    initialUser: UserRecord,
    normalizedEmail: string,
    meta: AuthSessionMeta,
    now: number,
  ): Promise<{ user: UserRecord; rawToken: string; expiresAt: number }> {
    let user = initialUser;
    const adminSet = new Set(this.deps.config.ADMIN_EMAILS ?? []);
    if (adminSet.has(normalizedEmail) && user.globalRole !== 'admin') {
      user = await this.deps.userStore.updateGlobalRole(user.userId, 'admin', now);
    }

    const teamMember = await this.deps.teamStore.getMemberByEmail(normalizedEmail);
    if (teamMember && teamMember.userId !== user.userId) {
      await this.deps.teamStore.linkUserToMemberByEmail(normalizedEmail, user.userId, now);
    }
    if (teamMember && user.teamId !== teamMember.teamId) {
      user = await this.deps.userStore.assignTeam(user.userId, teamMember.teamId, now);
    }

    const rawToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + this.deps.config.SESSION_TTL_MS;
    await this.deps.authSessionStore.create({
      sessionId: crypto.randomUUID(),
      tokenHash: hashSessionToken(rawToken),
      userId: user.userId,
      createdAt: now,
      expiresAt,
      lastSeenAt: now,
      revokedAt: null,
      ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
      ...(meta.ipAddress ? { ipAddress: meta.ipAddress } : {}),
    });

    return { user, rawToken, expiresAt };
  }

  async resolveActorFromToken(
    rawToken: string | undefined,
    now = Date.now(),
  ): Promise<{ actor: AuthActor; disabled?: boolean }> {
    if (!rawToken) {
      return {
        actor: { kind: 'guest', displayName: 'Guest', globalRole: 'guest', teamId: null },
      };
    }

    const session = await this.deps.authSessionStore.getByTokenHash(hashSessionToken(rawToken));
    if (!session || session.revokedAt !== null || session.expiresAt <= now) {
      return {
        actor: { kind: 'guest', displayName: 'Guest', globalRole: 'guest', teamId: null },
      };
    }

    const user = await this.deps.userStore.getById(session.userId);
    if (!user) {
      return {
        actor: { kind: 'guest', displayName: 'Guest', globalRole: 'guest', teamId: null },
      };
    }

    if (!user.isActive) {
      return {
        actor: { kind: 'guest', displayName: 'Guest', globalRole: 'guest', teamId: null },
        disabled: true,
      };
    }

    await this.deps.authSessionStore.touch(session.sessionId, now);
    return {
      actor: {
        kind: 'user',
        userId: user.userId,
        email: user.email,
        displayName: user.displayName,
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
        globalRole: user.globalRole,
        teamId: user.teamId,
        isActive: user.isActive,
        sessionId: session.sessionId,
      },
    };
  }

  async logoutByToken(rawToken: string | undefined, now = Date.now()): Promise<void> {
    if (!rawToken) return;
    const session = await this.deps.authSessionStore.getByTokenHash(hashSessionToken(rawToken));
    if (session && session.revokedAt === null) {
      await this.deps.authSessionStore.revokeById(session.sessionId, now);
    }
  }
}
