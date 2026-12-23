import {
  FALLBACK_AGENT_ID,
  MAX_SIMULTANEOUS_AGENTS_PER_ROOM,
  type ActiveAiAgentInfo,
  type AgentVoice,
} from '../agents/types.js';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import { RoomError, type RoomManager } from '../mediasoup/RoomManager.js';
import type {
  AiAgentState,
  MediaSourceKind,
  StoredProducer,
} from '../mediasoup/RoomStore.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import type { ToolStatusEvent } from '../sessions/types.js';
import type { VideoFramePayload } from '../signaling/SignalingServer.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import {
  AI_AUDIO_SSRC,
  AI_PEER_ID,
  AiAgentManager,
  type AiAgentManagerDeps,
} from './AiAgentManager.js';
import { RoomSpeakingCoordinator } from './RoomSpeakingCoordinator.js';

export interface InviteAgentProfile {
  agentId: string;
  name: string;
  customPrompt?: string;
  voice?: AgentVoice;
  toolRegistry?: ToolRegistry;
  scopedToolRegistryToDispose?: ToolRegistry;
}

export interface MultiAgentRoomManagerCallbacks {
  onStateChange: (
    state: AiAgentState,
    message?: string,
    agents?: ActiveAiAgentInfo[],
    changedAgent?: { agentId: string; name: string },
  ) => void;
  onAiProducerNew: (producer: StoredProducer) => void;
  onAiProducerClosed: (producerId: string, peerId: string) => void;
  onToolStatus?: (event: ToolStatusEvent) => void;
}

export interface MultiAgentRoomManagerDeps {
  roomId: string;
  config: AppConfig;
  roomManager: RoomManager;
  logger?: AppLogger;
  defaultToolRegistry?: ToolRegistry;
  sessionManager?: SessionManager;
  agentManagerFactory?: (deps: AiAgentManagerDeps) => AiAgentManager;
  callbacks: MultiAgentRoomManagerCallbacks;
}

interface ManagedAgentSlot {
  agentId: string;
  peerId: string;
  name: string;
  voice: AgentVoice;
  slotIndex: number;
  audioSsrc: number;
  state: AiAgentState;
  message?: string;
  manager: AiAgentManager;
  scopedToolRegistryToDispose?: ToolRegistry;
  inviteInFlight?: Promise<AiAgentState>;
}

const STATE_PRIORITY: Record<AiAgentState, number> = {
  speaking: 6,
  thinking: 5,
  connecting: 4,
  listening: 3,
  standby: 2,
  error: 1,
  absent: 0,
};

/**
 * Coordinates up to 3 simultaneous AI agents inside one room, providing
 * per-agent media isolation, a shared RoomSpeakingCoordinator floor lock,
 * cross-agent transcript context sharing, and RoomManager event fan-out.
 */
export class MultiAgentRoomManager {
  private readonly rootLogger: AppLogger;
  private readonly log: AppLogger;
  private readonly slots = new Map<string, ManagedAgentSlot>();
  private readonly speakingCoordinator = new RoomSpeakingCoordinator();
  private bargeInEnabled = false;
  private legacyFallbackManager: AiAgentManager | null = null;

  constructor(private readonly deps: MultiAgentRoomManagerDeps) {
    this.rootLogger = deps.logger ?? createSilentLogger();
    this.log = createComponentLogger(this.rootLogger, 'ai.manager');
    if (deps.agentManagerFactory) {
      this.legacyFallbackManager = deps.agentManagerFactory({
        config: deps.config,
        roomManager: deps.roomManager,
        roomId: deps.roomId,
        logger: this.rootLogger,
        toolRegistry: deps.defaultToolRegistry,
        sessionManager: deps.sessionManager,
        callbacks: {
          onStateChange: (state, message) => {
            this.deps.callbacks.onStateChange(state, message, this.listActiveAgents());
          },
          onAiProducerNew: (producer) => this.deps.callbacks.onAiProducerNew(producer),
          onAiProducerClosed: (producerId, peerId) =>
            this.deps.callbacks.onAiProducerClosed(producerId, peerId),
          onToolStatus: (event) => this.deps.callbacks.onToolStatus?.(event),
        },
      });
    }
  }

  private allocateSlotIndex(): number {
    const used = new Set(Array.from(this.slots.values()).map((s) => s.slotIndex));
    for (let i = 0; i < MAX_SIMULTANEOUS_AGENTS_PER_ROOM; i++) {
      if (!used.has(i)) return i;
    }
    throw new RoomError(
      'MAX_AGENTS_REACHED',
      `Maximum of ${MAX_SIMULTANEOUS_AGENTS_PER_ROOM} simultaneous AI agents per call reached`,
    );
  }

  getActiveCount(): number {
    let count = 0;
    for (const slot of this.slots.values()) {
      if (slot.state !== 'absent' && slot.state !== 'error') {
        count++;
      }
    }
    return count;
  }

  isActiveOrConnecting(): boolean {
    return this.slots.size > 0 && Array.from(this.slots.values()).some((s) => s.manager.isActiveOrConnecting() || s.state === 'connecting');
  }

  listActiveAgents(): ActiveAiAgentInfo[] {
    return Array.from(this.slots.values())
      .filter((s) => s.state !== 'absent')
      .map((s) => ({
        agentId: s.agentId,
        peerId: s.peerId,
        name: s.name,
        voice: s.voice,
        state: s.state,
        ...(s.message ? { message: s.message } : {}),
      }));
  }

  getAgentInfo(agentId: string): ActiveAiAgentInfo | undefined {
    const slot = this.slots.get(agentId);
    if (!slot) return undefined;
    return {
      agentId: slot.agentId,
      peerId: slot.peerId,
      name: slot.name,
      voice: slot.voice,
      state: slot.state,
      ...(slot.message ? { message: slot.message } : {}),
    };
  }

  getAggregateState(): AiAgentState {
    let best: AiAgentState = 'absent';
    for (const slot of this.slots.values()) {
      if (STATE_PRIORITY[slot.state] > STATE_PRIORITY[best]) {
        best = slot.state;
      }
    }
    return best;
  }

  private emitAggregateState(message?: string, changedSlot?: ManagedAgentSlot): void {
    const aggregate = this.getAggregateState();
    void this.deps.roomManager.store.setAiState(aggregate);
    this.deps.callbacks.onStateChange(
      aggregate,
      message,
      this.listActiveAgents(),
      changedSlot ? { agentId: changedSlot.agentId, name: changedSlot.name } : undefined,
    );
  }

  private forwardCrossAgentTranscript(sourceAgentId: string, speaker: string, text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const context = `[Meeting context] ${speaker} said: ${clean}`;
    for (const [otherId, slot] of this.slots.entries()) {
      if (otherId === sourceAgentId) continue;
      if (typeof (slot.manager as { sendMeetingContextUpdate?: (c: string) => void }).sendMeetingContextUpdate === 'function') {
        slot.manager.sendMeetingContextUpdate(context);
      }
    }
  }

  async invite(agentId?: string): Promise<AiAgentState> {
    if (!agentId && this.slots.size > 0) {
      return this.getAggregateState();
    }
    return this.inviteAgent({
      agentId: agentId ?? FALLBACK_AGENT_ID,
      name: 'AI Assistant',
      voice: 'default',
      toolRegistry: this.deps.defaultToolRegistry,
    });
  }

  async inviteAgent(profile: InviteAgentProfile): Promise<AiAgentState> {
    const existing = this.slots.get(profile.agentId);
    if (existing) {
      if (existing.inviteInFlight) {
        return existing.inviteInFlight;
      }
      if (existing.manager.isActiveOrConnecting()) {
        await profile.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
        return existing.state;
      }
      this.slots.delete(profile.agentId);
    }

    if (this.slots.size >= MAX_SIMULTANEOUS_AGENTS_PER_ROOM) {
      await profile.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
      throw new RoomError(
        'MAX_AGENTS_REACHED',
        `Maximum of ${MAX_SIMULTANEOUS_AGENTS_PER_ROOM} simultaneous AI agents per call reached`,
      );
    }

    const slotIndex = this.allocateSlotIndex();
    const audioSsrc = AI_AUDIO_SSRC + slotIndex * 2;
    const peerId =
      profile.agentId === FALLBACK_AGENT_ID ? AI_PEER_ID : `ai-agent:${profile.agentId}`;
    const voice: AgentVoice = profile.voice ?? 'default';
    const otherActiveAgentNames = Array.from(this.slots.values()).map((s) => s.name);

    const slot: ManagedAgentSlot = {
      agentId: profile.agentId,
      peerId,
      name: profile.name,
      voice,
      slotIndex,
      audioSsrc,
      state: 'connecting',
      manager: null as unknown as AiAgentManager,
      scopedToolRegistryToDispose: profile.scopedToolRegistryToDispose,
    };

    const managerDeps: AiAgentManagerDeps = {
      config: this.deps.config,
      roomManager: this.deps.roomManager,
      roomId: this.deps.roomId,
      logger: this.rootLogger,
      toolRegistry: profile.toolRegistry ?? this.deps.defaultToolRegistry,
      sessionManager: this.deps.sessionManager,
      agentId: profile.agentId,
      agentName: profile.name,
      peerId,
      audioSsrc,
      customPrompt: profile.customPrompt,
      voice,
      otherActiveAgentNames,
      speakingCoordinator: this.speakingCoordinator,
      onAgentTranscript: (speaker, text) => {
        this.forwardCrossAgentTranscript(profile.agentId, speaker, text);
      },
      callbacks: {
        onStateChange: (state, message) => {
          const currentSlot = this.slots.get(profile.agentId);
          if (!currentSlot || currentSlot !== slot) return;
          slot.state = state;
          slot.message = message;
          if (state === 'absent' || state === 'error') {
            this.speakingCoordinator.release(profile.agentId);
            if (!slot.inviteInFlight) {
              this.slots.delete(profile.agentId);
              void slot.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
            }
          }
          this.emitAggregateState(message, slot);
        },
        onAiProducerNew: (producer) => {
          this.deps.callbacks.onAiProducerNew(producer);
        },
        onAiProducerClosed: (producerId, closedPeerId) => {
          this.deps.callbacks.onAiProducerClosed(producerId, closedPeerId);
        },
        onToolStatus: (event) => {
          this.deps.callbacks.onToolStatus?.({
            ...event,
            agentId: event.agentId ?? profile.agentId,
            agentName: event.agentName ?? profile.name,
          });
        },
      },
    };

    slot.manager = this.deps.agentManagerFactory
      ? this.deps.agentManagerFactory(managerDeps)
      : new AiAgentManager(managerDeps);

    this.slots.set(profile.agentId, slot);
    this.emitAggregateState(undefined, slot);

    const invitePromise = slot.manager
      .invite()
      .then(async (finalState) => {
        slot.state = finalState;
        if (this.bargeInEnabled) {
          await slot.manager.setBargeInEnabled(true).catch(() => undefined);
        }
        if (finalState === 'absent' || finalState === 'error') {
          this.slots.delete(profile.agentId);
          this.speakingCoordinator.release(profile.agentId);
          await slot.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
        } else {
          for (const [otherId, otherSlot] of this.slots.entries()) {
            if (otherId === profile.agentId) continue;
            if (typeof (otherSlot.manager as { sendMeetingContextUpdate?: (c: string) => void }).sendMeetingContextUpdate === 'function') {
              otherSlot.manager.sendMeetingContextUpdate(
                `[Meeting context] AI agent "${profile.name}" has joined the call.`,
              );
            }
          }
        }
        this.emitAggregateState(slot.message, slot);
        return finalState;
      })
      .catch(async (err) => {
        this.slots.delete(profile.agentId);
        this.speakingCoordinator.release(profile.agentId);
        await slot.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
        this.emitAggregateState(err instanceof Error ? err.message : undefined, slot);
        throw err;
      })
      .finally(() => {
        slot.inviteInFlight = undefined;
      });

    slot.inviteInFlight = invitePromise;
    return invitePromise;
  }

  async remove(agentId?: string): Promise<AiAgentState> {
    if (agentId) {
      const slot = this.slots.get(agentId);
      if (!slot) {
        return this.getAggregateState();
      }
      this.slots.delete(agentId);
      this.speakingCoordinator.release(agentId);
      try {
        await slot.manager.remove();
      } finally {
        await slot.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
      }
      this.emitAggregateState(undefined, slot);
      return this.getAggregateState();
    }

    const entries = Array.from(this.slots.values());
    this.slots.clear();
    this.speakingCoordinator.reset();
    await Promise.all(
      entries.map(async (slot) => {
        try {
          await slot.manager.remove();
        } finally {
          await slot.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
        }
      }),
    );
    this.emitAggregateState();
    return this.getAggregateState();
  }

  async handleRoomEmpty(): Promise<void> {
    const entries = Array.from(this.slots.values());
    this.slots.clear();
    this.speakingCoordinator.reset();
    await Promise.all(
      entries.map(async (slot) => {
        try {
          await slot.manager.handleRoomEmpty();
        } finally {
          await slot.scopedToolRegistryToDispose?.dispose().catch(() => undefined);
        }
      }),
    );
    await this.deps.roomManager.store.setAiState('absent');
  }

  async setStandby(standby: boolean, agentId?: string): Promise<AiAgentState> {
    if (agentId) {
      const slot = this.slots.get(agentId);
      if (!slot) {
        throw new RoomError('AGENT_NOT_FOUND', `Agent ${agentId} is not active in this room`);
      }
      if (standby) {
        this.speakingCoordinator.release(agentId);
      }
      const nextState = await slot.manager.setStandby(standby);
      slot.state = nextState;
      this.emitAggregateState(undefined, slot);
      return nextState;
    }

    if (this.slots.size === 0) {
      if (this.legacyFallbackManager) {
        return this.legacyFallbackManager.setStandby(standby);
      }
      return 'absent';
    }
    if (standby) {
      this.speakingCoordinator.reset();
    }
    await Promise.all(
      Array.from(this.slots.values()).map(async (slot) => {
        slot.state = await slot.manager.setStandby(standby);
      }),
    );
    this.emitAggregateState();
    return this.getAggregateState();
  }

  async setBargeInEnabled(enabled: boolean): Promise<boolean> {
    this.bargeInEnabled = enabled;
    await this.deps.roomManager.store.setBargeInEnabled(enabled);
    await Promise.all(
      Array.from(this.slots.values()).map((slot) => slot.manager.setBargeInEnabled(enabled)),
    );
    this.log.info({ bargeInEnabled: enabled }, 'Multi-agent room updated barge-in setting');
    return enabled;
  }

  handleVideoFrame(frame: VideoFramePayload): void {
    for (const slot of this.slots.values()) {
      slot.manager.handleVideoFrame(frame);
    }
  }

  handleHumanAudioProducer(producerId: string): void {
    for (const slot of this.slots.values()) {
      slot.manager.handleHumanAudioProducer(producerId);
    }
  }

  handleProducerPaused(peerId: string, producerId: string): void {
    for (const slot of this.slots.values()) {
      slot.manager.handleProducerPaused(peerId, producerId);
    }
  }

  handleProducerResumed(peerId: string, producerId: string): void {
    for (const slot of this.slots.values()) {
      slot.manager.handleProducerResumed(peerId, producerId);
    }
  }

  handleProducerClosed(producerId: string, peerId?: string, source?: MediaSourceKind): void {
    for (const slot of this.slots.values()) {
      slot.manager.handleProducerClosed(producerId, peerId, source);
    }
  }

  handlePeerLeft(peerId: string): void {
    for (const slot of this.slots.values()) {
      slot.manager.handlePeerLeft(peerId);
    }
  }
}
