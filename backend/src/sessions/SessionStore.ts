import type { CallSession, CallSessionSummary } from './types.js';

export interface SessionListFilter {
  roomId?: string;
  teamId?: string;
  accessibleByUserId?: string;
  ownerTeamId?: string;
  limit?: number;
  offset?: number;
}

export interface SessionStore {
  save(session: CallSession): Promise<void>;
  get(sessionId: string): Promise<CallSession | null>;
  list(filter?: SessionListFilter): Promise<CallSessionSummary[]>;
  delete(sessionId: string): Promise<boolean>;
}
