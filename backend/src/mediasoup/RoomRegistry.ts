import type { AiAgentManager, AiAgentManagerDeps } from '../ai/AiAgentManager.js';
import {
  MultiAgentRoomManager,
  type InviteAgentProfile,
} from '../ai/MultiAgentRoomManager.js';
import type { AgentStore } from '../agents/AgentStore.js';
import {
  FALLBACK_AGENT_ID,
  MAX_SIMULTANEOUS_AGENTS_PER_ROOM,
  type ActiveAiAgentInfo,
  type AgentConfigRecord,
  type AgentSummary,
} from '../agents/types.js';
import { DEFAULT_MEETING_DEFAULTS } from '../auth/rbac.js';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type { McpClientManager } from '../mcp/McpClientManager.js';
import { generateRoomId, normalizeRoomId } from '../rooms/roomId.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import type { ToolStatusEvent } from '../sessions/types.js';
import type { TeamStore } from '../teams/TeamStore.js';
import {
  decryptToolHeaders,
  type McpToolConfigRecord,
  type ToolConfigStore,
} from '../tools/ToolConfigStore.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import type { AgentToolModule } from '../tools/types.js';
import { RoomTranscriptionService } from '../transcription/RoomTranscriptionService.js';
import { RoomError, RoomManager } from './RoomManager.js';
import {
  InMemoryRoomStore,
  type AiAgentState,
  type RoomMeetingConfig,
  type RoomStore,
  type StoredProducer,
} from './RoomStore.js';
import type { WorkerPool } from './WorkerPool.js';

export interface RoomInstance {
  roomId: string;
  createdAt: number;
  roomManager: RoomManager;
  aiAgentManager: MultiAgentRoomManager;
  transcriptionService?: RoomTranscriptionService;
  speakerListener: (peerId: string | null) => void;
  scopedToolRegistry?: ToolRegistry;
}

export interface RoomRegistryCallbacks {
  onSpeakerActive?: (roomId: string, peerId: string | null) => void;
  onAiStateChange?: (
    roomId: string,
    state: AiAgentState,
    message?: string,
    agents?: ActiveAiAgentInfo[],
  ) => void;
  onAiProducerNew?: (roomId: string, producer: StoredProducer) => void;
  onAiProducerClosed?: (roomId: string, producerId: string, peerId: string) => void;
  onToolStatus?: (roomId: string, event: ToolStatusEvent) => void;
}

export interface RoomRegistryDeps {
  config: AppConfig;
  workerPool: WorkerPool;
  logger?: AppLogger;
  sessionManager?: SessionManager;
  toolRegistry?: ToolRegistry;
  mcpClientManager?: McpClientManager;
  teamStore?: TeamStore;
  toolConfigStore?: ToolConfigStore;
  agentStore?: AgentStore;
  callbacks?: RoomRegistryCallbacks;
  roomManagerFactory?: (params: {
    roomId: string;
    config: AppConfig;
    workerPool: WorkerPool;
    store: RoomStore;
    logger: AppLogger;
  }) => RoomManager;
  aiAgentManagerFactory?: (params: AiAgentManagerDeps) => AiAgentManager;
}

export interface RoomRegistryMetrics {
  activeRooms: number;
  maxRooms: number;
  totalParticipants: number;
  activeAiAgents: number;
  maxConcurrentAiAgents: number;
}

/**
 * Coordinates lifecycle, MediaSoup Router allocation, capacity limits,
 * and independent per-room AI agents across concurrent meeting rooms.
 */
export class RoomRegistry {
  private readonly rootLogger: AppLogger;
  private readonly log: AppLogger;
  private readonly rooms = new Map<string, RoomInstance>();
  private readonly creatingRooms = new Map<string, Promise<RoomInstance>>();
  private readonly destroyingRooms = new Map<string, Promise<void>>();
  private readonly aiReservedSlots = new Set<string>();
  private readonly pendingConfigs = new Map<string, { config: RoomMeetingConfig; expiresAt: number }>();

  constructor(private readonly deps: RoomRegistryDeps) {
    this.rootLogger = deps.logger ?? createSilentLogger();
    this.log = createComponentLogger(this.rootLogger, 'mediasoup.room-registry');
  }

  setPendingRoomConfig(rawRoomId: string, config: RoomMeetingConfig, ttlMs = 3_600_000): void {
    const roomId = normalizeRoomId(rawRoomId);
    this.pendingConfigs.set(roomId, {
      config: {
        ...config,
        selectedToolConfigIds: [...config.selectedToolConfigIds],
        settings: {
          ...config.settings,
          enabledBuiltInTools: [...config.settings.enabledBuiltInTools],
        },
      },
      expiresAt: Date.now() + ttlMs,
    });
  }

  getPendingRoomConfig(rawRoomId: string): RoomMeetingConfig | undefined {
    const roomId = normalizeRoomId(rawRoomId);
    const entry = this.pendingConfigs.get(roomId);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.pendingConfigs.delete(roomId);
      return undefined;
    }
    return {
      ...entry.config,
      selectedToolConfigIds: [...entry.config.selectedToolConfigIds],
      settings: {
        ...entry.config.settings,
        enabledBuiltInTools: [...entry.config.settings.enabledBuiltInTools],
      },
    };
  }

  async updateRoomPreCallTools(
    rawRoomId: string,
    selectedToolConfigIds: string[],
  ): Promise<RoomMeetingConfig> {
    const roomId = normalizeRoomId(rawRoomId);
    const active = this.rooms.get(roomId);
    if (active) {
      const current = await active.roomManager.store.getMeetingConfig();
      const updated: RoomMeetingConfig = {
        ...current,
        selectedToolConfigIds: [...selectedToolConfigIds],
      };
      await active.roomManager.store.setMeetingConfig(updated);
      if (active.scopedToolRegistry && !active.aiAgentManager.isActiveOrConnecting()) {
        const replacement = await this.buildScopedModulesAndAllowlist(updated);
        this.syncScopedRegistry(active.scopedToolRegistry, replacement);
      }
      return updated;
    }

    const pending = this.getPendingRoomConfig(roomId);
    if (!pending) {
      throw new RoomError('ROOM_NOT_FOUND', `Room ${roomId} does not exist`);
    }
    const nextConfig: RoomMeetingConfig = {
      ...pending,
      selectedToolConfigIds: [...selectedToolConfigIds],
    };
    this.setPendingRoomConfig(roomId, nextConfig);
    return nextConfig;
  }

  async getRoomAgents(rawRoomId: string): Promise<{
    scope: 'personal' | 'team';
    maxSimultaneous: number;
    available: AgentSummary[];
    active: ActiveAiAgentInfo[];
  }> {
    const roomId = normalizeRoomId(rawRoomId);
    const activeRoom = this.rooms.get(roomId);
    const config = activeRoom
      ? await activeRoom.roomManager.store.getMeetingConfig()
      : this.getPendingRoomConfig(roomId);
    if (!config) {
      throw new RoomError('ROOM_NOT_FOUND', `Room ${roomId} does not exist`);
    }

    const scope = config.meetingType === 'team' ? 'team' : 'personal';
    const ownerId = scope === 'team' ? config.teamId : config.ownerUserId;
    let available: AgentSummary[] = [];

    if (this.deps.agentStore && ownerId) {
      const records = await this.deps.agentStore.listAgents(scope, ownerId);
      available = records.map((rec) => ({
        agentId: rec.agentId,
        scope: rec.scope,
        name: rec.name,
        voice: rec.voice,
      }));
    }

    if (available.length === 0) {
      available = [
        {
          agentId: FALLBACK_AGENT_ID,
          scope,
          name: 'AI Assistant',
          voice: 'default',
          isFallback: true,
        },
      ];
    }

    return {
      scope,
      maxSimultaneous: MAX_SIMULTANEOUS_AGENTS_PER_ROOM,
      available,
      active: activeRoom ? activeRoom.aiAgentManager.listActiveAgents() : [],
    };
  }

  allocateRoomCode(): string {
    const activeCount = this.rooms.size + this.creatingRooms.size;
    if (activeCount >= this.deps.config.MAX_ROOMS) {
      throw new RoomError(
        'ROOM_LIMIT_REACHED',
        `Server reached maximum concurrent rooms (${this.deps.config.MAX_ROOMS})`,
      );
    }

    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = generateRoomId();
      if (!this.rooms.has(candidate) && !this.creatingRooms.has(candidate)) {
        return candidate;
      }
    }
    throw new RoomError('ROOM_ID_GENERATION_FAILED', 'Unable to allocate unique room ID');
  }

  getRoom(roomId: string): RoomInstance | undefined {
    return this.rooms.get(roomId);
  }

  listRooms(): RoomInstance[] {
    return Array.from(this.rooms.values());
  }

  async getOrCreateRoom(rawRoomId: string): Promise<RoomInstance> {
    const roomId = normalizeRoomId(rawRoomId);

    const pendingDestroy = this.destroyingRooms.get(roomId);
    if (pendingDestroy) {
      await pendingDestroy;
    }

    const existing = this.rooms.get(roomId);
    if (existing) {
      return existing;
    }

    const pendingCreate = this.creatingRooms.get(roomId);
    if (pendingCreate) {
      return pendingCreate;
    }

    const activeCount = this.rooms.size + this.creatingRooms.size;
    if (activeCount >= this.deps.config.MAX_ROOMS) {
      throw new RoomError(
        'ROOM_LIMIT_REACHED',
        `Server reached maximum concurrent rooms (${this.deps.config.MAX_ROOMS})`,
      );
    }

    const createPromise = this.createRoomInstance(roomId).finally(() => {
      this.creatingRooms.delete(roomId);
    });
    this.creatingRooms.set(roomId, createPromise);
    return createPromise;
  }

  async inviteAi(rawRoomId: string, agentId?: string): Promise<AiAgentState> {
    const roomId = normalizeRoomId(rawRoomId);
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new RoomError('ROOM_NOT_FOUND', `Room ${roomId} does not exist`);
    }

    const targetAgentId = agentId?.trim() || FALLBACK_AGENT_ID;
    const existingSlot = room.aiAgentManager.getAgentInfo(targetAgentId);
    if (existingSlot && existingSlot.state !== 'absent' && existingSlot.state !== 'error') {
      return room.aiAgentManager.invite(targetAgentId);
    }

    const slotKey = `${roomId}:${targetAgentId}`;
    if (this.aiReservedSlots.has(slotKey)) {
      return room.aiAgentManager.invite(targetAgentId);
    }

    if (room.aiAgentManager.getActiveCount() >= MAX_SIMULTANEOUS_AGENTS_PER_ROOM) {
      throw new RoomError(
        'MAX_AGENTS_REACHED',
        `Maximum of ${MAX_SIMULTANEOUS_AGENTS_PER_ROOM} simultaneous AI agents per call reached`,
      );
    }

    const activeAiCount = this.countActiveAiSlots();
    if (activeAiCount >= this.deps.config.MAX_CONCURRENT_AI_AGENTS) {
      throw new RoomError(
        'AI_LIMIT_REACHED',
        `Maximum concurrent AI agents (${this.deps.config.MAX_CONCURRENT_AI_AGENTS}) reached`,
      );
    }

    const meetingConfig = await room.roomManager.store.getMeetingConfig();
    let profile: InviteAgentProfile;

    if (targetAgentId === FALLBACK_AGENT_ID) {
      profile = {
        agentId: FALLBACK_AGENT_ID,
        name: 'AI Assistant',
        voice: 'default',
        toolRegistry: room.scopedToolRegistry ?? this.deps.toolRegistry,
      };
    } else {
      const scope = meetingConfig.meetingType === 'team' ? 'team' : 'personal';
      const ownerId = scope === 'team' ? meetingConfig.teamId : meetingConfig.ownerUserId;
      const agentRecord =
        this.deps.agentStore && ownerId
          ? await this.deps.agentStore.getAgent(scope, ownerId, targetAgentId)
          : null;
      if (!agentRecord) {
        throw new RoomError('AGENT_NOT_FOUND', 'Agent not found for this meeting scope');
      }
      const agentRegistry = await this.buildScopedToolRegistryForAgent(meetingConfig, agentRecord);
      profile = {
        agentId: agentRecord.agentId,
        name: agentRecord.name,
        customPrompt: agentRecord.customPrompt,
        voice: agentRecord.voice,
        toolRegistry: agentRegistry ?? room.scopedToolRegistry ?? this.deps.toolRegistry,
        ...(agentRegistry && agentRegistry !== this.deps.toolRegistry
          ? { scopedToolRegistryToDispose: agentRegistry }
          : {}),
      };
    }

    this.aiReservedSlots.add(slotKey);
    const prevState = await room.roomManager.store.getAiState();
    const shouldBroadcastConnecting = prevState === 'absent' || prevState === 'error';
    if (shouldBroadcastConnecting) {
      await room.roomManager.store.setAiState('connecting');
      this.deps.callbacks?.onAiStateChange?.(
        roomId,
        'connecting',
        undefined,
        room.aiAgentManager.listActiveAgents(),
      );
    }
    try {
      const state = await room.aiAgentManager.inviteAgent(profile);
      if (state === 'absent' || state === 'error') {
        this.aiReservedSlots.delete(slotKey);
      }
      return state;
    } catch (err) {
      this.aiReservedSlots.delete(slotKey);
      if (shouldBroadcastConnecting && room.aiAgentManager.getActiveCount() === 0) {
        const current = await room.roomManager.store.getAiState();
        if (current === 'connecting') {
          await room.roomManager.store.setAiState(prevState);
          this.deps.callbacks?.onAiStateChange?.(
            roomId,
            prevState,
            undefined,
            room.aiAgentManager.listActiveAgents(),
          );
        }
      }
      throw err;
    }
  }

  async removeAi(rawRoomId: string, agentId?: string): Promise<AiAgentState> {
    const roomId = normalizeRoomId(rawRoomId);
    const room = this.rooms.get(roomId);
    if (!room) {
      this.clearReservedSlotsForRoom(roomId, agentId);
      return 'absent';
    }
    try {
      return await room.aiAgentManager.remove(agentId);
    } finally {
      this.clearReservedSlotsForRoom(roomId, agentId);
    }
  }

  async setAiStandby(rawRoomId: string, standby: boolean, agentId?: string): Promise<AiAgentState> {
    const roomId = normalizeRoomId(rawRoomId);
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new RoomError('ROOM_NOT_FOUND', `Room ${roomId} does not exist`);
    }
    return room.aiAgentManager.setStandby(standby, agentId);
  }

  async setAiBargeIn(rawRoomId: string, enabled: boolean): Promise<boolean> {
    const roomId = normalizeRoomId(rawRoomId);
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new RoomError('ROOM_NOT_FOUND', `Room ${roomId} does not exist`);
    }
    return room.aiAgentManager.setBargeInEnabled(enabled);
  }

  async destroyRoom(rawRoomId: string): Promise<void> {
    const roomId = normalizeRoomId(rawRoomId);

    const pendingDestroy = this.destroyingRooms.get(roomId);
    if (pendingDestroy) {
      return pendingDestroy;
    }

    const pendingCreate = this.creatingRooms.get(roomId);
    if (pendingCreate) {
      await pendingCreate.catch(() => undefined);
    }

    const room = this.rooms.get(roomId);
    if (!room) {
      this.clearReservedSlotsForRoom(roomId);
      return;
    }

    const destroyPromise = (async () => {
      this.log.info({ roomId }, 'Destroying ephemeral room instance');
      try {
        await room.aiAgentManager.handleRoomEmpty();
      } catch (err) {
        this.log.error({ err, roomId }, 'Error tearing down AI agent during room destroy');
      } finally {
        this.clearReservedSlotsForRoom(roomId);
      }

      if (this.deps.sessionManager) {
        await this.deps.sessionManager.finalizeActiveSession(roomId).catch((err) => {
          this.log.error({ err, roomId }, 'Error finalizing session during room destroy');
        });
      }

      await room.transcriptionService?.close().catch((err) => {
        this.log.error({ err, roomId }, 'Error closing transcription service during room destroy');
      });

      room.roomManager.off('speaker:active', room.speakerListener);
      await room.roomManager.close().catch((err) => {
        this.log.error({ err, roomId }, 'Error closing RoomManager during room destroy');
      });
      await room.scopedToolRegistry?.dispose().catch((err) => {
        this.log.error({ err, roomId }, 'Error disposing scoped tool registry');
      });

      this.pendingConfigs.delete(roomId);
      this.rooms.delete(roomId);
      this.log.info({ roomId, remainingRooms: this.rooms.size }, 'Room instance destroyed');
    })().finally(() => {
      this.destroyingRooms.delete(roomId);
    });

    this.destroyingRooms.set(roomId, destroyPromise);
    return destroyPromise;
  }

  async getTotalParticipants(): Promise<number> {
    let total = 0;
    for (const room of this.rooms.values()) {
      const peers = await room.roomManager.store.listPeers();
      total += peers.length;
    }
    return total;
  }

  getMetrics(): RoomRegistryMetrics {
    let totalParticipants = 0;
    for (const room of this.rooms.values()) {
      totalParticipants += room.roomManager.getPeerCount();
    }
    return {
      activeRooms: this.rooms.size,
      maxRooms: this.deps.config.MAX_ROOMS,
      totalParticipants,
      activeAiAgents: this.countActiveAiSlots(),
      maxConcurrentAiAgents: this.deps.config.MAX_CONCURRENT_AI_AGENTS,
    };
  }

  async closeAll(): Promise<void> {
    const pendingCreates = Array.from(this.creatingRooms.values());
    if (pendingCreates.length > 0) {
      await Promise.allSettled(pendingCreates);
    }
    const roomIds = Array.from(this.rooms.keys());
    await Promise.all(roomIds.map((roomId) => this.destroyRoom(roomId)));
  }

  private clearReservedSlotsForRoom(roomId: string, agentId?: string): void {
    if (agentId) {
      this.aiReservedSlots.delete(`${roomId}:${agentId}`);
      return;
    }
    const prefix = `${roomId}:`;
    for (const key of this.aiReservedSlots) {
      if (key.startsWith(prefix)) {
        this.aiReservedSlots.delete(key);
      }
    }
  }

  private countActiveAiSlots(): number {
    const countedKeys = new Set<string>(this.aiReservedSlots);
    for (const [roomId, room] of this.rooms.entries()) {
      const activeAgents = room.aiAgentManager.listActiveAgents();
      if (activeAgents.length > 0) {
        for (const agent of activeAgents) {
          if (agent.state !== 'absent' && agent.state !== 'error') {
            countedKeys.add(`${roomId}:${agent.agentId}`);
          }
        }
      } else if (room.aiAgentManager.isActiveOrConnecting()) {
        countedKeys.add(`${roomId}:${FALLBACK_AGENT_ID}`);
      }
    }
    return countedKeys.size;
  }

  private async connectScopedRemoteModules(
    records: McpToolConfigRecord[],
  ): Promise<AgentToolModule[]> {
    const extraModules: AgentToolModule[] = [];
    const secret = this.deps.config.SESSION_SECRET ?? 'local-dev-header-key-not-for-prod';

    if (this.deps.mcpClientManager && records.length > 0) {
      for (const rec of records) {
        try {
          const headers = rec.encryptedHeaders
            ? decryptToolHeaders(rec.encryptedHeaders, secret)
            : undefined;
          const mod = await this.deps.mcpClientManager.connectScopedHttpServer({
            id: rec.configId,
            name: rec.name,
            enabled: rec.enabled,
            transport: 'http',
            url: rec.url,
            ...(headers ? { headers } : {}),
            ...(rec.instructionsHint ? { instructionsHint: rec.instructionsHint } : {}),
          });
          extraModules.push(mod);
        } catch (err) {
          this.log.warn(
            { configId: rec.configId, scope: rec.scope, err },
            'Failed connecting scoped MCP server for room',
          );
        }
      }
    }
    return extraModules;
  }

  private async buildScopedToolRegistryForAgent(
    meetingConfig: RoomMeetingConfig,
    agent: AgentConfigRecord,
  ): Promise<ToolRegistry | undefined> {
    if (!this.deps.toolRegistry && !this.deps.toolConfigStore) {
      return undefined;
    }

    const scope = meetingConfig.meetingType === 'team' ? 'team' : 'personal';
    const ownerId = scope === 'team' ? meetingConfig.teamId : meetingConfig.ownerUserId;
    let records: McpToolConfigRecord[] = [];
    if (this.deps.toolConfigStore && ownerId && agent.enabledToolConfigIds.length > 0) {
      const allowedSet = new Set(agent.enabledToolConfigIds);
      const scopedList = await this.deps.toolConfigStore.listToolConfigsForScope(scope, ownerId, {
        enabledOnly: true,
      });
      records = scopedList.filter((rec) => allowedSet.has(rec.configId));
    }

    const extraModules = await this.connectScopedRemoteModules(records);
    if (this.deps.toolRegistry) {
      return this.deps.toolRegistry.createScopedRegistry({
        allowedToolNames: [...agent.enabledBuiltInTools],
        allowedServerMcpIds: [...agent.enabledServerMcpIds],
        extraModules,
      });
    }
    return undefined;
  }

  private async resolveScopedMcpRecords(config: RoomMeetingConfig): Promise<McpToolConfigRecord[]> {
    if (!this.deps.toolConfigStore) return [];
    if (config.meetingType === 'team') {
      if (!config.teamId) return [];
      return this.deps.toolConfigStore.listToolConfigsForScope('team', config.teamId, {
        enabledOnly: true,
      });
    }
    if (!config.ownerUserId || config.selectedToolConfigIds.length === 0) {
      return [];
    }
    const allowedSet = new Set(config.selectedToolConfigIds);
    const personal = await this.deps.toolConfigStore.listToolConfigsForScope(
      'personal',
      config.ownerUserId,
      { enabledOnly: true },
    );
    return personal.filter((cfg) => allowedSet.has(cfg.configId));
  }

  private async buildScopedModulesAndAllowlist(config: RoomMeetingConfig): Promise<{
    allowedToolNames?: string[];
    extraModules: AgentToolModule[];
  }> {
    const records = await this.resolveScopedMcpRecords(config);
    const extraModules: AgentToolModule[] = [];
    const secret = this.deps.config.SESSION_SECRET ?? 'local-dev-header-key-not-for-prod';

    if (this.deps.mcpClientManager && records.length > 0) {
      for (const rec of records) {
        try {
          const headers = rec.encryptedHeaders
            ? decryptToolHeaders(rec.encryptedHeaders, secret)
            : undefined;
          const mod = await this.deps.mcpClientManager.connectScopedHttpServer({
            id: rec.configId,
            name: rec.name,
            enabled: rec.enabled,
            transport: 'http',
            url: rec.url,
            ...(headers ? { headers } : {}),
            ...(rec.instructionsHint ? { instructionsHint: rec.instructionsHint } : {}),
          });
          extraModules.push(mod);
        } catch (err) {
          this.log.warn(
            { configId: rec.configId, scope: rec.scope, err },
            'Failed connecting scoped MCP server for room',
          );
        }
      }
    }

    const useStrictFilter = Boolean(this.deps.toolConfigStore || this.deps.config.AUTH_ENABLED);
    return {
      allowedToolNames: useStrictFilter ? [...config.settings.enabledBuiltInTools] : undefined,
      extraModules,
    };
  }

  private async buildScopedToolRegistry(config: RoomMeetingConfig): Promise<ToolRegistry | undefined> {
    if (!this.deps.toolRegistry && !this.deps.toolConfigStore) {
      return undefined;
    }
    const useStrictFilter = Boolean(this.deps.toolConfigStore || this.deps.config.AUTH_ENABLED);
    if (!useStrictFilter) {
      return this.deps.toolRegistry;
    }
    const { allowedToolNames, extraModules } = await this.buildScopedModulesAndAllowlist(config);
    if (this.deps.toolRegistry) {
      return this.deps.toolRegistry.createScopedRegistry({
        allowedToolNames,
        extraModules,
      });
    }
    return undefined;
  }

  private syncScopedRegistry(
    target: ToolRegistry,
    next: { allowedToolNames?: string[]; extraModules: AgentToolModule[] },
  ): void {
    for (const tool of target.listTools()) {
      if (tool.source === 'mcp' && tool.serverId) {
        target.unregisterModule(`mcp:scoped:${tool.serverId}`);
      }
    }
    for (const mod of next.extraModules) {
      target.registerModule(mod);
    }
  }

  private async createRoomInstance(roomId: string): Promise<RoomInstance> {
    const store = new InMemoryRoomStore(this.rootLogger);
    const pending = this.getPendingRoomConfig(roomId);
    const initialConfig: RoomMeetingConfig = pending ?? {
      meetingType: 'personal',
      selectedToolConfigIds: [],
      settings: {
        ...DEFAULT_MEETING_DEFAULTS,
        enabledBuiltInTools: [...DEFAULT_MEETING_DEFAULTS.enabledBuiltInTools],
      },
    };
    await store.setMeetingConfig(initialConfig);

    const roomManager = this.deps.roomManagerFactory
      ? this.deps.roomManagerFactory({
          roomId,
          config: this.deps.config,
          workerPool: this.deps.workerPool,
          store,
          logger: this.rootLogger,
        })
      : new RoomManager(this.deps.config, this.deps.workerPool, store, this.rootLogger);

    await roomManager.init();
    const scopedToolRegistry = await this.buildScopedToolRegistry(initialConfig);
    const effectiveToolRegistry = scopedToolRegistry ?? this.deps.toolRegistry;

    const transcriptionService =
      this.deps.sessionManager &&
      this.deps.config.TRANSCRIPTION_ENABLED &&
      this.deps.config.GEMINI_API_KEY &&
      typeof roomManager.getRouter === 'function'
        ? new RoomTranscriptionService({
            roomId,
            config: this.deps.config,
            roomManager,
            sessionManager: this.deps.sessionManager,
            logger: this.rootLogger,
          })
        : undefined;

    if (transcriptionService) {
      await transcriptionService.start().catch((err) => {
        this.log.warn({ err, roomId }, 'Failed starting room transcription service');
      });
    }

    const multiCallbacks = {
      onStateChange: (
        state: AiAgentState,
        message?: string,
        agents?: ActiveAiAgentInfo[],
        changedAgent?: { agentId: string; name: string },
      ) => {
        const activeList = agents ?? [];
        const activeIds = new Set(activeList.map((a) => a.agentId));
        if (changedAgent && !activeIds.has(changedAgent.agentId)) {
          this.aiReservedSlots.delete(`${roomId}:${changedAgent.agentId}`);
        }
        if (state === 'absent' || state === 'error') {
          if (changedAgent) {
            this.aiReservedSlots.delete(`${roomId}:${changedAgent.agentId}`);
          }
          if (activeList.length === 0) {
            this.clearReservedSlotsForRoom(roomId);
            void transcriptionService?.setPaused(false);
          }
        } else {
          void transcriptionService?.setPaused(true);
        }
        this.deps.callbacks?.onAiStateChange?.(roomId, state, message, agents);
      },
      onAiProducerNew: (producer: StoredProducer) => {
        this.deps.callbacks?.onAiProducerNew?.(roomId, producer);
      },
      onAiProducerClosed: (producerId: string, peerId: string) => {
        this.deps.callbacks?.onAiProducerClosed?.(roomId, producerId, peerId);
      },
      onToolStatus: (event: ToolStatusEvent) => {
        this.deps.callbacks?.onToolStatus?.(roomId, event);
      },
    };

    const aiAgentManager = new MultiAgentRoomManager({
      roomId,
      config: this.deps.config,
      roomManager,
      logger: this.rootLogger,
      defaultToolRegistry: effectiveToolRegistry,
      sessionManager: this.deps.sessionManager,
      agentManagerFactory: this.deps.aiAgentManagerFactory,
      callbacks: multiCallbacks,
    });

    const speakerListener = (peerId: string | null) => {
      this.deps.callbacks?.onSpeakerActive?.(roomId, peerId);
    };
    roomManager.on('speaker:active', speakerListener);

    const instance: RoomInstance = {
      roomId,
      createdAt: Date.now(),
      roomManager,
      aiAgentManager,
      ...(transcriptionService ? { transcriptionService } : {}),
      speakerListener,
      ...(scopedToolRegistry && scopedToolRegistry !== this.deps.toolRegistry
        ? { scopedToolRegistry }
        : {}),
    };
    this.rooms.set(roomId, instance);
    this.log.info({ roomId, activeRooms: this.rooms.size }, 'Created new RoomInstance');
    return instance;
  }
}
