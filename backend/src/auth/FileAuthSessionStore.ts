import path from 'node:path';
import { AtomicJsonFile } from '../storage/atomicJson.js';
import type { AuthSessionStore } from './AuthSessionStore.js';
import type { AuthSessionRecord } from './types.js';

interface PersistedAuthSessionData {
  sessions: AuthSessionRecord[];
}

export class FileAuthSessionStore implements AuthSessionStore {
  private readonly file: AtomicJsonFile<PersistedAuthSessionData>;

  constructor(dataDir: string) {
    this.file = new AtomicJsonFile<PersistedAuthSessionData>(
      path.join(dataDir, 'auth-sessions.json'),
      () => ({ sessions: [] }),
    );
  }

  async create(session: AuthSessionRecord): Promise<void> {
    await this.file.update((current) => ({
      next: { sessions: [...current.sessions, { ...session }] },
      result: undefined,
    }));
  }

  async getByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null> {
    const data = await this.file.read();
    const found = data.sessions.find((s) => s.tokenHash === tokenHash);
    return found ? { ...found } : null;
  }

  async touch(sessionId: string, lastSeenAt: number): Promise<void> {
    await this.file.update((current) => {
      const idx = current.sessions.findIndex((s) => s.sessionId === sessionId);
      if (idx === -1) {
        return { next: current, result: undefined };
      }
      const sessions = [...current.sessions];
      sessions[idx] = { ...sessions[idx], lastSeenAt };
      return { next: { sessions }, result: undefined };
    });
  }

  async revokeById(sessionId: string, revokedAt: number): Promise<boolean> {
    return this.file.update((current) => {
      const idx = current.sessions.findIndex((s) => s.sessionId === sessionId);
      if (idx === -1 || current.sessions[idx].revokedAt !== null) {
        return { next: current, result: false };
      }
      const sessions = [...current.sessions];
      sessions[idx] = { ...sessions[idx], revokedAt };
      return { next: { sessions }, result: true };
    });
  }

  async revokeAllForUser(userId: string, revokedAt: number): Promise<number> {
    return this.file.update((current) => {
      let count = 0;
      const sessions = current.sessions.map((s) => {
        if (s.userId === userId && s.revokedAt === null) {
          count += 1;
          return { ...s, revokedAt };
        }
        return s;
      });
      return { next: { sessions }, result: count };
    });
  }

  async pruneExpired(now: number): Promise<number> {
    return this.file.update((current) => {
      const kept = current.sessions.filter((s) => s.expiresAt > now);
      return {
        next: { sessions: kept },
        result: current.sessions.length - kept.length,
      };
    });
  }
}
