import crypto from 'node:crypto';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import { SessionStoreError } from './FileSessionStore.js';
import type { SessionListFilter, SessionStore } from './SessionStore.js';
import type {
  CallArtifact,
  CallSession,
  CallSessionSummary,
  TranscriptEntry,
} from './types.js';

export interface SessionManagerCallbacks {
  onArtifactAdded?: (artifact: CallArtifact, roomId: string) => void;
  onArtifactRemoved?: (artifactId: string, roomId: string) => void;
  onTranscriptEntry?: (entry: TranscriptEntry, roomId: string) => void;
}

export interface SessionManagerDeps {
  store: SessionStore;
  logger?: AppLogger;
  callbacks?: SessionManagerCallbacks;
}

/**
 * Coordinates concurrent room call sessions (participants, artifacts, transcripts, and finalization).
 */
export class SessionManager {
  private readonly log: AppLogger;
  private readonly activeSessions = new Map<string, CallSession>();
  private readonly finalizingSessionIds = new Set<string>();

  constructor(private readonly deps: SessionManagerDeps) {
    this.log = createComponentLogger(deps.logger ?? createSilentLogger(), 'session.store');
  }

  getActiveSession(roomId = 'default'): CallSession | null {
    return this.activeSessions.get(roomId) ?? null;
  }

  async ensureActiveSession(
    participantName?: string,
    roomId = 'default',
    metadata?: {
      meetingType?: 'team' | 'personal';
      teamId?: string;
      ownerUserId?: string;
      userId?: string;
    },
  ): Promise<CallSession> {
    let session = this.activeSessions.get(roomId);
    if (!session) {
      session = {
        sessionId: crypto.randomUUID(),
        roomId,
        status: 'active',
        startedAt: Date.now(),
        endedAt: null,
        participants: [],
        meetingType: metadata?.meetingType ?? 'personal',
        ...(metadata?.teamId ? { teamId: metadata.teamId } : {}),
        ...(metadata?.ownerUserId ? { ownerUserId: metadata.ownerUserId } : {}),
        participantUserIds: [],
        artifacts: [],
        transcript: [],
      };
      this.activeSessions.set(roomId, session);
      this.log.info({ sessionId: session.sessionId, roomId }, 'Started new call session');
    } else if (metadata) {
      if (metadata.meetingType && !session.meetingType) {
        session.meetingType = metadata.meetingType;
      }
      if (metadata.teamId && !session.teamId) {
        session.teamId = metadata.teamId;
      }
      if (metadata.ownerUserId && !session.ownerUserId) {
        session.ownerUserId = metadata.ownerUserId;
      }
    }

    const cleanName = participantName?.trim();
    if (cleanName && !session.participants.includes(cleanName)) {
      session.participants.push(cleanName);
    }

    if (metadata?.userId) {
      const list = session.participantUserIds ?? [];
      if (!list.includes(metadata.userId)) {
        list.push(metadata.userId);
      }
      session.participantUserIds = list;
    }

    await this.deps.store.save(session);
    return session;
  }

  async addArtifact(artifact: CallArtifact, roomId = 'default'): Promise<CallArtifact> {
    const session = await this.ensureActiveSession(undefined, roomId);
    const existingById = session.artifacts.find((a) => a.id === artifact.id);
    if (existingById) {
      return existingById;
    }
    if (artifact.sourceTool === 'generate_card' || artifact.sourceTool === 'present_artifact') {
      const normalizedTitle = artifact.title.trim().toLowerCase();
      const existingByTitle = session.artifacts.find(
        (a) => a.title.trim().toLowerCase() === normalizedTitle,
      );
      if (existingByTitle) {
        this.log.debug(
          { artifactId: existingByTitle.id, title: artifact.title, roomId },
          'Skipped duplicate generated card matching active Workspace item title',
        );
        return existingByTitle;
      }
    }
    session.artifacts.push(artifact);
    await this.deps.store.save(session);
    this.deps.callbacks?.onArtifactAdded?.(artifact, roomId);
    return artifact;
  }

  async dismissArtifact(artifactId: string, roomId = 'default'): Promise<boolean> {
    const session = this.activeSessions.get(roomId);
    if (!session) return false;
    const before = session.artifacts.length;
    session.artifacts = session.artifacts.filter((a) => a.id !== artifactId);
    if (session.artifacts.length === before) return false;

    await this.deps.store.save(session);
    this.deps.callbacks?.onArtifactRemoved?.(artifactId, roomId);
    return true;
  }

  async addTranscriptEntry(entry: TranscriptEntry, roomId = 'default'): Promise<TranscriptEntry> {
    if (!entry.final) {
      this.deps.callbacks?.onTranscriptEntry?.(entry, roomId);
      return entry;
    }

    const session = await this.ensureActiveSession(undefined, roomId);
    const existingIdx = session.transcript.findIndex((t) => t.id === entry.id);
    if (existingIdx >= 0) {
      session.transcript[existingIdx] = entry;
    } else {
      session.transcript.push(entry);
    }
    session.transcript.sort((a, b) => a.timestamp - b.timestamp);
    await this.deps.store.save(session);
    this.deps.callbacks?.onTranscriptEntry?.(entry, roomId);
    return entry;
  }

  async finalizeActiveSession(roomId = 'default'): Promise<CallSession | null> {
    const session = this.activeSessions.get(roomId);
    if (!session) return null;

    this.activeSessions.delete(roomId);
    this.finalizingSessionIds.add(session.sessionId);

    session.status = 'finalizing';
    session.endedAt = Date.now();
    await this.deps.store.save(session);

    try {
      session.status = 'ended';
      await this.deps.store.save(session);
      this.log.info(
        {
          sessionId: session.sessionId,
          roomId,
          artifactCount: session.artifacts.length,
        },
        'Finalized call session',
      );
      return session;
    } finally {
      this.finalizingSessionIds.delete(session.sessionId);
    }
  }

  async finalizeAllActiveSessions(): Promise<void> {
    const roomIds = Array.from(this.activeSessions.keys());
    await Promise.all(roomIds.map((roomId) => this.finalizeActiveSession(roomId)));
  }

  async listSessions(filter?: SessionListFilter): Promise<CallSessionSummary[]> {
    return this.deps.store.list(filter);
  }

  async getSession(sessionId: string): Promise<CallSession | null> {
    for (const active of this.activeSessions.values()) {
      if (active.sessionId === sessionId) {
        return active;
      }
    }
    return this.deps.store.get(sessionId);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const isActive = Array.from(this.activeSessions.values()).some(
      (s) => s.sessionId === sessionId,
    );
    if (isActive || this.finalizingSessionIds.has(sessionId)) {
      throw new SessionStoreError(
        'SESSION_ACTIVE',
        'Cannot delete a call session that is currently active or finalizing',
      );
    }
    return this.deps.store.delete(sessionId);
  }
}
