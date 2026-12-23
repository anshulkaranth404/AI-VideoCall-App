import { DEFAULT_MEETING_DEFAULTS } from '../auth/rbac.js';
import type { MeetingDefaults, MeetingType, RoomRole } from '../auth/types.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

export type AiAgentState =
  | 'absent'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'standby'
  | 'error';

export type MediaSourceKind = 'mic' | 'webcam' | 'screen' | 'ai-audio';

export interface StoredPeer {
  peerId: string;
  displayName: string;
  clientId?: string;
  userId?: string;
  roomRole?: RoomRole;
  joinedAt?: number;
}

export interface RoomMeetingConfig {
  meetingType: MeetingType;
  teamId?: string;
  ownerUserId?: string;
  hostToken?: string;
  selectedToolConfigIds: string[];
  settings: MeetingDefaults;
}

export interface RoomBanRecord {
  key: string;
  reason?: string;
  bannedByPeerId: string;
  bannedAt: number;
}

export interface StoredProducer {
  producerId: string;
  peerId: string;
  kind: 'audio' | 'video';
  appData: { source: MediaSourceKind };
  paused?: boolean;
}

/**
 * Room state storage abstraction enabling seamless transition from
 * single-node in-memory state to Redis-backed multi-node state.
 */
export interface RoomStore {
  addPeer(peer: StoredPeer): Promise<void>;
  removePeer(peerId: string): Promise<void>;
  getPeer(peerId: string): Promise<StoredPeer | undefined>;
  listPeers(): Promise<StoredPeer[]>;
  addProducer(producer: StoredProducer): Promise<void>;
  getProducer(producerId: string): Promise<StoredProducer | undefined>;
  setProducerPaused(producerId: string, paused: boolean): Promise<void>;
  removeProducer(producerId: string): Promise<void>;
  listProducers(): Promise<StoredProducer[]>;
  getAiState(): Promise<AiAgentState>;
  setAiState(state: AiAgentState): Promise<void>;
  getBargeInEnabled(): Promise<boolean>;
  setBargeInEnabled(enabled: boolean): Promise<void>;
  updatePeerRole(peerId: string, roomRole: RoomRole): Promise<StoredPeer | undefined>;
  getHostPeerId(): Promise<string | null>;
  setHostPeerId(peerId: string | null): Promise<void>;
  getMeetingConfig(): Promise<RoomMeetingConfig>;
  setMeetingConfig(config: RoomMeetingConfig): Promise<void>;
  updateSettings(patch: Partial<MeetingDefaults>): Promise<MeetingDefaults>;
  addBan(ban: RoomBanRecord): Promise<void>;
  isBanned(keys: string[]): Promise<boolean>;
  removeBan(key: string): Promise<boolean>;
  listBans(): Promise<RoomBanRecord[]>;
}

export class InMemoryRoomStore implements RoomStore {
  private readonly peers = new Map<string, StoredPeer>();
  private readonly producers = new Map<string, StoredProducer>();
  private readonly bans = new Map<string, RoomBanRecord>();
  private readonly log: AppLogger;
  private aiState: AiAgentState = 'absent';
  private bargeInEnabled = false;
  private hostPeerId: string | null = null;
  private meetingConfig: RoomMeetingConfig = {
    meetingType: 'personal',
    selectedToolConfigIds: [],
    settings: {
      ...DEFAULT_MEETING_DEFAULTS,
      enabledBuiltInTools: [...DEFAULT_MEETING_DEFAULTS.enabledBuiltInTools],
    },
  };

  constructor(logger: AppLogger = createSilentLogger()) {
    this.log = createComponentLogger(logger, 'mediasoup.room-store');
  }

  async addPeer(peer: StoredPeer): Promise<void> {
    this.peers.set(peer.peerId, { ...peer });
    this.log.debug(
      { peerId: peer.peerId, displayName: peer.displayName, peerCount: this.peers.size },
      'Stored peer in room store',
    );
  }

  async removePeer(peerId: string): Promise<void> {
    this.peers.delete(peerId);
    for (const [id, producer] of this.producers.entries()) {
      if (producer.peerId === peerId) {
        this.producers.delete(id);
      }
    }
    this.log.debug({ peerId, peerCount: this.peers.size }, 'Removed peer from room store');
  }

  async getPeer(peerId: string): Promise<StoredPeer | undefined> {
    return this.peers.get(peerId);
  }

  async listPeers(): Promise<StoredPeer[]> {
    return Array.from(this.peers.values());
  }

  async addProducer(producer: StoredProducer): Promise<void> {
    const stored: StoredProducer = {
      ...producer,
      paused: producer.paused ?? false,
    };
    this.producers.set(stored.producerId, stored);
    this.log.debug(
      {
        producerId: stored.producerId,
        peerId: stored.peerId,
        kind: stored.kind,
        source: stored.appData.source,
        paused: stored.paused,
      },
      'Stored producer in room store',
    );
  }

  async getProducer(producerId: string): Promise<StoredProducer | undefined> {
    return this.producers.get(producerId);
  }

  async setProducerPaused(producerId: string, paused: boolean): Promise<void> {
    const producer = this.producers.get(producerId);
    if (!producer) return;
    producer.paused = paused;
    this.log.debug({ producerId, paused }, 'Updated producer pause state in room store');
  }

  async removeProducer(producerId: string): Promise<void> {
    this.producers.delete(producerId);
    this.log.debug({ producerId }, 'Removed producer from room store');
  }

  async listProducers(): Promise<StoredProducer[]> {
    return Array.from(this.producers.values());
  }

  async getAiState(): Promise<AiAgentState> {
    return this.aiState;
  }

  async setAiState(state: AiAgentState): Promise<void> {
    if (this.aiState !== state) {
      this.log.debug({ prevAiState: this.aiState, nextAiState: state }, 'Updated room AI state');
    }
    this.aiState = state;
  }

  async getBargeInEnabled(): Promise<boolean> {
    return this.bargeInEnabled;
  }

  async setBargeInEnabled(enabled: boolean): Promise<void> {
    if (this.bargeInEnabled !== enabled) {
      this.log.debug({ prevBargeIn: this.bargeInEnabled, nextBargeIn: enabled }, 'Updated room barge-in setting');
    }
    this.bargeInEnabled = enabled;
  }

  async updatePeerRole(peerId: string, roomRole: RoomRole): Promise<StoredPeer | undefined> {
    const existing = this.peers.get(peerId);
    if (!existing) return undefined;
    const updated: StoredPeer = { ...existing, roomRole };
    this.peers.set(peerId, updated);
    return { ...updated };
  }

  async getHostPeerId(): Promise<string | null> {
    return this.hostPeerId;
  }

  async setHostPeerId(peerId: string | null): Promise<void> {
    this.hostPeerId = peerId;
  }

  async getMeetingConfig(): Promise<RoomMeetingConfig> {
    return {
      ...this.meetingConfig,
      selectedToolConfigIds: [...this.meetingConfig.selectedToolConfigIds],
      settings: {
        ...this.meetingConfig.settings,
        enabledBuiltInTools: [...this.meetingConfig.settings.enabledBuiltInTools],
      },
    };
  }

  async setMeetingConfig(config: RoomMeetingConfig): Promise<void> {
    this.meetingConfig = {
      ...config,
      selectedToolConfigIds: [...config.selectedToolConfigIds],
      settings: {
        ...config.settings,
        enabledBuiltInTools: [...config.settings.enabledBuiltInTools],
      },
    };
    this.bargeInEnabled = config.settings.aiBargeInEnabled;
  }

  async updateSettings(patch: Partial<MeetingDefaults>): Promise<MeetingDefaults> {
    this.meetingConfig = {
      ...this.meetingConfig,
      settings: {
        ...this.meetingConfig.settings,
        ...patch,
        enabledBuiltInTools: [
          ...(patch.enabledBuiltInTools ?? this.meetingConfig.settings.enabledBuiltInTools),
        ],
      },
    };
    return {
      ...this.meetingConfig.settings,
      enabledBuiltInTools: [...this.meetingConfig.settings.enabledBuiltInTools],
    };
  }

  async addBan(ban: RoomBanRecord): Promise<void> {
    this.bans.set(ban.key, { ...ban });
  }

  async isBanned(keys: string[]): Promise<boolean> {
    return keys.some((k) => this.bans.has(k));
  }

  async removeBan(key: string): Promise<boolean> {
    return this.bans.delete(key);
  }

  async listBans(): Promise<RoomBanRecord[]> {
    return Array.from(this.bans.values(), (b) => ({ ...b }));
  }
}
