import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import { RoomError } from '../mediasoup/RoomManager.js';
import type { SessionListFilter, SessionStore } from './SessionStore.js';
import type { CallSession, CallSessionSummary } from './types.js';

export type { SessionListFilter, SessionStore };

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !RETRYABLE_FS_CODES.has(code) || attempt === 4) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
    }
  }
}

export class SessionStoreError extends RoomError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'SessionStoreError';
  }
}

function summarizeSession(session: CallSession): CallSessionSummary {
  return {
    sessionId: session.sessionId,
    roomId: session.roomId,
    status: session.status,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    participants: [...session.participants],
    meetingType: session.meetingType ?? 'personal',
    ...(session.teamId ? { teamId: session.teamId } : {}),
    ...(session.ownerUserId ? { ownerUserId: session.ownerUserId } : {}),
    participantUserIds: Array.isArray(session.participantUserIds)
      ? [...session.participantUserIds]
      : [],
    artifactCount: Array.isArray(session.artifacts) ? session.artifacts.length : 0,
    transcriptCount: Array.isArray(session.transcript) ? session.transcript.length : 0,
  };
}

/**
 * Atomic JSON file-backed `SessionStore` persisting call metadata
 * and artifacts under `dataDir`.
 */
export class FileSessionStore implements SessionStore {
  private readonly log: AppLogger;
  private readonly sessionQueues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly dataDir: string,
    logger: AppLogger = createSilentLogger(),
  ) {
    this.log = createComponentLogger(logger, 'session.store');
  }

  private enqueueForSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.sessionQueues.set(sessionId, next);
    return next.finally(() => {
      if (this.sessionQueues.get(sessionId) === next) {
        this.sessionQueues.delete(sessionId);
      }
    });
  }

  private assertValidSessionId(sessionId: string): string {
    if (!UUID_REGEX.test(sessionId)) {
      throw new SessionStoreError('INVALID_SESSION_ID', `Invalid sessionId: "${sessionId}"`);
    }
    return sessionId;
  }

  private resolveSessionPath(sessionId: string): string {
    const id = this.assertValidSessionId(sessionId);
    return path.join(this.dataDir, `${id}.json`);
  }

  async save(session: CallSession): Promise<void> {
    const targetPath = this.resolveSessionPath(session.sessionId);
    const snapshot = JSON.stringify(session, null, 2);

    await this.enqueueForSession(session.sessionId, async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmpPath, snapshot, 'utf8');
        await renameWithWindowsRetry(tmpPath, targetPath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => undefined);
        throw err;
      }
    });
  }

  async get(sessionId: string): Promise<CallSession | null> {
    const targetPath = this.resolveSessionPath(sessionId);
    return this.enqueueForSession(sessionId, async () => {
      try {
        const raw = await fs.readFile(targetPath, 'utf8');
        const parsed = JSON.parse(raw) as CallSession;
        return {
          ...parsed,
          artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
          transcript: Array.isArray(parsed.transcript) ? parsed.transcript : [],
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') return null;
        throw err;
      }
    });
  }

  async list(filter: SessionListFilter = {}): Promise<CallSessionSummary[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dataDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return [];
      throw err;
    }

    const summaries: CallSessionSummary[] = [];
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const baseId = file.slice(0, -5);
      if (!UUID_REGEX.test(baseId)) continue;
      const fullPath = path.join(this.dataDir, file);
      try {
        const raw = await fs.readFile(fullPath, 'utf8');
        const parsed = JSON.parse(raw) as CallSession;
        if (parsed && typeof parsed.sessionId === 'string' && Array.isArray(parsed.artifacts)) {
          const summary = summarizeSession(parsed);
          if (filter.roomId && summary.roomId !== filter.roomId) continue;
          if (filter.teamId && summary.teamId !== filter.teamId) continue;
          if (filter.accessibleByUserId) {
            const uid = filter.accessibleByUserId;
            const isOwnerOrParticipant =
              summary.ownerUserId === uid ||
              (summary.participantUserIds?.includes(uid) ?? false);
            const isTeamOwnerMatch = Boolean(filter.ownerTeamId && summary.teamId === filter.ownerTeamId);
            if (!isOwnerOrParticipant && !isTeamOwnerMatch) continue;
          }
          summaries.push(summary);
        }
      } catch (err) {
        this.log.warn({ file, err }, 'Skipping corrupt session JSON file');
      }
    }

    summaries.sort((a, b) => b.startedAt - a.startedAt);
    const offset = Math.max(0, filter.offset ?? 0);
    const limit = filter.limit !== undefined ? Math.max(1, filter.limit) : summaries.length;
    return summaries.slice(offset, offset + limit);
  }

  async delete(sessionId: string): Promise<boolean> {
    const targetPath = this.resolveSessionPath(sessionId);
    return this.enqueueForSession(sessionId, async () => {
      try {
        await fs.unlink(targetPath);
        this.log.info({ sessionId }, 'Deleted persisted session');
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') return false;
        throw err;
      }
    });
  }
}
