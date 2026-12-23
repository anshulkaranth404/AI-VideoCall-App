import type { MeetingDefaults } from '../auth/types.js';

export interface TeamRecord {
  teamId: string;
  name: string;
  ownerUserId: string | null;
  settings: MeetingDefaults;
  createdAt: number;
  updatedAt: number;
}

export interface TeamMemberRecord {
  memberId: string;
  teamId: string;
  teamName: string;
  name: string;
  number: string;
  email: string;
  userId: string | null;
  createdAt: number;
  updatedAt: number;
}
