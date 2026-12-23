import type {
  AuthActor,
  GlobalPermission,
  GlobalRole,
  MeetingDefaults,
  RoomPermission,
  RoomRole,
} from './types.js';

export const DEFAULT_MEETING_DEFAULTS: MeetingDefaults = {
  enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
  aiBargeInEnabled: false,
  aiStandbyOnJoin: false,
  allowParticipantScreenShare: true,
  allowParticipantAiControl: true,
  defaultJoinRole: 'participant',
  locked: false,
};

export const ALL_GLOBAL_PERMISSIONS: readonly GlobalPermission[] = [
  'admin:manage_users',
  'admin:manage_teams',
  'team:manage_members',
  'team:manage_tools',
  'team:manage_settings',
  'rooms:create_team',
  'rooms:join_team',
  'personal:manage_tools',
  'personal:manage_settings',
  'rooms:create_personal',
  'rooms:join_personal',
  'sessions:read_all',
  'sessions:delete_any',
  'sessions:read_team',
  'sessions:delete_team',
  'sessions:read_own',
  'sessions:delete_own',
];

export const ALL_ROOM_PERMISSIONS: readonly RoomPermission[] = [
  'media:consume',
  'media:publish_audio',
  'media:publish_video',
  'media:publish_screen',
  'ai:video_frame',
  'ai:invite',
  'ai:remove',
  'ai:configure',
  'artifacts:dismiss',
  'room:mute_peer',
  'room:mute_all',
  'room:stop_share',
  'room:kick',
  'room:assign_role',
  'room:transfer_host',
  'room:manage_settings',
  'room:end',
];

export const GLOBAL_ROLE_PERMISSIONS: Record<GlobalRole, readonly GlobalPermission[]> = {
  admin: ALL_GLOBAL_PERMISSIONS,
  owner: [
    'team:manage_members',
    'team:manage_tools',
    'team:manage_settings',
    'rooms:create_team',
    'rooms:join_team',
    'personal:manage_tools',
    'personal:manage_settings',
    'rooms:create_personal',
    'rooms:join_personal',
    'sessions:read_team',
    'sessions:delete_team',
    'sessions:read_own',
    'sessions:delete_own',
  ],
  member: [
    'rooms:join_team',
    'personal:manage_tools',
    'personal:manage_settings',
    'rooms:create_personal',
    'rooms:join_personal',
    'sessions:read_team',
    'sessions:read_own',
    'sessions:delete_own',
  ],
  guest: ['rooms:join_personal'],
};

export const ROOM_ROLE_PERMISSIONS: Record<RoomRole, readonly RoomPermission[]> = {
  host: ALL_ROOM_PERMISSIONS,
  moderator: [
    'media:consume',
    'media:publish_audio',
    'media:publish_video',
    'media:publish_screen',
    'ai:video_frame',
    'ai:invite',
    'ai:remove',
    'ai:configure',
    'artifacts:dismiss',
    'room:mute_peer',
    'room:mute_all',
    'room:stop_share',
    'room:kick',
  ],
  participant: [
    'media:consume',
    'media:publish_audio',
    'media:publish_video',
    'media:publish_screen',
    'ai:video_frame',
    'ai:invite',
    'ai:remove',
    'ai:configure',
    'artifacts:dismiss',
  ],
  viewer: ['media:consume'],
};

export interface GlobalPermissionContext {
  teamId?: string;
  authEnabled?: boolean;
  allowGuestJoin?: boolean;
}

const TEAM_SCOPED_PERMISSIONS = new Set<GlobalPermission>([
  'team:manage_members',
  'team:manage_tools',
  'team:manage_settings',
  'rooms:create_team',
  'rooms:join_team',
  'sessions:read_team',
  'sessions:delete_team',
]);

export function hasGlobalPermission(
  actor: AuthActor,
  permission: GlobalPermission,
  context: GlobalPermissionContext = {},
): boolean {
  if (actor.kind === 'user' && !actor.isActive) {
    return false;
  }

  const authEnabled = context.authEnabled ?? true;
  const allowGuestJoin = context.allowGuestJoin ?? true;

  if (actor.globalRole === 'guest') {
    if (!authEnabled && (permission === 'rooms:create_personal' || permission === 'rooms:join_personal')) {
      return true;
    }
    if (permission === 'rooms:join_personal') {
      return allowGuestJoin;
    }
    return false;
  }

  const baseAllowed = GLOBAL_ROLE_PERMISSIONS[actor.globalRole].includes(permission);
  if (!baseAllowed) {
    return false;
  }

  if (actor.globalRole !== 'admin' && TEAM_SCOPED_PERMISSIONS.has(permission)) {
    if (!actor.teamId) return false;
    if (context.teamId !== undefined && actor.teamId !== context.teamId) {
      return false;
    }
  }

  return true;
}

export function getEffectiveGlobalPermissions(
  actor: AuthActor,
  context: GlobalPermissionContext = {},
): GlobalPermission[] {
  return ALL_GLOBAL_PERMISSIONS.filter((perm) => hasGlobalPermission(actor, perm, context));
}

export function hasRoomPermission(
  roomRole: RoomRole,
  permission: RoomPermission,
  settings: MeetingDefaults = DEFAULT_MEETING_DEFAULTS,
): boolean {
  if (!ROOM_ROLE_PERMISSIONS[roomRole].includes(permission)) {
    return false;
  }

  if (roomRole === 'participant') {
    if (permission === 'media:publish_screen') {
      return settings.allowParticipantScreenShare;
    }
    if (
      permission === 'ai:invite' ||
      permission === 'ai:remove' ||
      permission === 'ai:configure' ||
      permission === 'artifacts:dismiss'
    ) {
      return settings.allowParticipantAiControl;
    }
  }

  return true;
}

export function getEffectiveRoomPermissions(
  roomRole: RoomRole,
  settings: MeetingDefaults = DEFAULT_MEETING_DEFAULTS,
): RoomPermission[] {
  return ALL_ROOM_PERMISSIONS.filter((perm) => hasRoomPermission(roomRole, perm, settings));
}

export function canModerateTarget(actorRole: RoomRole, targetRole: RoomRole): boolean {
  if (actorRole === 'host') {
    return targetRole !== 'host';
  }
  if (actorRole === 'moderator') {
    return targetRole === 'participant' || targetRole === 'viewer';
  }
  return false;
}
