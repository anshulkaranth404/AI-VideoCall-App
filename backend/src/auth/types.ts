export type PersistedGlobalRole = 'admin' | 'owner' | 'member';
export type GlobalRole = PersistedGlobalRole | 'guest';

export type RoomRole = 'host' | 'moderator' | 'participant' | 'viewer';
export type MeetingType = 'team' | 'personal';

export type BuiltInToolId = 'generate_card' | 'summarize_transcript';

export interface MeetingDefaults {
  enabledBuiltInTools: BuiltInToolId[];
  aiBargeInEnabled: boolean;
  aiStandbyOnJoin: boolean;
  allowParticipantScreenShare: boolean;
  allowParticipantAiControl: boolean;
  defaultJoinRole: 'participant' | 'viewer';
  locked: boolean;
}

export type GlobalPermission =
  | 'admin:manage_users'
  | 'admin:manage_teams'
  | 'team:manage_members'
  | 'team:manage_tools'
  | 'team:manage_settings'
  | 'rooms:create_team'
  | 'rooms:join_team'
  | 'personal:manage_tools'
  | 'personal:manage_settings'
  | 'rooms:create_personal'
  | 'rooms:join_personal'
  | 'sessions:read_all'
  | 'sessions:delete_any'
  | 'sessions:read_team'
  | 'sessions:delete_team'
  | 'sessions:read_own'
  | 'sessions:delete_own';

export type RoomPermission =
  | 'media:consume'
  | 'media:publish_audio'
  | 'media:publish_video'
  | 'media:publish_screen'
  | 'ai:video_frame'
  | 'ai:invite'
  | 'ai:remove'
  | 'ai:configure'
  | 'artifacts:dismiss'
  | 'room:mute_peer'
  | 'room:mute_all'
  | 'room:stop_share'
  | 'room:kick'
  | 'room:assign_role'
  | 'room:transfer_host'
  | 'room:manage_settings'
  | 'room:end';

export interface UserRecord {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  globalRole: PersistedGlobalRole;
  teamId: string | null;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number;
}

export interface StoredUserRecord extends UserRecord {
  passwordHash: string | null;
}

export interface AuthSessionRecord {
  sessionId: string;
  tokenHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  userAgent?: string;
  ipAddress?: string;
}

export type AuthActor =
  | {
      kind: 'user';
      userId: string;
      email: string;
      displayName: string;
      avatarUrl?: string;
      globalRole: PersistedGlobalRole;
      teamId: string | null;
      isActive: boolean;
      sessionId?: string;
    }
  | {
      kind: 'guest';
      displayName: string;
      globalRole: 'guest';
      teamId: null;
    };
