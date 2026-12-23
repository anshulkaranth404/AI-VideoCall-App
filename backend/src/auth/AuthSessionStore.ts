import crypto from 'node:crypto';
import type { AuthSessionRecord } from './types.js';

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export interface AuthSessionStore {
  create(session: AuthSessionRecord): Promise<void>;
  getByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null>;
  touch(sessionId: string, lastSeenAt: number): Promise<void>;
  revokeById(sessionId: string, revokedAt: number): Promise<boolean>;
  revokeAllForUser(userId: string, revokedAt: number): Promise<number>;
  pruneExpired(now: number): Promise<number>;
}
