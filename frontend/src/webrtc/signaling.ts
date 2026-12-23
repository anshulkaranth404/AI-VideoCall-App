import { io, type Socket } from 'socket.io-client';
import type { types as mediasoupClientTypes } from 'mediasoup-client';

export type AiAgentState =
  | 'absent'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'standby'
  | 'error';

export type MediaSourceKind = 'mic' | 'webcam' | 'screen' | 'ai-audio';

export type RoomRole = 'host' | 'moderator' | 'participant' | 'viewer';

export interface PeerSummary {
  peerId: string;
  displayName: string;
  roomRole?: RoomRole;
}

export interface ProducerInfo {
  producerId: string;
  peerId: string;
  kind: 'audio' | 'video';
  appData: { source: MediaSourceKind };
  paused?: boolean;
}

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
  artifactCount: number;
  transcriptCount: number;
}

export type AgentVoice = 'default' | 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Aoede';

export interface AgentSummary {
  agentId: string;
  scope: 'personal' | 'team';
  name: string;
  voice: AgentVoice;
  isFallback?: boolean;
}

export interface ActiveAiAgentInfo {
  agentId: string;
  peerId: string;
  name: string;
  voice: AgentVoice;
  state: AiAgentState;
  message?: string;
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

export interface RoomJoinResponse {
  roomId?: string;
  peerId: string;
  rtpCapabilities: mediasoupClientTypes.RtpCapabilities;
  peers: PeerSummary[];
  existingProducers: ProducerInfo[];
  aiState: AiAgentState;
  aiAgents?: ActiveAiAgentInfo[];
  availableAgents?: AgentSummary[];
  bargeInEnabled?: boolean;
  roomRole?: RoomRole;
  permissions?: string[];
  hostPeerId?: string | null;
  meetingType?: 'team' | 'personal';
  teamId?: string | null;
  sessionId?: string;
  artifacts?: CallArtifact[];
  transcript?: TranscriptEntry[];
}

export interface RoomStatusResponse {
  roomId?: string;
  exists?: boolean;
  participantCount: number;
  participants: PeerSummary[];
  aiState: AiAgentState;
  maxParticipants: number;
  meetingType?: 'team' | 'personal';
  teamId?: string | null;
  ownerUserId?: string | null;
  locked?: boolean;
}

export interface TransportCreateResponse {
  id: string;
  iceParameters: mediasoupClientTypes.IceParameters;
  iceCandidates: mediasoupClientTypes.IceCandidate[];
  dtlsParameters: mediasoupClientTypes.DtlsParameters;
  iceServers?: RTCIceServer[];
}

export interface ConsumerCreateResponse {
  consumerId: string;
  producerId: string;
  peerId: string;
  kind: 'audio' | 'video';
  rtpParameters: mediasoupClientTypes.RtpParameters;
  appData: { source: MediaSourceKind };
}

export type AckResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export interface VideoFrameMessage {
  jpegBase64: string;
  source: 'screen' | 'webcam';
  width: number;
  height: number;
  timestamp: number;
}

export interface SignalingEvents {
  'peer:joined': (payload: PeerSummary) => void;
  'peer:left': (payload: { peerId: string }) => void;
  'producer:new': (payload: ProducerInfo) => void;
  'producer:closed': (payload: { producerId: string; peerId: string }) => void;
  'producer:paused': (payload: { producerId: string; peerId: string }) => void;
  'producer:resumed': (payload: { producerId: string; peerId: string }) => void;
  'ai:state': (payload: {
    state: AiAgentState;
    message?: string;
    agents?: ActiveAiAgentInfo[];
  }) => void;
  'ai:barge-in': (payload: { enabled: boolean }) => void;
  'speaker:active': (payload: { peerId: string | null }) => void;
  'session:artifact': (payload: { artifact: CallArtifact }) => void;
  'session:artifact-removed': (payload: { artifactId: string }) => void;
  'session:transcript': (payload: { entry: TranscriptEntry }) => void;
  'ai:tool-status': (payload: ToolStatusEvent) => void;
  'room:role-changed': (payload: { peerId: string; roomRole: RoomRole; permissions: string[] }) => void;
  'room:host-changed': (payload: { hostPeerId: string }) => void;
  'room:muted-by-host': (payload: { mutedByPeerId: string }) => void;
  'room:kicked': (payload: { banned: boolean }) => void;
  'room:ended': (payload: { endedByPeerId: string }) => void;
}

export interface CreateRoomOptions {
  meetingType?: 'team' | 'personal';
  teamId?: string;
  selectedToolConfigIds?: string[];
}

export interface CreateRoomResult {
  roomId: string;
  hostToken?: string;
  meetingType?: 'team' | 'personal';
  teamId?: string | null;
}

export class SignalingClient {
  private socket: Socket | null = null;

  constructor(private readonly url: string = import.meta.env.VITE_SIGNALING_URL || '') {}

  async createRoom(options?: CreateRoomOptions): Promise<CreateRoomResult> {
    const base = this.url ? this.url.replace(/\/$/, '') : '';
    const res = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      ...(options
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(options),
          }
        : {}),
    });
    if (!res.ok) {
      let message = `Unable to create room (${res.status})`;
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body.error?.message) message = body.error.message;
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(message);
    }
    return (await res.json()) as CreateRoomResult;
  }

  async updatePreCallTools(roomId: string, selectedToolConfigIds: string[]): Promise<string[]> {
    const base = this.url ? this.url.replace(/\/$/, '') : '';
    const res = await fetch(`${base}/api/rooms/${encodeURIComponent(roomId)}/precall-tools`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selectedToolConfigIds }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(body.error?.message ?? `Unable to update pre-call tools (${res.status})`);
    }
    const data = (await res.json()) as { selectedToolConfigIds: string[] };
    return data.selectedToolConfigIds;
  }

  async fetchRoomStatus(roomId: string): Promise<RoomStatusResponse> {
    const base = this.url ? this.url.replace(/\/$/, '') : '';
    const res = await fetch(`${base}/api/rooms/${encodeURIComponent(roomId)}/status`);
    if (!res.ok) {
      throw new Error(`Room status request failed (${res.status})`);
    }
    return (await res.json()) as RoomStatusResponse;
  }

  async connectAndJoin(
    displayName: string,
    clientId?: string,
    roomId?: string,
    hostToken?: string,
  ): Promise<RoomJoinResponse> {
    if (!roomId) {
      throw new Error('INVALID_ROOM_ID: Room ID is required');
    }
    if (!this.socket) {
      this.socket = io(this.url || undefined, {
        transports: ['websocket', 'polling'],
      });
    }

    if (!this.socket.connected) {
      await new Promise<void>((resolve, reject) => {
        const sock = this.socket!;
        const onConnect = () => {
          sock.off('connect_error', onError);
          resolve();
        };
        const onError = (err: Error) => {
          sock.off('connect', onConnect);
          reject(err);
        };
        sock.once('connect', onConnect);
        sock.once('connect_error', onError);
      });
    }

    return this.request<RoomJoinResponse>('room:join', {
      roomId,
      displayName,
      ...(clientId ? { clientId } : {}),
      ...(hostToken ? { hostToken } : {}),
    });
  }

  async createTransport(direction: 'send' | 'recv'): Promise<TransportCreateResponse> {
    return this.request<TransportCreateResponse>('transport:create', { direction });
  }

  async connectTransport(
    transportId: string,
    dtlsParameters: mediasoupClientTypes.DtlsParameters,
  ): Promise<void> {
    await this.request('transport:connect', { transportId, dtlsParameters });
  }

  async createProducer(params: {
    transportId: string;
    kind: 'audio' | 'video';
    rtpParameters: mediasoupClientTypes.RtpParameters;
    appData: { source: 'mic' | 'webcam' | 'screen' };
    paused?: boolean;
  }): Promise<{ producerId: string }> {
    return this.request<{ producerId: string }>('producer:create', params);
  }

  async pauseProducer(producerId: string): Promise<void> {
    await this.request('producer:pause', { producerId });
  }

  async resumeProducer(producerId: string): Promise<void> {
    await this.request('producer:resume', { producerId });
  }

  async closeProducer(producerId: string): Promise<void> {
    await this.request('producer:close', { producerId });
  }

  async createConsumer(params: {
    transportId: string;
    producerId: string;
    rtpCapabilities: mediasoupClientTypes.RtpCapabilities;
  }): Promise<ConsumerCreateResponse> {
    return this.request<ConsumerCreateResponse>('consumer:create', params);
  }

  async resumeConsumer(consumerId: string): Promise<void> {
    await this.request('consumer:resume', { consumerId });
  }

  async setPreferredLayers(
    consumerId: string,
    spatialLayer: number,
    temporalLayer?: number,
  ): Promise<void> {
    await this.request('consumer:setPreferredLayers', {
      consumerId,
      spatialLayer,
      temporalLayer,
    });
  }

  async fetchRoomAgents(roomId: string): Promise<{
    scope: 'personal' | 'team';
    maxSimultaneous: number;
    available: AgentSummary[];
    active: ActiveAiAgentInfo[];
  }> {
    const base = this.url ? this.url.replace(/\/$/, '') : '';
    const res = await fetch(`${base}/api/rooms/${encodeURIComponent(roomId)}/agents`);
    if (!res.ok) {
      throw new Error(`Room agents request failed (${res.status})`);
    }
    return (await res.json()) as {
      scope: 'personal' | 'team';
      maxSimultaneous: number;
      available: AgentSummary[];
      active: ActiveAiAgentInfo[];
    };
  }

  async inviteAi(agentId?: string): Promise<{
    aiState: AiAgentState;
    agent?: ActiveAiAgentInfo;
    agents?: ActiveAiAgentInfo[];
  }> {
    return this.request('ai:invite', agentId ? { agentId } : {});
  }

  async removeAi(agentId?: string): Promise<{
    aiState: AiAgentState;
    agents?: ActiveAiAgentInfo[];
  }> {
    return this.request('ai:remove', agentId ? { agentId } : {});
  }

  async setAiStandby(
    standby: boolean,
    agentId?: string,
  ): Promise<{ aiState: AiAgentState; agents?: ActiveAiAgentInfo[] }> {
    return this.request('ai:set-standby', agentId ? { standby, agentId } : { standby });
  }

  async setAiBargeIn(enabled: boolean): Promise<{ bargeInEnabled: boolean }> {
    return this.request<{ bargeInEnabled: boolean }>('ai:set-barge-in', { enabled });
  }

  async dismissArtifact(artifactId: string): Promise<{ artifactId: string }> {
    return this.request<{ artifactId: string }>('session:dismiss-artifact', { artifactId });
  }

  async setPeerRole(
    targetPeerId: string,
    roomRole: 'moderator' | 'participant' | 'viewer',
  ): Promise<{ peerId: string; roomRole: RoomRole; permissions: string[] }> {
    return this.request('room:set-role', { targetPeerId, roomRole });
  }

  async mutePeer(targetPeerId: string): Promise<{ targetPeerId: string }> {
    return this.request('room:mute-peer', { targetPeerId });
  }

  async muteAll(): Promise<Record<string, never>> {
    return this.request('room:mute-all', {});
  }

  async kickPeer(targetPeerId: string, ban = true): Promise<{ targetPeerId: string; banned: boolean }> {
    return this.request('room:kick', { targetPeerId, ban });
  }

  async endMeeting(): Promise<{ ended: boolean }> {
    return this.request('room:end', {});
  }

  sendVideoFrame(frame: VideoFrameMessage): void {
    this.socket?.emit('ai:videoFrame', frame);
  }

  async leave(): Promise<void> {
    if (this.socket?.connected) {
      await this.request('room:leave', {}).catch(() => undefined);
    }
  }

  on<K extends keyof SignalingEvents>(event: K, listener: SignalingEvents[K]): void {
    this.socket?.on(event as string, listener as (...args: unknown[]) => void);
  }

  off<K extends keyof SignalingEvents>(event: K, listener: SignalingEvents[K]): void {
    this.socket?.off(event as string, listener as (...args: unknown[]) => void);
  }

  disconnect(): void {
    this.socket?.disconnect();
    this.socket = null;
  }

  private request<T>(event: string, payload: unknown): Promise<T> {
    if (!this.socket) {
      return Promise.reject(new Error('Signaling socket not connected'));
    }
    return new Promise<T>((resolve, reject) => {
      this.socket!.emit(event, payload, (res: AckResult<T>) => {
        if (res.ok) {
          resolve(res.data);
        } else {
          reject(new Error(`${res.error.code}: ${res.error.message}`));
        }
      });
    });
  }
}
