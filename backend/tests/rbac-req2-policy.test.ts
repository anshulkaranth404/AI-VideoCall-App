import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEETING_DEFAULTS,
  canModerateTarget,
  getEffectiveGlobalPermissions,
  getEffectiveRoomPermissions,
  hasGlobalPermission,
  hasRoomPermission,
} from '../src/auth/rbac.js';
import type { AuthActor } from '../src/auth/types.js';

describe('REQ-2: Centralized RBAC Policy Engine', () => {
  it('grants full global permissions to admin and team-scoped permissions to owner', () => {
    const admin: AuthActor = {
      kind: 'user',
      userId: 'u-admin',
      email: 'admin@example.com',
      displayName: 'Admin',
      globalRole: 'admin',
      teamId: null,
      isActive: true,
    };
    const owner: AuthActor = {
      kind: 'user',
      userId: 'u-owner',
      email: 'owner@example.com',
      displayName: 'Owner',
      globalRole: 'owner',
      teamId: 'team-1',
      isActive: true,
    };

    expect(hasGlobalPermission(admin, 'admin:manage_users')).toBe(true);
    expect(hasGlobalPermission(admin, 'team:manage_tools', { teamId: 'team-1' })).toBe(true);
    expect(hasGlobalPermission(admin, 'sessions:read_all')).toBe(true);

    expect(hasGlobalPermission(owner, 'admin:manage_users')).toBe(false);
    expect(hasGlobalPermission(owner, 'team:manage_members', { teamId: 'team-1' })).toBe(true);
    expect(hasGlobalPermission(owner, 'team:manage_tools', { teamId: 'team-1' })).toBe(true);
    expect(hasGlobalPermission(owner, 'team:manage_tools', { teamId: 'team-2' })).toBe(false);
    expect(hasGlobalPermission(owner, 'rooms:create_team', { teamId: 'team-1' })).toBe(true);
    expect(hasGlobalPermission(owner, 'rooms:create_personal')).toBe(true);
  });

  it('restricts member and guest global permissions accurately', () => {
    const member: AuthActor = {
      kind: 'user',
      userId: 'u-member',
      email: 'member@example.com',
      displayName: 'Member',
      globalRole: 'member',
      teamId: 'team-1',
      isActive: true,
    };
    const guest: AuthActor = {
      kind: 'guest',
      displayName: 'Guest',
      globalRole: 'guest',
      teamId: null,
    };

    expect(hasGlobalPermission(member, 'team:manage_tools', { teamId: 'team-1' })).toBe(false);
    expect(hasGlobalPermission(member, 'team:manage_members', { teamId: 'team-1' })).toBe(false);
    expect(hasGlobalPermission(member, 'rooms:create_team', { teamId: 'team-1' })).toBe(false);
    expect(hasGlobalPermission(member, 'rooms:join_team', { teamId: 'team-1' })).toBe(true);
    expect(hasGlobalPermission(member, 'rooms:join_team', { teamId: 'team-2' })).toBe(false);
    expect(hasGlobalPermission(member, 'personal:manage_tools')).toBe(true);
    expect(hasGlobalPermission(member, 'rooms:create_personal')).toBe(true);

    expect(hasGlobalPermission(guest, 'rooms:join_personal', { authEnabled: true, allowGuestJoin: true })).toBe(true);
    expect(hasGlobalPermission(guest, 'rooms:join_personal', { authEnabled: true, allowGuestJoin: false })).toBe(false);
    expect(hasGlobalPermission(guest, 'rooms:create_personal', { authEnabled: true })).toBe(false);
    expect(hasGlobalPermission(guest, 'rooms:create_personal', { authEnabled: false })).toBe(true);
    expect(hasGlobalPermission(guest, 'rooms:join_team', { teamId: 'team-1' })).toBe(false);
    expect(getEffectiveGlobalPermissions(guest, { authEnabled: true, allowGuestJoin: true })).toEqual([
      'rooms:join_personal',
    ]);
  });

  it('enforces room-scoped permissions across host, moderator, participant, and viewer', () => {
    const strictSettings = {
      ...DEFAULT_MEETING_DEFAULTS,
      allowParticipantScreenShare: false,
      allowParticipantAiControl: false,
    };
    const permissiveSettings = {
      ...DEFAULT_MEETING_DEFAULTS,
      allowParticipantScreenShare: true,
      allowParticipantAiControl: true,
    };

    expect(hasRoomPermission('host', 'room:end', strictSettings)).toBe(true);
    expect(hasRoomPermission('host', 'room:assign_role', strictSettings)).toBe(true);
    expect(hasRoomPermission('moderator', 'room:end', strictSettings)).toBe(false);
    expect(hasRoomPermission('moderator', 'room:assign_role', strictSettings)).toBe(false);
    expect(hasRoomPermission('moderator', 'room:kick', strictSettings)).toBe(true);
    expect(hasRoomPermission('moderator', 'ai:invite', strictSettings)).toBe(true);

    expect(hasRoomPermission('participant', 'media:publish_audio', strictSettings)).toBe(true);
    expect(hasRoomPermission('participant', 'media:publish_screen', strictSettings)).toBe(false);
    expect(hasRoomPermission('participant', 'ai:invite', strictSettings)).toBe(false);
    expect(hasRoomPermission('participant', 'artifacts:dismiss', strictSettings)).toBe(false);

    expect(hasRoomPermission('participant', 'media:publish_screen', permissiveSettings)).toBe(true);
    expect(hasRoomPermission('participant', 'ai:invite', permissiveSettings)).toBe(true);
    expect(hasRoomPermission('participant', 'artifacts:dismiss', permissiveSettings)).toBe(true);

    expect(getEffectiveRoomPermissions('viewer', permissiveSettings)).toEqual(['media:consume']);
    expect(hasRoomPermission('viewer', 'media:publish_audio', permissiveSettings)).toBe(false);
    expect(hasRoomPermission('viewer', 'ai:video_frame', permissiveSettings)).toBe(false);
  });

  it('prevents moderators from moderating host peers', () => {
    expect(canModerateTarget('host', 'moderator')).toBe(true);
    expect(canModerateTarget('host', 'participant')).toBe(true);
    expect(canModerateTarget('host', 'host')).toBe(false);
    expect(canModerateTarget('moderator', 'participant')).toBe(true);
    expect(canModerateTarget('moderator', 'viewer')).toBe(true);
    expect(canModerateTarget('moderator', 'host')).toBe(false);
    expect(canModerateTarget('participant', 'viewer')).toBe(false);
  });
});
