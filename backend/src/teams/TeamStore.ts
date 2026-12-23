import type { MeetingDefaults } from '../auth/types.js';
import { RoomError } from '../mediasoup/RoomManager.js';
import type { TeamMemberRecord, TeamRecord } from './types.js';

export class TeamStoreError extends RoomError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'TeamStoreError';
  }
}

export interface CreateTeamInput {
  name: string;
  ownerUserId?: string | null;
  settings?: Partial<MeetingDefaults>;
  now: number;
}

export interface UpdateTeamPatch {
  name?: string;
  ownerUserId?: string | null;
  settings?: Partial<MeetingDefaults>;
  now: number;
}

export interface CreateTeamMemberInput {
  teamId: string;
  teamName: string;
  name: string;
  number: string;
  email: string;
  userId?: string | null;
  now: number;
}

export interface UpdateTeamMemberPatch {
  name?: string;
  number?: string;
  email?: string;
  now: number;
}

export interface TeamListFilter {
  query?: string;
  limit?: number;
  offset?: number;
}

export interface TeamMemberFilter {
  teamId: string;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface TeamStore {
  createTeam(input: CreateTeamInput): Promise<TeamRecord>;
  getTeamById(teamId: string): Promise<TeamRecord | null>;
  getTeamByName(name: string): Promise<TeamRecord | null>;
  listTeams(filter?: TeamListFilter): Promise<{ teams: TeamRecord[]; total: number }>;
  updateTeam(teamId: string, patch: UpdateTeamPatch): Promise<TeamRecord>;
  deleteTeam(teamId: string): Promise<boolean>;

  createMember(input: CreateTeamMemberInput): Promise<TeamMemberRecord>;
  getMemberById(teamId: string, memberId: string): Promise<TeamMemberRecord | null>;
  getMemberByEmail(email: string): Promise<TeamMemberRecord | null>;
  listMembers(filter: TeamMemberFilter): Promise<{ members: TeamMemberRecord[]; total: number }>;
  updateMember(
    teamId: string,
    memberId: string,
    patch: UpdateTeamMemberPatch,
  ): Promise<TeamMemberRecord>;
  deleteMember(teamId: string, memberId: string): Promise<boolean>;
  linkUserToMemberByEmail(
    email: string,
    userId: string,
    now: number,
  ): Promise<TeamMemberRecord | null>;
}
