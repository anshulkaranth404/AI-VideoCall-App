import crypto from 'node:crypto';
import path from 'node:path';
import { DEFAULT_MEETING_DEFAULTS } from '../auth/rbac.js';
import { AtomicJsonFile } from '../storage/atomicJson.js';
import {
  TeamStoreError,
  type CreateTeamInput,
  type CreateTeamMemberInput,
  type TeamListFilter,
  type TeamMemberFilter,
  type TeamStore,
  type UpdateTeamMemberPatch,
  type UpdateTeamPatch,
} from './TeamStore.js';
import type { TeamMemberRecord, TeamRecord } from './types.js';

interface PersistedTeamData {
  teams: TeamRecord[];
  members: TeamMemberRecord[];
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function cloneTeam(team: TeamRecord): TeamRecord {
  return {
    ...team,
    settings: {
      ...team.settings,
      enabledBuiltInTools: [...team.settings.enabledBuiltInTools],
    },
  };
}

export class FileTeamStore implements TeamStore {
  private readonly file: AtomicJsonFile<PersistedTeamData>;

  constructor(dataDir: string) {
    this.file = new AtomicJsonFile<PersistedTeamData>(
      path.join(dataDir, 'teams.json'),
      () => ({ teams: [], members: [] }),
    );
  }

  async createTeam(input: CreateTeamInput): Promise<TeamRecord> {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new TeamStoreError('INVALID_TEAM_NAME', 'Team name is required');
    }

    return this.file.update((current) => {
      if (current.teams.some((t) => normalizeName(t.name) === normalizeName(cleanName))) {
        throw new TeamStoreError('TEAM_NAME_CONFLICT', `Team "${cleanName}" already exists`);
      }

      const team: TeamRecord = {
        teamId: crypto.randomUUID(),
        name: cleanName,
        ownerUserId: input.ownerUserId ?? null,
        settings: {
          ...DEFAULT_MEETING_DEFAULTS,
          ...input.settings,
          enabledBuiltInTools: [
            ...(input.settings?.enabledBuiltInTools ?? DEFAULT_MEETING_DEFAULTS.enabledBuiltInTools),
          ],
        },
        createdAt: input.now,
        updatedAt: input.now,
      };

      return {
        next: { ...current, teams: [...current.teams, team] },
        result: cloneTeam(team),
      };
    });
  }

  async getTeamById(teamId: string): Promise<TeamRecord | null> {
    const data = await this.file.read();
    const found = data.teams.find((t) => t.teamId === teamId);
    return found ? cloneTeam(found) : null;
  }

  async getTeamByName(name: string): Promise<TeamRecord | null> {
    const normalized = normalizeName(name);
    const data = await this.file.read();
    const found = data.teams.find((t) => normalizeName(t.name) === normalized);
    return found ? cloneTeam(found) : null;
  }

  async listTeams(
    filter: TeamListFilter = {},
  ): Promise<{ teams: TeamRecord[]; total: number }> {
    const data = await this.file.read();
    const query = filter.query?.trim().toLowerCase();

    const filtered = data.teams.filter((t) => {
      if (!query) return true;
      return t.name.toLowerCase().includes(query);
    });
    filtered.sort((a, b) => a.createdAt - b.createdAt);

    const offset = Math.max(0, filter.offset ?? 0);
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    return {
      teams: filtered.slice(offset, offset + limit).map(cloneTeam),
      total: filtered.length,
    };
  }

  async updateTeam(teamId: string, patch: UpdateTeamPatch): Promise<TeamRecord> {
    return this.file.update((current) => {
      const idx = current.teams.findIndex((t) => t.teamId === teamId);
      if (idx === -1) {
        throw new TeamStoreError('TEAM_NOT_FOUND', `Team not found: ${teamId}`);
      }

      const existing = current.teams[idx];
      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (!nextName) {
        throw new TeamStoreError('INVALID_TEAM_NAME', 'Team name is required');
      }
      if (
        patch.name !== undefined &&
        current.teams.some(
          (t) => t.teamId !== teamId && normalizeName(t.name) === normalizeName(nextName),
        )
      ) {
        throw new TeamStoreError('TEAM_NAME_CONFLICT', `Team "${nextName}" already exists`);
      }

      const updated: TeamRecord = {
        ...existing,
        name: nextName,
        ownerUserId:
          patch.ownerUserId !== undefined ? patch.ownerUserId : existing.ownerUserId,
        settings: {
          ...existing.settings,
          ...patch.settings,
          enabledBuiltInTools: [
            ...(patch.settings?.enabledBuiltInTools ?? existing.settings.enabledBuiltInTools),
          ],
        },
        updatedAt: patch.now,
      };

      const teams = [...current.teams];
      teams[idx] = updated;

      const members =
        nextName !== existing.name
          ? current.members.map((m) =>
              m.teamId === teamId ? { ...m, teamName: nextName, updatedAt: patch.now } : m,
            )
          : current.members;

      return {
        next: { teams, members },
        result: cloneTeam(updated),
      };
    });
  }

  async deleteTeam(teamId: string): Promise<boolean> {
    return this.file.update((current) => {
      const exists = current.teams.some((t) => t.teamId === teamId);
      if (!exists) {
        return { next: current, result: false };
      }
      return {
        next: {
          teams: current.teams.filter((t) => t.teamId !== teamId),
          members: current.members.filter((m) => m.teamId !== teamId),
        },
        result: true,
      };
    });
  }

  async createMember(input: CreateTeamMemberInput): Promise<TeamMemberRecord> {
    const cleanEmail = normalizeEmail(input.email);
    const cleanName = input.name.trim();
    const cleanNumber = input.number.trim();
    if (!cleanName || !cleanEmail) {
      throw new TeamStoreError('INVALID_MEMBER_INPUT', 'Member name and email are required');
    }

    return this.file.update((current) => {
      const team = current.teams.find((t) => t.teamId === input.teamId);
      if (!team) {
        throw new TeamStoreError('TEAM_NOT_FOUND', `Team not found: ${input.teamId}`);
      }
      if (current.members.some((m) => normalizeEmail(m.email) === cleanEmail)) {
        throw new TeamStoreError(
          'MEMBER_EMAIL_CONFLICT',
          `Email "${cleanEmail}" is already provisioned in a team`,
        );
      }

      const member: TeamMemberRecord = {
        memberId: crypto.randomUUID(),
        teamId: team.teamId,
        teamName: input.teamName.trim() || team.name,
        name: cleanName,
        number: cleanNumber,
        email: cleanEmail,
        userId: input.userId ?? null,
        createdAt: input.now,
        updatedAt: input.now,
      };

      return {
        next: { ...current, members: [...current.members, member] },
        result: { ...member },
      };
    });
  }

  async getMemberById(teamId: string, memberId: string): Promise<TeamMemberRecord | null> {
    const data = await this.file.read();
    const found = data.members.find((m) => m.teamId === teamId && m.memberId === memberId);
    return found ? { ...found } : null;
  }

  async getMemberByEmail(email: string): Promise<TeamMemberRecord | null> {
    const normalized = normalizeEmail(email);
    const data = await this.file.read();
    const found = data.members.find((m) => normalizeEmail(m.email) === normalized);
    return found ? { ...found } : null;
  }

  async listMembers(
    filter: TeamMemberFilter,
  ): Promise<{ members: TeamMemberRecord[]; total: number }> {
    const data = await this.file.read();
    const query = filter.query?.trim().toLowerCase();

    const filtered = data.members.filter((m) => {
      if (m.teamId !== filter.teamId) return false;
      if (!query) return true;
      return (
        m.name.toLowerCase().includes(query) ||
        m.email.toLowerCase().includes(query) ||
        m.number.toLowerCase().includes(query)
      );
    });
    filtered.sort((a, b) => a.createdAt - b.createdAt);

    const offset = Math.max(0, filter.offset ?? 0);
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    return {
      members: filtered.slice(offset, offset + limit).map((m) => ({ ...m })),
      total: filtered.length,
    };
  }

  async updateMember(
    teamId: string,
    memberId: string,
    patch: UpdateTeamMemberPatch,
  ): Promise<TeamMemberRecord> {
    return this.file.update((current) => {
      const idx = current.members.findIndex(
        (m) => m.teamId === teamId && m.memberId === memberId,
      );
      if (idx === -1) {
        throw new TeamStoreError('MEMBER_NOT_FOUND', `Member not found: ${memberId}`);
      }

      const existing = current.members[idx];
      const nextEmail = patch.email !== undefined ? normalizeEmail(patch.email) : existing.email;
      if (
        patch.email !== undefined &&
        current.members.some(
          (m) => m.memberId !== memberId && normalizeEmail(m.email) === nextEmail,
        )
      ) {
        throw new TeamStoreError(
          'MEMBER_EMAIL_CONFLICT',
          `Email "${nextEmail}" is already provisioned in a team`,
        );
      }

      const updated: TeamMemberRecord = {
        ...existing,
        name: patch.name !== undefined ? patch.name.trim() : existing.name,
        number: patch.number !== undefined ? patch.number.trim() : existing.number,
        email: nextEmail,
        updatedAt: patch.now,
      };
      const members = [...current.members];
      members[idx] = updated;

      return {
        next: { ...current, members },
        result: { ...updated },
      };
    });
  }

  async deleteMember(teamId: string, memberId: string): Promise<boolean> {
    return this.file.update((current) => {
      const before = current.members.length;
      const members = current.members.filter(
        (m) => !(m.teamId === teamId && m.memberId === memberId),
      );
      if (members.length === before) {
        return { next: current, result: false };
      }
      return {
        next: { ...current, members },
        result: true,
      };
    });
  }

  async linkUserToMemberByEmail(
    email: string,
    userId: string,
    now: number,
  ): Promise<TeamMemberRecord | null> {
    const normalized = normalizeEmail(email);
    return this.file.update((current) => {
      const idx = current.members.findIndex((m) => normalizeEmail(m.email) === normalized);
      if (idx === -1) {
        return { next: current, result: null };
      }
      const members = [...current.members];
      members[idx] = {
        ...members[idx],
        userId,
        updatedAt: now,
      };
      return {
        next: { ...current, members },
        result: { ...members[idx] },
      };
    });
  }
}
