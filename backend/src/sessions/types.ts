export type ArtifactBadgeTone = 'neutral' | 'info' | 'warning' | 'danger' | 'success';

export interface ArtifactBadge {
  label: string;
  tone?: ArtifactBadgeTone;
}

export interface ArtifactField {
  label: string;
  value: string;
}

export interface CallArtifact {
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  badges?: ArtifactBadge[];
  sourceTool: string;
  summary?: string;
  fields?: ArtifactField[];
  bodyMarkdown?: string;
  rawData?: Record<string, unknown>;
  createdAt: number;
}

export interface TranscriptEntry {
  id: string;
  speaker: string;
  role: 'user' | 'ai';
  text: string;
  timestamp: number;
  final: boolean;
}

export type CallSessionStatus = 'active' | 'finalizing' | 'ended';

export interface CallSession {
  sessionId: string;
  roomId: string;
  status: CallSessionStatus;
  startedAt: number;
  endedAt: number | null;
  participants: string[];
  meetingType?: 'team' | 'personal';
  teamId?: string;
  ownerUserId?: string;
  participantUserIds?: string[];
  artifacts: CallArtifact[];
  transcript: TranscriptEntry[];
}

export interface CallSessionSummary {
  sessionId: string;
  roomId: string;
  status: CallSessionStatus;
  startedAt: number;
  endedAt: number | null;
  participants: string[];
  meetingType?: 'team' | 'personal';
  teamId?: string;
  ownerUserId?: string;
  participantUserIds?: string[];
  artifactCount: number;
  transcriptCount: number;
}

export interface ToolStatusEvent {
  callId: string;
  toolName: string;
  displayName: string;
  status: 'running' | 'completed' | 'error' | 'cancelled';
  message?: string;
  agentId?: string;
  agentName?: string;
}
