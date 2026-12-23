import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileTeamStore } from '../src/teams/FileTeamStore.js';
import { TeamStoreError } from '../src/teams/TeamStore.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-teamstore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('REQ-4: Database-Ready TeamStore & FileTeamStore', () => {
  it('supports Team CRUD with unique normalized names and default MeetingDefaults', async () => {
    const dir = await makeTempDir();
    const store = new FileTeamStore(dir);

    const team = await store.createTeam({
      name: 'Platform Engineering',
      ownerUserId: 'u-owner-1',
      settings: { aiBargeInEnabled: true },
      now: 1000,
    });
    expect(team.name).toBe('Platform Engineering');
    expect(team.ownerUserId).toBe('u-owner-1');
    expect(team.settings.aiBargeInEnabled).toBe(true);
    expect(team.settings.allowParticipantScreenShare).toBe(true);

    await expect(
      store.createTeam({ name: '  platform engineering ', now: 1100 }),
    ).rejects.toThrow(TeamStoreError);

    expect((await store.getTeamById(team.teamId))?.name).toBe('Platform Engineering');
    expect((await store.getTeamByName('PLATFORM ENGINEERING'))?.teamId).toBe(team.teamId);

    const updated = await store.updateTeam(team.teamId, {
      name: 'Core Platform',
      settings: { locked: true },
      now: 1200,
    });
    expect(updated.name).toBe('Core Platform');
    expect(updated.settings.locked).toBe(true);

    const listed = await store.listTeams({ query: 'core' });
    expect(listed.total).toBe(1);
    expect(listed.teams[0].teamId).toBe(team.teamId);

    expect(await store.deleteTeam(team.teamId)).toBe(true);
    expect(await store.getTeamById(team.teamId)).toBeNull();
  });

  it('supports TeamMemberRecord CRUD (name, number, email, teamName), 1-team-per-email uniqueness, and user email linking', async () => {
    const dir = await makeTempDir();
    const store = new FileTeamStore(dir);

    const teamA = await store.createTeam({ name: 'Alpha Team', now: 100 });
    const teamB = await store.createTeam({ name: 'Beta Team', now: 100 });

    const m1 = await store.createMember({
      teamId: teamA.teamId,
      teamName: teamA.name,
      name: 'Priya',
      number: '+91-9876543210',
      email: ' Priya@Alpha.io ',
      now: 200,
    });
    expect(m1.email).toBe('priya@alpha.io');
    expect(m1.teamName).toBe('Alpha Team');
    expect(m1.number).toBe('+91-9876543210');
    expect(m1.userId).toBeNull();

    // Enforce 1 team per email across teams
    await expect(
      store.createMember({
        teamId: teamB.teamId,
        teamName: teamB.name,
        name: 'Priya Dup',
        number: '123',
        email: 'priya@alpha.io',
        now: 250,
      }),
    ).rejects.toMatchObject({ code: 'MEMBER_EMAIL_CONFLICT' });

    // Link userId on user signup/login
    const linked = await store.linkUserToMemberByEmail('PRIYA@alpha.io', 'user-priya', 300);
    expect(linked?.userId).toBe('user-priya');

    const fetched = await store.getMemberById(teamA.teamId, m1.memberId);
    expect(fetched?.userId).toBe('user-priya');

    // Update member name/number/email
    const updated = await store.updateMember(teamA.teamId, m1.memberId, {
      name: 'Priya S',
      number: '555-0199',
      now: 400,
    });
    expect(updated.name).toBe('Priya S');
    expect(updated.number).toBe('555-0199');

    // Team rename propagates teamName to members
    await store.updateTeam(teamA.teamId, { name: 'Alpha Prime', now: 450 });
    const listRes = await store.listMembers({ teamId: teamA.teamId, query: '555' });
    expect(listRes.total).toBe(1);
    expect(listRes.members[0].teamName).toBe('Alpha Prime');

    // Delete member
    expect(await store.deleteMember(teamA.teamId, m1.memberId)).toBe(true);
    expect(await store.getMemberByEmail('priya@alpha.io')).toBeNull();
  });
});
