import crypto from 'node:crypto';
import cors from '@fastify/cors';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { types as mediasoupTypes } from 'mediasoup';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { z } from 'zod';
import { resolveUniquePeerLabels } from '../ai/AiAgentManager.js';
import { AgentStoreError, type AgentStore } from '../agents/AgentStore.js';
import {
  AGENT_VOICES,
  FALLBACK_AGENT_ID,
  type ActiveAiAgentInfo,
  type AgentConfigRecord,
} from '../agents/types.js';
import type { AuthSessionStore } from '../auth/AuthSessionStore.js';
import { AuthService, AuthServiceError, SESSION_COOKIE_NAME } from '../auth/AuthService.js';
import { requireAuthenticatedUser, requireGlobalPermission, resolveRequestActor } from '../auth/authMiddleware.js';
import { parseCookieHeader, serializeCookie } from '../auth/cookies.js';
import {
  canModerateTarget,
  getEffectiveGlobalPermissions,
  getEffectiveRoomPermissions,
  hasGlobalPermission,
  hasRoomPermission,
} from '../auth/rbac.js';
import type {
  AuthActor,
  MeetingDefaults,
  PersistedGlobalRole,
  RoomPermission,
  RoomRole,
  UserRecord,
} from '../auth/types.js';
import { UserStoreError, type UserStore } from '../auth/UserStore.js';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type { McpClientManager } from '../mcp/McpClientManager.js';
import { RoomError } from '../mediasoup/RoomManager.js';
import type { RoomInstance, RoomRegistry } from '../mediasoup/RoomRegistry.js';
import { DEFAULT_MEETING_DEFAULTS } from '../auth/rbac.js';
import type { AiAgentState, MediaSourceKind, RoomMeetingConfig } from '../mediasoup/RoomStore.js';
import type { WorkerPool } from '../mediasoup/WorkerPool.js';
import { normalizeRoomId } from '../rooms/roomId.js';
import { SessionStoreError } from '../sessions/FileSessionStore.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import type {
  CallArtifact,
  ToolStatusEvent,
  TranscriptEntry,
} from '../sessions/types.js';
import { TeamStoreError, type TeamStore } from '../teams/TeamStore.js';
import {
  ToolConfigStoreError,
  encryptToolHeaders,
  maskToolConfig,
  type ToolConfigScope,
  type ToolConfigStore,
} from '../tools/ToolConfigStore.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';

export type AckResult<T = Record<string, never>> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export interface VideoFramePayload {
  peerId: string;
  jpegBase64: string;
  source: 'screen' | 'webcam';
  width: number;
  height: number;
  timestamp: number;
}

export const DEFAULT_MAX_ROOM_PARTICIPANTS = 8;

export interface SignalingServerDeps {
  config: AppConfig;
  workerPool: WorkerPool;
  roomRegistry: RoomRegistry;
  maxParticipants?: number;
  logger?: AppLogger;
  sessionManager?: SessionManager;
  toolRegistry?: ToolRegistry;
  mcpClientManager?: McpClientManager;
  authService?: AuthService;
  userStore?: UserStore;
  teamStore?: TeamStore;
  toolConfigStore?: ToolConfigStore;
  agentStore?: AgentStore;
  authSessionStore?: AuthSessionStore;
  onVideoFrame?: (frame: VideoFramePayload) => void;
  onProducerPaused?: (peerId: string, producerId: string) => void;
  onProducerResumed?: (peerId: string, producerId: string) => void;
  onProducerClosed?: (producerId: string, peerId?: string, source?: MediaSourceKind) => void;
  onPeerLeft?: (peerId: string) => void;
}

interface SocketMembership {
  roomId: string;
  peerId: string;
}

const MAX_FRAME_BYTES = 150 * 1024;
const MIN_FRAME_INTERVAL_MS = 900;

const joinSchema = z.object({
  roomId: z.string().trim().min(1, 'Room ID is required'),
  displayName: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'Display name is required').max(40, 'Display name max 40 chars')),
  clientId: z.string().trim().min(1).max(100).optional(),
  hostToken: z.string().trim().min(1).max(200).optional(),
});

const transportCreateSchema = z.object({
  direction: z.enum(['send', 'recv']),
});

const transportConnectSchema = z.object({
  transportId: z.string().min(1),
  dtlsParameters: z.record(z.unknown()),
});

const producerCreateSchema = z.object({
  transportId: z.string().min(1),
  kind: z.enum(['audio', 'video']),
  rtpParameters: z.record(z.unknown()),
  appData: z.object({
    source: z.enum(['mic', 'webcam', 'screen']),
  }),
  paused: z.boolean().optional(),
});

const producerIdSchema = z.object({
  producerId: z.string().min(1),
});

const consumerCreateSchema = z.object({
  transportId: z.string().min(1),
  producerId: z.string().min(1),
  rtpCapabilities: z.record(z.unknown()),
});

const consumerIdSchema = z.object({
  consumerId: z.string().min(1),
});

const setPreferredLayersSchema = z.object({
  consumerId: z.string().min(1),
  spatialLayer: z.number().int().min(0),
  temporalLayer: z.number().int().min(0).optional(),
});

const setBargeInSchema = z.object({
  enabled: z.boolean(),
});

const setStandbySchema = z.object({
  standby: z.boolean(),
  agentId: z.string().trim().min(1).optional(),
});

const optionalAgentIdSchema = z
  .object({
    agentId: z.string().trim().min(1).optional(),
  })
  .default({});

const videoFrameSchema = z.object({
  jpegBase64: z.string().min(1),
  source: z.enum(['screen', 'webcam']),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  timestamp: z.number().nonnegative(),
});

const dismissArtifactSchema = z.object({
  artifactId: z.string().min(1),
});

const setRoleSchema = z.object({
  targetPeerId: z.string().min(1),
  roomRole: z.enum(['moderator', 'participant', 'viewer']),
});

const targetPeerSchema = z.object({
  targetPeerId: z.string().min(1),
});

const kickPeerSchema = z.object({
  targetPeerId: z.string().min(1),
  ban: z.boolean().optional(),
});

const updateRoomSettingsSchema = z.object({
  enabledBuiltInTools: z.array(z.enum(['generate_card', 'summarize_transcript'])).optional(),
  aiBargeInEnabled: z.boolean().optional(),
  aiStandbyOnJoin: z.boolean().optional(),
  allowParticipantScreenShare: z.boolean().optional(),
  allowParticipantAiControl: z.boolean().optional(),
  defaultJoinRole: z.enum(['participant', 'viewer']).optional(),
  locked: z.boolean().optional(),
});

export class SignalingServer {
  private readonly app: FastifyInstance;
  private readonly io: SocketIOServer;
  private readonly socketToMembership = new Map<string, SocketMembership>();
  private readonly log: AppLogger;
  private readonly lastAcceptedFrameByKey = new Map<string, number>();

  constructor(private readonly deps: SignalingServerDeps) {
    const rootLogger = deps.logger ?? createSilentLogger();
    const httpLogger = createComponentLogger(rootLogger, 'signaling.http');
    this.log = createComponentLogger(rootLogger, 'signaling.socket');

    this.app = Fastify({
      loggerInstance: httpLogger as FastifyBaseLogger,
      trustProxy: true,
    });
    const corsOrigin = deps.config.CORS_ORIGIN === '*' ? true : deps.config.CORS_ORIGIN.split(',');
    this.io = new SocketIOServer(this.app.server, {
      cors: {
        origin: corsOrigin,
        methods: ['GET', 'POST'],
        credentials: true,
      },
      maxHttpBufferSize: 512 * 1024,
    });

    this.registerHttpRoutes();
    this.registerSocketHandlers();
  }

  async listen(port = this.deps.config.PORT, host = '0.0.0.0'): Promise<{ url: string; port: number }> {
    const corsOrigin = this.deps.config.CORS_ORIGIN === '*' ? true : this.deps.config.CORS_ORIGIN.split(',');
    await this.app.register(cors, {
      origin: corsOrigin,
      credentials: true,
    });
    const address = await this.app.listen({ port, host });
    const parsed = new URL(address);
    const actualPort = Number(parsed.port);
    const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;
    this.log.info({ url, port: actualPort, corsOrigin: this.deps.config.CORS_ORIGIN }, 'Signaling server listening');
    return { url, port: actualPort };
  }

  broadcastSpeakerActive(roomId: string, peerId: string | null): void {
    this.io.to(roomId).emit('speaker:active', { peerId });
  }

  broadcastAiState(
    roomId: string,
    state: AiAgentState,
    message?: string,
    agents?: ActiveAiAgentInfo[],
  ): void {
    this.log.info({ roomId, aiState: state, message, agentCount: agents?.length }, 'Broadcasting AI state');
    this.io.to(roomId).emit('ai:state', {
      state,
      ...(message ? { message } : {}),
      ...(agents ? { agents } : {}),
    });
  }

  broadcastProducerNew(
    roomId: string,
    producer: {
      producerId: string;
      peerId: string;
      kind: 'audio' | 'video';
      appData: { source: 'mic' | 'webcam' | 'screen' | 'ai-audio' };
    },
  ): void {
    this.log.info(
      { roomId, producerId: producer.producerId, peerId: producer.peerId, source: producer.appData.source },
      'Broadcasting producer:new',
    );
    this.io.to(roomId).emit('producer:new', producer);
  }

  broadcastProducerClosed(roomId: string, producerId: string, peerId: string): void {
    this.log.info({ roomId, producerId, peerId }, 'Broadcasting producer:closed');
    this.io.to(roomId).emit('producer:closed', { producerId, peerId });
  }

  broadcastArtifact(roomId: string, artifact: CallArtifact): void {
    this.log.info({ roomId, artifactId: artifact.id, title: artifact.title }, 'Broadcasting session:artifact');
    this.io.to(roomId).emit('session:artifact', { artifact });
  }

  broadcastArtifactRemoved(roomId: string, artifactId: string): void {
    this.log.info({ roomId, artifactId }, 'Broadcasting session:artifact-removed');
    this.io.to(roomId).emit('session:artifact-removed', { artifactId });
  }

  broadcastTranscriptEntry(roomId: string, entry: TranscriptEntry): void {
    this.io.to(roomId).emit('session:transcript', { entry });
  }

  broadcastToolStatus(roomId: string, event: ToolStatusEvent): void {
    this.io.to(roomId).emit('ai:tool-status', event);
  }

  async close(): Promise<void> {
    this.log.info('Closing signaling server');
    await this.io.close();
    await this.app.close();
  }

  private registerHttpRoutes(): void {
    const isSecureCookie = this.deps.config.APP_PUBLIC_URL.startsWith('https://');

    const buildAuthPayload = async (user: UserRecord) => {
      const team =
        user.teamId && this.deps.teamStore
          ? await this.deps.teamStore.getTeamById(user.teamId)
          : null;
      const actor: AuthActor = {
        kind: 'user',
        userId: user.userId,
        email: user.email,
        displayName: user.displayName,
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
        globalRole: user.globalRole,
        teamId: user.teamId,
        isActive: user.isActive,
      };
      return {
        user,
        globalRole: user.globalRole,
        team: team ? { teamId: team.teamId, name: team.name } : null,
        permissions: getEffectiveGlobalPermissions(actor, {
          authEnabled: this.deps.config.AUTH_ENABLED,
          allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
        }),
      };
    };

    const mapAuthErrorStatus = (code: string): number => {
      if (code === 'INVALID_CREDENTIALS') return 401;
      if (code === 'ACCOUNT_DISABLED') return 403;
      if (code === 'EMAIL_ALREADY_EXISTS') return 409;
      return 400;
    };

    this.app.get('/api/auth/config', async () => ({
      authEnabled: this.deps.config.AUTH_ENABLED,
      allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
      authMode: 'local' as const,
    }));

    this.app.post<{
      Body?: { email?: string; password?: string; displayName?: string };
    }>('/api/auth/signup', async (req, reply) => {
      if (!this.deps.config.AUTH_ENABLED || !this.deps.authService) {
        return reply.code(400).send({
          error: { code: 'AUTH_DISABLED', message: 'Authentication is disabled' },
        });
      }
      // Intentionally accept any non-empty email/username string without email validation
      const bodySchema = z.object({
        email: z.string().trim().min(1, 'Email or username is required'),
        password: z.string().min(1, 'Password is required'),
        displayName: z.string().trim().optional(),
      });
      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Invalid signup request',
          },
        });
      }

      try {
        const { user, rawToken } = await this.deps.authService.signup(parsed.data, {
          userAgent: req.headers['user-agent'],
          ipAddress: req.ip,
        });
        reply.header(
          'Set-Cookie',
          serializeCookie(SESSION_COOKIE_NAME, rawToken, {
            httpOnly: true,
            sameSite: 'Lax',
            secure: isSecureCookie,
            maxAgeSeconds: Math.floor(this.deps.config.SESSION_TTL_MS / 1000),
          }),
        );
        return reply.code(201).send(await buildAuthPayload(user));
      } catch (err) {
        if (err instanceof AuthServiceError || err instanceof UserStoreError) {
          return reply
            .code(mapAuthErrorStatus(err.code))
            .send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.post<{
      Body?: { email?: string; password?: string };
    }>('/api/auth/login', async (req, reply) => {
      if (!this.deps.config.AUTH_ENABLED || !this.deps.authService) {
        return reply.code(400).send({
          error: { code: 'AUTH_DISABLED', message: 'Authentication is disabled' },
        });
      }
      const bodySchema = z.object({
        email: z.string().trim().min(1, 'Email or username is required'),
        password: z.string().min(1, 'Password is required'),
      });
      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? 'Invalid login request',
          },
        });
      }

      try {
        const { user, rawToken } = await this.deps.authService.login(parsed.data, {
          userAgent: req.headers['user-agent'],
          ipAddress: req.ip,
        });
        reply.header(
          'Set-Cookie',
          serializeCookie(SESSION_COOKIE_NAME, rawToken, {
            httpOnly: true,
            sameSite: 'Lax',
            secure: isSecureCookie,
            maxAgeSeconds: Math.floor(this.deps.config.SESSION_TTL_MS / 1000),
          }),
        );
        return reply.code(200).send(await buildAuthPayload(user));
      } catch (err) {
        if (err instanceof AuthServiceError || err instanceof UserStoreError) {
          return reply
            .code(mapAuthErrorStatus(err.code))
            .send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.get('/api/auth/me', async (req) => {
      const { actor, disabled } = await resolveRequestActor(req, this.deps.authService);
      if (disabled || actor.kind !== 'user') {
        const guest = { kind: 'guest' as const, displayName: 'Guest', globalRole: 'guest' as const, teamId: null };
        return {
          user: null,
          globalRole: 'guest',
          team: null,
          permissions: getEffectiveGlobalPermissions(guest, {
            authEnabled: this.deps.config.AUTH_ENABLED,
            allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
          }),
        };
      }
      const user = this.deps.userStore ? await this.deps.userStore.getById(actor.userId) : null;
      const team =
        user?.teamId && this.deps.teamStore
          ? await this.deps.teamStore.getTeamById(user.teamId)
          : null;
      return {
        user,
        globalRole: actor.globalRole,
        team: team ? { teamId: team.teamId, name: team.name } : null,
        permissions: getEffectiveGlobalPermissions(actor, {
          authEnabled: this.deps.config.AUTH_ENABLED,
          allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
        }),
      };
    });

    this.app.post('/api/auth/logout', async (req, reply) => {
      const cookies = parseCookieHeader(req.headers.cookie);
      await this.deps.authService?.logoutByToken(cookies[SESSION_COOKIE_NAME]);
      reply.header(
        'Set-Cookie',
        serializeCookie(SESSION_COOKIE_NAME, '', {
          httpOnly: true,
          sameSite: 'Lax',
          secure: isSecureCookie,
          maxAgeSeconds: 0,
        }),
      );
      return { ok: true };
    });

    this.registerAdminRoutes();
    this.registerTeamOwnerRoutes();
    this.registerPersonalRoutes();
    this.registerAgentRoutes();

    this.app.get('/health', async () => {
      const metrics = this.deps.roomRegistry.getMetrics();
      return {
        status: 'ok',
        workers: this.deps.workerPool.size,
        ...metrics,
        ...(this.deps.toolRegistry !== undefined
          ? { loadedTools: this.deps.toolRegistry.listTools().length }
          : {}),
        ...(this.deps.mcpClientManager !== undefined
          ? {
              mcpServers: this.deps.mcpClientManager.getServerStatuses().map((s) => ({
                id: s.id,
                name: s.name,
                connected: s.connected,
                toolCount: s.toolCount,
                ...(s.error ? { error: 'connection_failed' } : {}),
              })),
            }
          : {}),
      };
    });

    this.app.post<{
      Body?: {
        meetingType?: 'team' | 'personal';
        teamId?: string;
        selectedToolConfigIds?: string[];
        settingsOverride?: Partial<MeetingDefaults>;
      };
    }>('/api/rooms', async (req, reply) => {
      const bodySchema = z
        .object({
          meetingType: z.enum(['team', 'personal']).default('personal'),
          teamId: z.string().trim().min(1).optional(),
          selectedToolConfigIds: z.array(z.string().trim().min(1)).default([]),
          settingsOverride: z
            .object({
              enabledBuiltInTools: z.array(z.enum(['generate_card', 'summarize_transcript'])).optional(),
              aiBargeInEnabled: z.boolean().optional(),
              aiStandbyOnJoin: z.boolean().optional(),
              allowParticipantScreenShare: z.boolean().optional(),
              allowParticipantAiControl: z.boolean().optional(),
              defaultJoinRole: z.enum(['participant', 'viewer']).optional(),
              locked: z.boolean().optional(),
            })
            .optional(),
        })
        .default({});
      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid room creation payload' },
        });
      }

      const { actor, disabled } = await resolveRequestActor(req, this.deps.authService);
      if (disabled) {
        return reply.code(401).send({
          error: { code: 'ACCOUNT_DISABLED', message: 'User account is disabled' },
        });
      }

      const meetingType = parsed.data.meetingType;
      const authCtx = {
        authEnabled: this.deps.config.AUTH_ENABLED,
        allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
      };

      if (meetingType === 'team') {
        if (this.deps.config.AUTH_ENABLED && actor.kind !== 'user') {
          return reply.code(401).send({
            error: { code: 'AUTH_REQUIRED', message: 'Authentication required for team meetings' },
          });
        }
        const targetTeamId = parsed.data.teamId ?? (actor.kind === 'user' ? actor.teamId ?? undefined : undefined);
        if (!targetTeamId) {
          return reply.code(400).send({
            error: { code: 'TEAM_REQUIRED', message: 'teamId is required for team meetings' },
          });
        }
        if (
          this.deps.config.AUTH_ENABLED &&
          !hasGlobalPermission(actor, 'rooms:create_team', { ...authCtx, teamId: targetTeamId })
        ) {
          return reply.code(403).send({
            error: { code: 'FORBIDDEN', message: 'Only team owners or admins can create team meetings' },
          });
        }
        if (parsed.data.selectedToolConfigIds.length > 0) {
          return reply.code(403).send({
            error: { code: 'FORBIDDEN', message: 'Custom tool selection is not allowed on team meetings' },
          });
        }
        const team = await this.deps.teamStore?.getTeamById(targetTeamId);
        if (this.deps.teamStore && !team) {
          return reply.code(404).send({
            error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
          });
        }

        const baseSettings = team?.settings ?? DEFAULT_MEETING_DEFAULTS;
        const mergedSettings: MeetingDefaults = {
          ...baseSettings,
          ...parsed.data.settingsOverride,
          enabledBuiltInTools: [
            ...(parsed.data.settingsOverride?.enabledBuiltInTools ?? baseSettings.enabledBuiltInTools),
          ],
        };
        try {
          const roomId = this.deps.roomRegistry.allocateRoomCode();
          const hostToken = crypto.randomBytes(24).toString('base64url');
          const roomConfig: RoomMeetingConfig = {
            meetingType: 'team',
            teamId: targetTeamId,
            ...(actor.kind === 'user' ? { ownerUserId: actor.userId } : {}),
            hostToken,
            selectedToolConfigIds: [],
            settings: mergedSettings,
          };
          this.deps.roomRegistry.setPendingRoomConfig(roomId, roomConfig);
          return reply.code(201).send({
            roomId,
            hostToken,
            meetingType: 'team',
            teamId: targetTeamId,
            settings: mergedSettings,
            selectedToolConfigIds: [],
          });
        } catch (err) {
          if (err instanceof RoomError && err.code === 'ROOM_LIMIT_REACHED') {
            return reply.code(503).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }
      }

      // Personal meeting
      if (this.deps.config.AUTH_ENABLED && actor.kind !== 'user') {
        return reply.code(401).send({
          error: { code: 'AUTH_REQUIRED', message: 'Authentication required to create a room' },
        });
      }
      if (!hasGlobalPermission(actor, 'rooms:create_personal', authCtx)) {
        return reply.code(403).send({
          error: { code: 'FORBIDDEN', message: 'Missing permission to create personal room' },
        });
      }

      if (parsed.data.selectedToolConfigIds.length > 0) {
        if (actor.kind !== 'user' || !this.deps.toolConfigStore) {
          return reply.code(403).send({
            error: { code: 'FORBIDDEN', message: 'Selected tools are not authorized for personal meetings' },
          });
        }
        for (const cfgId of parsed.data.selectedToolConfigIds) {
          const owned = await this.deps.toolConfigStore.getToolConfigForScope(
            'personal',
            actor.userId,
            cfgId,
          );
          if (!owned) {
            return reply.code(403).send({
              error: {
                code: 'FORBIDDEN',
                message: 'Only your own personal tools can be attached to a personal meeting',
              },
            });
          }
        }
      }

      const savedUserSettings =
        actor.kind === 'user' && this.deps.toolConfigStore
          ? await this.deps.toolConfigStore.getUserSettings(actor.userId)
          : null;
      const baseSettings = savedUserSettings?.settings ?? DEFAULT_MEETING_DEFAULTS;
      const mergedSettings: MeetingDefaults = {
        ...baseSettings,
        ...parsed.data.settingsOverride,
        enabledBuiltInTools: [
          ...(parsed.data.settingsOverride?.enabledBuiltInTools ?? baseSettings.enabledBuiltInTools),
        ],
      };

      try {
        const roomId = this.deps.roomRegistry.allocateRoomCode();
        const hostToken = crypto.randomBytes(24).toString('base64url');
        const roomConfig: RoomMeetingConfig = {
          meetingType: 'personal',
          ...(actor.kind === 'user' ? { ownerUserId: actor.userId } : {}),
          hostToken,
          selectedToolConfigIds: [...parsed.data.selectedToolConfigIds],
          settings: mergedSettings,
        };
        this.deps.roomRegistry.setPendingRoomConfig(roomId, roomConfig);
        return reply.code(201).send({
          roomId,
          hostToken,
          meetingType: 'personal',
          teamId: null,
          settings: mergedSettings,
          selectedToolConfigIds: [...parsed.data.selectedToolConfigIds],
        });
      } catch (err) {
        if (err instanceof RoomError && err.code === 'ROOM_LIMIT_REACHED') {
          return reply.code(503).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.patch<{
      Params: { roomId: string };
      Body: { selectedToolConfigIds?: string[] };
    }>('/api/rooms/:roomId/precall-tools', async (req, reply) => {
      let roomId: string;
      try {
        roomId = normalizeRoomId(req.params.roomId);
      } catch (err) {
        if (err instanceof RoomError && err.code === 'INVALID_ROOM_ID') {
          return reply.code(400).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }

      const actor = await requireAuthenticatedUser(
        req,
        reply,
        this.deps.authService,
        this.deps.config.AUTH_ENABLED,
      );
      if (!actor || actor.kind !== 'user') {
        if (!reply.sent) {
          await reply.code(401).send({
            error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
          });
        }
        return;
      }

      const parsed = z
        .object({ selectedToolConfigIds: z.array(z.string().trim().min(1)) })
        .safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'selectedToolConfigIds array is required' },
        });
      }

      const activeRoom = this.deps.roomRegistry.getRoom(roomId);
      const currentConfig = activeRoom
        ? await activeRoom.roomManager.store.getMeetingConfig()
        : this.deps.roomRegistry.getPendingRoomConfig(roomId);
      if (!currentConfig) {
        return reply.code(404).send({
          error: { code: 'ROOM_NOT_FOUND', message: 'Room not found' },
        });
      }
      if (currentConfig.meetingType !== 'personal') {
        return reply.code(403).send({
          error: { code: 'FORBIDDEN', message: 'Cannot select personal tools for a team meeting' },
        });
      }
      if (currentConfig.ownerUserId && currentConfig.ownerUserId !== actor.userId && actor.globalRole !== 'admin') {
        return reply.code(403).send({
          error: { code: 'FORBIDDEN', message: 'Only the personal meeting creator can select pre-call tools' },
        });
      }

      if (this.deps.toolConfigStore) {
        const ownerId = currentConfig.ownerUserId ?? actor.userId;
        for (const cfgId of parsed.data.selectedToolConfigIds) {
          const owned = await this.deps.toolConfigStore.getToolConfigForScope('personal', ownerId, cfgId);
          if (!owned) {
            return reply.code(403).send({
              error: {
                code: 'FORBIDDEN',
                message: 'Only personal tools owned by the meeting creator are allowed',
              },
            });
          }
        }
      }

      const updated = await this.deps.roomRegistry.updateRoomPreCallTools(
        roomId,
        parsed.data.selectedToolConfigIds,
      );
      return { selectedToolConfigIds: updated.selectedToolConfigIds };
    });

    this.app.get<{ Params: { roomId: string } }>(
      '/api/rooms/:roomId/status',
      async (req, reply) => {
        let roomId: string;
        try {
          roomId = normalizeRoomId(req.params.roomId);
        } catch (err) {
          if (err instanceof RoomError && err.code === 'INVALID_ROOM_ID') {
            return reply.code(400).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }

        const maxParticipants = this.resolveMaxParticipants();
        const room = this.deps.roomRegistry.getRoom(roomId);
        const pending = this.deps.roomRegistry.getPendingRoomConfig(roomId);
        if (!room) {
          return {
            roomId,
            exists: false,
            participantCount: 0,
            participants: [],
            aiState: 'absent' as AiAgentState,
            maxParticipants,
            meetingType: pending?.meetingType ?? 'personal',
            teamId: pending?.teamId ?? null,
            ownerUserId: pending?.ownerUserId ?? null,
            locked: pending?.settings.locked ?? false,
          };
        }

        const peers = await room.roomManager.store.listPeers();
        const aiState = await room.roomManager.store.getAiState();
        const meetingConfig = await room.roomManager.store.getMeetingConfig();
        return {
          roomId,
          exists: true,
          participantCount: peers.length,
          participants: peers.map((p) => ({
            peerId: p.peerId,
            displayName: p.displayName,
            roomRole: p.roomRole ?? 'participant',
          })),
          aiState,
          maxParticipants,
          meetingType: meetingConfig.meetingType,
          teamId: meetingConfig.teamId ?? null,
          ownerUserId: meetingConfig.ownerUserId ?? null,
          locked: meetingConfig.settings.locked,
        };
      },
    );

    this.app.get<{ Querystring: { roomId?: string; limit?: string; offset?: string } }>(
      '/api/sessions',
      async (req, reply) => {
        const rawRoomId = req.query?.roomId?.trim()?.toLowerCase();
        const limit = req.query?.limit ? Number(req.query.limit) : undefined;
        const offset = req.query?.offset ? Number(req.query.offset) : undefined;

        if (!this.deps.config.AUTH_ENABLED) {
          if (!this.deps.sessionManager) return { sessions: [] };
          const sessions = await this.deps.sessionManager.listSessions({
            ...(rawRoomId ? { roomId: rawRoomId } : {}),
            ...(Number.isFinite(limit) ? { limit } : {}),
            ...(Number.isFinite(offset) ? { offset } : {}),
          });
          return { sessions };
        }

        const actor = await requireAuthenticatedUser(
          req,
          reply,
          this.deps.authService,
          true,
        );
        if (!actor || actor.kind !== 'user') return;
        if (!this.deps.sessionManager) return { sessions: [] };

        const sessions = await this.deps.sessionManager.listSessions({
          ...(rawRoomId ? { roomId: rawRoomId } : {}),
          ...(actor.globalRole === 'admin'
            ? {}
            : {
                accessibleByUserId: actor.userId,
                ...(actor.globalRole === 'owner' && actor.teamId
                  ? { ownerTeamId: actor.teamId }
                  : {}),
              }),
          ...(Number.isFinite(limit) ? { limit } : {}),
          ...(Number.isFinite(offset) ? { offset } : {}),
        });
        return { sessions };
      },
    );

    this.app.get<{ Params: { sessionId: string } }>(
      '/api/sessions/:sessionId',
      async (req, reply) => {
        const actor = this.deps.config.AUTH_ENABLED
          ? await requireAuthenticatedUser(req, reply, this.deps.authService, true)
          : undefined;
        if (this.deps.config.AUTH_ENABLED && (!actor || actor.kind !== 'user')) return;

        if (!this.deps.sessionManager) {
          return reply.code(404).send({
            error: { code: 'SESSION_NOT_FOUND', message: 'Session store is not configured' },
          });
        }
        try {
          const session = await this.deps.sessionManager.getSession(req.params.sessionId);
          if (!session) {
            return reply.code(404).send({
              error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' },
            });
          }
          if (actor && !this.canAccessSession(actor, session, 'read')) {
            return reply.code(403).send({
              error: { code: 'FORBIDDEN', message: 'Not authorized to view this session' },
            });
          }
          return { session };
        } catch (err) {
          if (err instanceof SessionStoreError && err.code === 'INVALID_SESSION_ID') {
            return reply.code(400).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }
      },
    );

    this.app.delete<{ Params: { sessionId: string } }>(
      '/api/sessions/:sessionId',
      async (req, reply) => {
        const actor = this.deps.config.AUTH_ENABLED
          ? await requireAuthenticatedUser(req, reply, this.deps.authService, true)
          : undefined;
        if (this.deps.config.AUTH_ENABLED && (!actor || actor.kind !== 'user')) return;

        if (!this.deps.sessionManager) {
          return reply.code(404).send({
            error: { code: 'SESSION_NOT_FOUND', message: 'Session store is not configured' },
          });
        }
        try {
          if (actor) {
            const existing = await this.deps.sessionManager.getSession(req.params.sessionId);
            if (!existing) {
              return reply.code(404).send({
                error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' },
              });
            }
            if (!this.canAccessSession(actor, existing, 'delete')) {
              return reply.code(403).send({
                error: { code: 'FORBIDDEN', message: 'Not authorized to delete this session' },
              });
            }
          }
          const deleted = await this.deps.sessionManager.deleteSession(req.params.sessionId);
          if (!deleted) {
            return reply.code(404).send({
              error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' },
            });
          }
          return { deleted: true };
        } catch (err) {
          if (err instanceof SessionStoreError) {
            const status = err.code === 'SESSION_ACTIVE' ? 409 : 400;
            return reply.code(status).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }
      },
    );
  }

  private registerAdminRoutes(): void {
    const authCtx = () => ({
      authEnabled: this.deps.config.AUTH_ENABLED,
      allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
    });

    this.app.get<{
      Querystring: {
        role?: string;
        teamId?: string;
        isActive?: string;
        q?: string;
        limit?: string;
        offset?: string;
      };
    }>('/api/admin/users', async (req, reply) => {
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        'admin:manage_users',
        authCtx(),
      );
      if (!actor) return;
      if (!this.deps.userStore) {
        return { users: [], total: 0 };
      }

      const role =
        req.query.role === 'admin' || req.query.role === 'owner' || req.query.role === 'member'
          ? (req.query.role as PersistedGlobalRole)
          : undefined;
      const isActive =
        req.query.isActive === 'true'
          ? true
          : req.query.isActive === 'false'
            ? false
            : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : undefined;
      const offset = req.query.offset ? Number(req.query.offset) : undefined;

      return this.deps.userStore.list({
        role,
        teamId: req.query.teamId?.trim() || undefined,
        isActive,
        query: req.query.q?.trim() || undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined,
      });
    });

    this.app.patch<{
      Params: { userId: string };
      Body: { globalRole?: PersistedGlobalRole };
    }>('/api/admin/users/:userId/role', async (req, reply) => {
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        'admin:manage_users',
        authCtx(),
      );
      if (!actor) return;
      if (!this.deps.userStore) {
        return reply.code(404).send({
          error: { code: 'USER_NOT_FOUND', message: 'User store is not configured' },
        });
      }

      const parsed = z
        .object({ globalRole: z.enum(['admin', 'owner', 'member']) })
        .safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid globalRole' },
        });
      }

      const target = await this.deps.userStore.getById(req.params.userId);
      if (!target) {
        return reply.code(404).send({
          error: { code: 'USER_NOT_FOUND', message: 'User not found' },
        });
      }

      if (target.globalRole === 'admin' && target.isActive && parsed.data.globalRole !== 'admin') {
        const activeAdmins = await this.deps.userStore.countActiveAdmins();
        if (activeAdmins <= 1) {
          return reply.code(409).send({
            error: {
              code: 'LAST_ADMIN_PROTECTED',
              message: 'Cannot demote the last active admin',
            },
          });
        }
      }

      const updated = await this.deps.userStore.updateGlobalRole(
        target.userId,
        parsed.data.globalRole,
      );
      return { user: updated };
    });

    this.app.patch<{
      Params: { userId: string };
      Body: { isActive?: boolean };
    }>('/api/admin/users/:userId/status', async (req, reply) => {
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        'admin:manage_users',
        authCtx(),
      );
      if (!actor) return;
      if (!this.deps.userStore) {
        return reply.code(404).send({
          error: { code: 'USER_NOT_FOUND', message: 'User store is not configured' },
        });
      }

      const parsed = z.object({ isActive: z.boolean() }).safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'isActive boolean is required' },
        });
      }

      const target = await this.deps.userStore.getById(req.params.userId);
      if (!target) {
        return reply.code(404).send({
          error: { code: 'USER_NOT_FOUND', message: 'User not found' },
        });
      }

      if (target.globalRole === 'admin' && target.isActive && !parsed.data.isActive) {
        const activeAdmins = await this.deps.userStore.countActiveAdmins();
        if (activeAdmins <= 1) {
          return reply.code(409).send({
            error: {
              code: 'LAST_ADMIN_PROTECTED',
              message: 'Cannot deactivate the last active admin',
            },
          });
        }
      }

      const updated = await this.deps.userStore.setActive(target.userId, parsed.data.isActive);
      if (!parsed.data.isActive) {
        await this.deps.authSessionStore?.revokeAllForUser(target.userId, Date.now());
        this.disconnectUserSockets(target.userId, 'ACCOUNT_DISABLED');
      }
      return { user: updated };
    });

    this.app.get<{ Querystring: { q?: string; limit?: string; offset?: string } }>(
      '/api/admin/teams',
      async (req, reply) => {
        const actor = await requireGlobalPermission(
          req,
          reply,
          this.deps.authService,
          'admin:manage_teams',
          authCtx(),
        );
        if (!actor) return;
        if (!this.deps.teamStore) {
          return { teams: [], total: 0 };
        }
        const limit = req.query.limit ? Number(req.query.limit) : undefined;
        const offset = req.query.offset ? Number(req.query.offset) : undefined;
        return this.deps.teamStore.listTeams({
          query: req.query.q?.trim() || undefined,
          limit: Number.isFinite(limit) ? limit : undefined,
          offset: Number.isFinite(offset) ? offset : undefined,
        });
      },
    );

    this.app.post<{ Body: { name?: string; ownerUserId?: string | null } }>(
      '/api/admin/teams',
      async (req, reply) => {
        const actor = await requireGlobalPermission(
          req,
          reply,
          this.deps.authService,
          'admin:manage_teams',
          authCtx(),
        );
        if (!actor) return;
        if (!this.deps.teamStore) {
          return reply.code(500).send({
            error: { code: 'STORE_UNAVAILABLE', message: 'Team store is not configured' },
          });
        }
        const parsed = z
          .object({
            name: z.string().trim().min(1).max(80),
            ownerUserId: z.string().min(1).nullable().optional(),
          })
          .safeParse(req.body);
        if (!parsed.success) {
          return reply.code(400).send({
            error: { code: 'INVALID_PAYLOAD', message: 'Valid team name is required' },
          });
        }

        try {
          if (parsed.data.ownerUserId && this.deps.userStore) {
            const ownerUser = await this.deps.userStore.getById(parsed.data.ownerUserId);
            if (!ownerUser) {
              return reply.code(404).send({
                error: { code: 'USER_NOT_FOUND', message: 'Owner user not found' },
              });
            }
          }

          const now = Date.now();
          const team = await this.deps.teamStore.createTeam({
            name: parsed.data.name,
            ownerUserId: parsed.data.ownerUserId ?? null,
            now,
          });
          if (parsed.data.ownerUserId) {
            await this.syncTeamOwnerAssignment(team.teamId, null, parsed.data.ownerUserId, now);
          }
          return reply.code(201).send({ team });
        } catch (err) {
          if (err instanceof TeamStoreError || err instanceof UserStoreError) {
            const status = err.code === 'TEAM_NAME_CONFLICT' ? 409 : 400;
            return reply.code(status).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }
      },
    );

    this.app.patch<{
      Params: { teamId: string };
      Body: { name?: string; ownerUserId?: string | null };
    }>('/api/admin/teams/:teamId', async (req, reply) => {
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        'admin:manage_teams',
        authCtx(),
      );
      if (!actor) return;
      if (!this.deps.teamStore) {
        return reply.code(404).send({
          error: { code: 'TEAM_NOT_FOUND', message: 'Team store is not configured' },
        });
      }

      const parsed = z
        .object({
          name: z.string().trim().min(1).max(80).optional(),
          ownerUserId: z.string().min(1).nullable().optional(),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid team update payload' },
        });
      }

      try {
        const existing = await this.deps.teamStore.getTeamById(req.params.teamId);
        if (!existing) {
          return reply.code(404).send({
            error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
          });
        }
        if (parsed.data.ownerUserId && this.deps.userStore) {
          const ownerUser = await this.deps.userStore.getById(parsed.data.ownerUserId);
          if (!ownerUser) {
            return reply.code(404).send({
              error: { code: 'USER_NOT_FOUND', message: 'Owner user not found' },
            });
          }
        }

        const now = Date.now();
        const team = await this.deps.teamStore.updateTeam(req.params.teamId, {
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.ownerUserId !== undefined
            ? { ownerUserId: parsed.data.ownerUserId }
            : {}),
          now,
        });

        if (parsed.data.ownerUserId !== undefined) {
          await this.syncTeamOwnerAssignment(
            team.teamId,
            existing.ownerUserId,
            parsed.data.ownerUserId,
            now,
          );
        }
        return { team };
      } catch (err) {
        if (err instanceof TeamStoreError || err instanceof UserStoreError) {
          const status = err.code === 'TEAM_NAME_CONFLICT' ? 409 : 400;
          return reply.code(status).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.delete<{ Params: { teamId: string } }>(
      '/api/admin/teams/:teamId',
      async (req, reply) => {
        const actor = await requireGlobalPermission(
          req,
          reply,
          this.deps.authService,
          'admin:manage_teams',
          authCtx(),
        );
        if (!actor) return;
        if (!this.deps.teamStore) {
          return reply.code(404).send({
            error: { code: 'TEAM_NOT_FOUND', message: 'Team store is not configured' },
          });
        }
        const existing = await this.deps.teamStore.getTeamById(req.params.teamId);
        if (!existing) {
          return reply.code(404).send({
            error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
          });
        }

        if (this.deps.userStore) {
          const { users } = await this.deps.userStore.list({ teamId: existing.teamId, limit: 200 });
          const now = Date.now();
          for (const u of users) {
            await this.deps.userStore.assignTeam(u.userId, null, now);
            if (u.globalRole === 'owner') {
              await this.deps.userStore.updateGlobalRole(u.userId, 'member', now);
            }
          }
        }

        const deleted = await this.deps.teamStore.deleteTeam(existing.teamId);
        return { deleted };
      },
    );
  }

  private async syncTeamOwnerAssignment(
    teamId: string,
    previousOwnerId: string | null,
    nextOwnerId: string | null,
    now: number,
  ): Promise<void> {
    if (!this.deps.userStore) return;
    if (previousOwnerId && previousOwnerId !== nextOwnerId) {
      const prev = await this.deps.userStore.getById(previousOwnerId);
      if (prev && prev.globalRole === 'owner') {
        await this.deps.userStore.updateGlobalRole(prev.userId, 'member', now);
      }
    }
    if (nextOwnerId) {
      const next = await this.deps.userStore.getById(nextOwnerId);
      if (next) {
        await this.deps.userStore.assignTeam(next.userId, teamId, now);
        if (next.globalRole !== 'admin') {
          await this.deps.userStore.updateGlobalRole(next.userId, 'owner', now);
        }
      }
    }
  }

  private canAccessSession(
    actor: AuthActor,
    session: import('../sessions/types.js').CallSession,
    action: 'read' | 'delete',
  ): boolean {
    if (actor.kind !== 'user' || !actor.isActive) return false;
    if (actor.globalRole === 'admin') return true;
    if (session.ownerUserId === actor.userId) return true;
    if (actor.globalRole === 'owner' && actor.teamId && session.teamId === actor.teamId) {
      return true;
    }
    if (action === 'read' && (session.participantUserIds?.includes(actor.userId) ?? false)) {
      return true;
    }
    return false;
  }

  private disconnectUserSockets(userId: string, reasonCode: string): void {
    for (const sock of this.io.sockets.sockets.values()) {
      const actor = (sock.data as { actor?: AuthActor }).actor;
      if (actor?.kind === 'user' && actor.userId === userId) {
        sock.emit('auth:revoked', { code: reasonCode });
        sock.disconnect(true);
      }
    }
  }

  private getHeaderSecret(): string {
    return this.deps.config.SESSION_SECRET ?? 'local-dev-header-key-not-for-prod';
  }

  private parseMeetingDefaultsPatch(body: unknown): Partial<MeetingDefaults> | null {
    const schema = z.object({
      enabledBuiltInTools: z.array(z.enum(['generate_card', 'summarize_transcript'])).optional(),
      aiBargeInEnabled: z.boolean().optional(),
      aiStandbyOnJoin: z.boolean().optional(),
      allowParticipantScreenShare: z.boolean().optional(),
      allowParticipantAiControl: z.boolean().optional(),
      defaultJoinRole: z.enum(['participant', 'viewer']).optional(),
      locked: z.boolean().optional(),
    });
    const parsed = schema.safeParse(body);
    return parsed.success ? parsed.data : null;
  }

  private registerScopedToolCrud(
    basePath: string,
    scope: ToolConfigScope,
    resolveOwnerId: (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ) => Promise<string | null>,
  ): void {
    const createSchema = z.object({
      name: z.string().trim().min(1).max(80),
      url: z.string().trim().min(1),
      headers: z.record(z.string()).optional(),
      enabled: z.boolean().default(true),
      instructionsHint: z.string().trim().max(500).optional(),
    });
    const updateSchema = z.object({
      name: z.string().trim().min(1).max(80).optional(),
      url: z.string().trim().min(1).optional(),
      headers: z.record(z.string()).optional(),
      enabled: z.boolean().optional(),
      instructionsHint: z.string().trim().max(500).optional(),
    });

    this.app.get(basePath, async (req, reply) => {
      const ownerId = await resolveOwnerId(req, reply);
      if (!ownerId) return;
      if (!this.deps.toolConfigStore) return { tools: [] };
      const list = await this.deps.toolConfigStore.listToolConfigsForScope(scope, ownerId);
      return { tools: list.map(maskToolConfig) };
    });

    this.app.post(basePath, async (req, reply) => {
      const ownerId = await resolveOwnerId(req, reply);
      if (!ownerId) return;
      if (!this.deps.toolConfigStore) {
        return reply.code(500).send({
          error: { code: 'STORE_UNAVAILABLE', message: 'Tool config store is not configured' },
        });
      }
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid MCP tool config payload' },
        });
      }
      try {
        const encryptedHeaders =
          parsed.data.headers && Object.keys(parsed.data.headers).length > 0
            ? encryptToolHeaders(parsed.data.headers, this.getHeaderSecret())
            : undefined;
        const created = await this.deps.toolConfigStore.createToolConfig({
          scope,
          ownerId,
          name: parsed.data.name,
          transport: 'http',
          url: parsed.data.url,
          ...(encryptedHeaders ? { encryptedHeaders } : {}),
          enabled: parsed.data.enabled,
          ...(parsed.data.instructionsHint ? { instructionsHint: parsed.data.instructionsHint } : {}),
          now: Date.now(),
        });
        return reply.code(201).send({ tool: maskToolConfig(created) });
      } catch (err) {
        if (err instanceof ToolConfigStoreError) {
          return reply.code(400).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.patch(`${basePath}/:configId`, async (req, reply) => {
      const ownerId = await resolveOwnerId(req, reply);
      if (!ownerId) return;
      if (!this.deps.toolConfigStore) {
        return reply.code(404).send({
          error: { code: 'TOOL_NOT_FOUND', message: 'Tool config store is not configured' },
        });
      }
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid MCP tool update payload' },
        });
      }
      const { configId } = req.params as { configId: string };
      try {
        const encryptedHeaders =
          parsed.data.headers !== undefined
            ? Object.keys(parsed.data.headers).length > 0
              ? encryptToolHeaders(parsed.data.headers, this.getHeaderSecret())
              : ''
            : undefined;
        const updated = await this.deps.toolConfigStore.updateToolConfigForScope(
          scope,
          ownerId,
          configId,
          {
            ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
            ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
            ...(encryptedHeaders !== undefined ? { encryptedHeaders: encryptedHeaders || undefined } : {}),
            ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
            ...(parsed.data.instructionsHint !== undefined
              ? { instructionsHint: parsed.data.instructionsHint }
              : {}),
            now: Date.now(),
          },
        );
        return { tool: maskToolConfig(updated) };
      } catch (err) {
        if (err instanceof ToolConfigStoreError) {
          const status = err.code === 'TOOL_NOT_FOUND' ? 404 : 400;
          return reply.code(status).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.delete(`${basePath}/:configId`, async (req, reply) => {
      const ownerId = await resolveOwnerId(req, reply);
      if (!ownerId) return;
      if (!this.deps.toolConfigStore) {
        return { deleted: false };
      }
      const { configId } = req.params as { configId: string };
      const deleted = await this.deps.toolConfigStore.deleteToolConfigForScope(
        scope,
        ownerId,
        configId,
      );
      if (!deleted) {
        return reply.code(404).send({
          error: { code: 'TOOL_NOT_FOUND', message: 'Tool config not found' },
        });
      }
      return { deleted: true };
    });
  }

  private registerTeamOwnerRoutes(): void {
    const authCtx = (teamId: string) => ({
      authEnabled: this.deps.config.AUTH_ENABLED,
      allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
      teamId,
    });

    const authorizeTeamOwner = async (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
      permission: 'team:manage_members' | 'team:manage_settings' | 'team:manage_tools',
    ): Promise<string | null> => {
      const { teamId } = req.params as { teamId: string };
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        permission,
        authCtx(teamId),
      );
      if (!actor) return null;
      return teamId;
    };

    this.app.get<{ Params: { teamId: string } }>('/api/teams/:teamId', async (req, reply) => {
      const teamId = await authorizeTeamOwner(req, reply, 'team:manage_settings');
      if (!teamId) return;
      const team = await this.deps.teamStore?.getTeamById(teamId);
      if (!team) {
        return reply.code(404).send({
          error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
        });
      }
      return { team };
    });

    this.app.get<{ Params: { teamId: string } }>(
      '/api/teams/:teamId/settings',
      async (req, reply) => {
        const teamId = await authorizeTeamOwner(req, reply, 'team:manage_settings');
        if (!teamId) return;
        const team = await this.deps.teamStore?.getTeamById(teamId);
        if (!team) {
          return reply.code(404).send({
            error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
          });
        }
        return { settings: team.settings };
      },
    );

    this.app.patch<{ Params: { teamId: string } }>(
      '/api/teams/:teamId/settings',
      async (req, reply) => {
        const teamId = await authorizeTeamOwner(req, reply, 'team:manage_settings');
        if (!teamId) return;
        if (!this.deps.teamStore) {
          return reply.code(404).send({
            error: { code: 'TEAM_NOT_FOUND', message: 'Team store is not configured' },
          });
        }
        const patch = this.parseMeetingDefaultsPatch(req.body);
        if (!patch) {
          return reply.code(400).send({
            error: { code: 'INVALID_PAYLOAD', message: 'Invalid team settings payload' },
          });
        }
        try {
          const team = await this.deps.teamStore.updateTeam(teamId, {
            settings: patch,
            now: Date.now(),
          });
          return { settings: team.settings };
        } catch (err) {
          if (err instanceof TeamStoreError) {
            return reply.code(404).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }
      },
    );

    this.app.get<{
      Params: { teamId: string };
      Querystring: { q?: string; limit?: string; offset?: string };
    }>('/api/teams/:teamId/members', async (req, reply) => {
      const teamId = await authorizeTeamOwner(req, reply, 'team:manage_members');
      if (!teamId) return;
      if (!this.deps.teamStore) return { members: [], total: 0 };
      const limit = req.query.limit ? Number(req.query.limit) : undefined;
      const offset = req.query.offset ? Number(req.query.offset) : undefined;
      return this.deps.teamStore.listMembers({
        teamId,
        query: req.query.q?.trim() || undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined,
      });
    });

    this.app.post<{
      Params: { teamId: string };
      Body: { name?: string; number?: string; email?: string };
    }>('/api/teams/:teamId/members', async (req, reply) => {
      const teamId = await authorizeTeamOwner(req, reply, 'team:manage_members');
      if (!teamId) return;
      if (!this.deps.teamStore) {
        return reply.code(500).send({
          error: { code: 'STORE_UNAVAILABLE', message: 'Team store is not configured' },
        });
      }
      const parsed = z
        .object({
          name: z.string().trim().min(1).max(80),
          number: z.string().trim().min(1).max(40),
          email: z.string().trim().email(),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Member name, number, and valid email are required' },
        });
      }
      const team = await this.deps.teamStore.getTeamById(teamId);
      if (!team) {
        return reply.code(404).send({
          error: { code: 'TEAM_NOT_FOUND', message: 'Team not found' },
        });
      }

      try {
        const now = Date.now();
        const existingUser = this.deps.userStore
          ? await this.deps.userStore.getByEmail(parsed.data.email)
          : null;
        if (existingUser && existingUser.teamId && existingUser.teamId !== teamId) {
          return reply.code(409).send({
            error: {
              code: 'MEMBER_EMAIL_CONFLICT',
              message: 'User is already assigned to another team',
            },
          });
        }
        const member = await this.deps.teamStore.createMember({
          teamId: team.teamId,
          teamName: team.name,
          name: parsed.data.name,
          number: parsed.data.number,
          email: parsed.data.email,
          userId: existingUser?.userId ?? null,
          now,
        });
        if (existingUser && !existingUser.teamId && this.deps.userStore) {
          await this.deps.userStore.assignTeam(existingUser.userId, team.teamId, now);
        }
        return reply.code(201).send({ member });
      } catch (err) {
        if (err instanceof TeamStoreError) {
          const status = err.code === 'MEMBER_EMAIL_CONFLICT' ? 409 : 400;
          return reply.code(status).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.patch<{
      Params: { teamId: string; memberId: string };
      Body: { name?: string; number?: string; email?: string };
    }>('/api/teams/:teamId/members/:memberId', async (req, reply) => {
      const teamId = await authorizeTeamOwner(req, reply, 'team:manage_members');
      if (!teamId) return;
      if (!this.deps.teamStore) {
        return reply.code(404).send({
          error: { code: 'MEMBER_NOT_FOUND', message: 'Team store is not configured' },
        });
      }
      const parsed = z
        .object({
          name: z.string().trim().min(1).max(80).optional(),
          number: z.string().trim().min(1).max(40).optional(),
          email: z.string().trim().email().optional(),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid member update payload' },
        });
      }
      try {
        const member = await this.deps.teamStore.updateMember(teamId, req.params.memberId, {
          ...parsed.data,
          now: Date.now(),
        });
        return { member };
      } catch (err) {
        if (err instanceof TeamStoreError) {
          const status =
            err.code === 'MEMBER_EMAIL_CONFLICT'
              ? 409
              : err.code === 'MEMBER_NOT_FOUND'
                ? 404
                : 400;
          return reply.code(status).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    });

    this.app.delete<{ Params: { teamId: string; memberId: string } }>(
      '/api/teams/:teamId/members/:memberId',
      async (req, reply) => {
        const teamId = await authorizeTeamOwner(req, reply, 'team:manage_members');
        if (!teamId) return;
        if (!this.deps.teamStore) {
          return reply.code(404).send({
            error: { code: 'MEMBER_NOT_FOUND', message: 'Team store is not configured' },
          });
        }
        const existing = await this.deps.teamStore.getMemberById(teamId, req.params.memberId);
        if (!existing) {
          return reply.code(404).send({
            error: { code: 'MEMBER_NOT_FOUND', message: 'Member not found' },
          });
        }
        const deleted = await this.deps.teamStore.deleteMember(teamId, req.params.memberId);
        if (deleted && existing.userId && this.deps.userStore) {
          const user = await this.deps.userStore.getById(existing.userId);
          if (user && user.teamId === teamId) {
            await this.deps.userStore.assignTeam(user.userId, null, Date.now());
          }
        }
        return { deleted };
      },
    );

    this.registerScopedToolCrud('/api/teams/:teamId/tools', 'team', (req, reply) =>
      authorizeTeamOwner(req, reply, 'team:manage_tools'),
    );
  }

  private registerPersonalRoutes(): void {
    const resolvePersonalOwner = async (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ): Promise<string | null> => {
      const actor = await requireAuthenticatedUser(
        req,
        reply,
        this.deps.authService,
        this.deps.config.AUTH_ENABLED,
      );
      if (!actor || actor.kind !== 'user') {
        if (!reply.sent) {
          await reply.code(401).send({
            error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
          });
        }
        return null;
      }
      return actor.userId;
    };

    this.app.get('/api/me/settings', async (req, reply) => {
      const userId = await resolvePersonalOwner(req, reply);
      if (!userId) return;
      const saved = await this.deps.toolConfigStore?.getUserSettings(userId);
      return {
        settings: saved?.settings ?? {
          ...DEFAULT_MEETING_DEFAULTS,
          enabledBuiltInTools: [...DEFAULT_MEETING_DEFAULTS.enabledBuiltInTools],
        },
      };
    });

    this.app.patch('/api/me/settings', async (req, reply) => {
      const userId = await resolvePersonalOwner(req, reply);
      if (!userId) return;
      if (!this.deps.toolConfigStore) {
        return reply.code(500).send({
          error: { code: 'STORE_UNAVAILABLE', message: 'Tool config store is not configured' },
        });
      }
      const patch = this.parseMeetingDefaultsPatch(req.body);
      if (!patch) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid personal settings payload' },
        });
      }
      const current = await this.deps.toolConfigStore.getUserSettings(userId);
      const base = current?.settings ?? DEFAULT_MEETING_DEFAULTS;
      const merged: MeetingDefaults = {
        ...base,
        ...patch,
        enabledBuiltInTools: [
          ...(patch.enabledBuiltInTools ?? base.enabledBuiltInTools),
        ],
      };
      const saved = await this.deps.toolConfigStore.saveUserSettings(userId, merged, Date.now());
      return { settings: saved.settings };
    });

    this.registerScopedToolCrud('/api/me/tools', 'personal', resolvePersonalOwner);
  }

  private registerAgentRoutes(): void {
    const BUILTIN_TOOL_CATALOG = [
      {
        id: 'generate_card' as const,
        name: 'Card Generation',
        description: 'Generate Markdown cards and artifacts in the shared call workspace.',
      },
      {
        id: 'summarize_transcript' as const,
        name: 'Transcript Summary',
        description: 'Summarize the active call conversation transcript on request.',
      },
    ];

    const createAgentBodySchema = z.object({
      name: z.string(),
      customPrompt: z.string().default(''),
      voice: z.string().default('default'),
      enabledBuiltInTools: z.array(z.string()).default([]),
      enabledServerMcpIds: z.array(z.string()).default([]),
      enabledToolConfigIds: z.array(z.string()).default([]),
    });

    const updateAgentBodySchema = z.object({
      name: z.string().optional(),
      customPrompt: z.string().optional(),
      voice: z.string().optional(),
      enabledBuiltInTools: z.array(z.string()).optional(),
      enabledServerMcpIds: z.array(z.string()).optional(),
      enabledToolConfigIds: z.array(z.string()).optional(),
    });

    const mapAgentStoreError = (
      err: unknown,
      reply: import('fastify').FastifyReply,
    ) => {
      if (err instanceof AgentStoreError) {
        const status =
          err.code === 'AGENT_NOT_FOUND'
            ? 404
            : err.code === 'MAX_AGENTS_EXCEEDED'
              ? 409
              : 400;
        return reply.code(status).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    };

    const resolvePersonalAgentOwner = async (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ): Promise<string | null> => {
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        'personal:manage_settings',
        {
          authEnabled: this.deps.config.AUTH_ENABLED,
          allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
        },
      );
      if (!actor || actor.kind !== 'user') {
        if (!reply.sent) {
          await reply.code(401).send({
            error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
          });
        }
        return null;
      }
      return actor.userId;
    };

    const authorizeTeamRead = async (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ): Promise<{ teamId: string; canEdit: boolean } | null> => {
      const { teamId } = req.params as { teamId: string };
      const actor = await requireAuthenticatedUser(
        req,
        reply,
        this.deps.authService,
        this.deps.config.AUTH_ENABLED,
      );
      if (!actor) return null;
      if (actor.kind !== 'user') {
        await reply.code(401).send({
          error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
        });
        return null;
      }
      const isAdmin = actor.globalRole === 'admin';
      const isSameTeam = actor.teamId === teamId;
      if (!isAdmin && !isSameTeam) {
        await reply.code(403).send({
          error: { code: 'FORBIDDEN', message: 'Not a member of this team' },
        });
        return null;
      }
      const canEdit =
        isAdmin ||
        hasGlobalPermission(actor, 'team:manage_tools', {
          authEnabled: this.deps.config.AUTH_ENABLED,
          allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
          teamId,
        });
      return { teamId, canEdit };
    };

    const authorizeTeamWrite = async (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ): Promise<string | null> => {
      const { teamId } = req.params as { teamId: string };
      const actor = await requireGlobalPermission(
        req,
        reply,
        this.deps.authService,
        'team:manage_tools',
        {
          authEnabled: this.deps.config.AUTH_ENABLED,
          allowGuestJoin: this.deps.config.ALLOW_GUEST_JOIN,
          teamId,
        },
      );
      if (!actor) return null;
      return teamId;
    };

    this.app.get('/api/agents/catalog', async (req, reply) => {
      const actor = await requireAuthenticatedUser(
        req,
        reply,
        this.deps.authService,
        this.deps.config.AUTH_ENABLED,
      );
      if (!actor) return;

      const serverMcps =
        this.deps.mcpClientManager?.getServerStatuses().map((s) => ({
          id: s.id,
          name: s.name,
          connected: s.connected,
          toolCount: s.toolCount,
        })) ?? [];

      return {
        builtInTools: BUILTIN_TOOL_CATALOG,
        serverMcps,
        voices: [...AGENT_VOICES],
      };
    });

    this.app.get('/api/me/agents', async (req, reply) => {
      const ownerId = await resolvePersonalAgentOwner(req, reply);
      if (!ownerId) return;
      if (!this.deps.agentStore) {
        return { agents: [] as AgentConfigRecord[] };
      }
      const agents = await this.deps.agentStore.listAgents('personal', ownerId);
      return { agents };
    });

    this.app.post('/api/me/agents', async (req, reply) => {
      const ownerId = await resolvePersonalAgentOwner(req, reply);
      if (!ownerId) return;
      if (!this.deps.agentStore) {
        return reply.code(500).send({
          error: { code: 'STORE_UNAVAILABLE', message: 'Agent store is not configured' },
        });
      }
      const parsed = createAgentBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid agent payload' },
        });
      }
      try {
        const agent = await this.deps.agentStore.createAgent({
          scope: 'personal',
          ownerId,
          name: parsed.data.name,
          customPrompt: parsed.data.customPrompt,
          voice: parsed.data.voice as AgentConfigRecord['voice'],
          enabledBuiltInTools: parsed.data.enabledBuiltInTools as AgentConfigRecord['enabledBuiltInTools'],
          enabledServerMcpIds: parsed.data.enabledServerMcpIds,
          enabledToolConfigIds: parsed.data.enabledToolConfigIds,
          now: Date.now(),
        });
        return reply.code(201).send({ agent });
      } catch (err) {
        return mapAgentStoreError(err, reply);
      }
    });

    this.app.patch<{ Params: { agentId: string } }>(
      '/api/me/agents/:agentId',
      async (req, reply) => {
        const ownerId = await resolvePersonalAgentOwner(req, reply);
        if (!ownerId) return;
        if (!this.deps.agentStore) {
          return reply.code(500).send({
            error: { code: 'STORE_UNAVAILABLE', message: 'Agent store is not configured' },
          });
        }
        const parsed = updateAgentBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send({
            error: { code: 'INVALID_PAYLOAD', message: 'Invalid agent update payload' },
          });
        }
        try {
          const agent = await this.deps.agentStore.updateAgent(
            'personal',
            ownerId,
            req.params.agentId,
            {
              ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
              ...(parsed.data.customPrompt !== undefined
                ? { customPrompt: parsed.data.customPrompt }
                : {}),
              ...(parsed.data.voice !== undefined
                ? { voice: parsed.data.voice as AgentConfigRecord['voice'] }
                : {}),
              ...(parsed.data.enabledBuiltInTools !== undefined
                ? {
                    enabledBuiltInTools: parsed.data
                      .enabledBuiltInTools as AgentConfigRecord['enabledBuiltInTools'],
                  }
                : {}),
              ...(parsed.data.enabledServerMcpIds !== undefined
                ? { enabledServerMcpIds: parsed.data.enabledServerMcpIds }
                : {}),
              ...(parsed.data.enabledToolConfigIds !== undefined
                ? { enabledToolConfigIds: parsed.data.enabledToolConfigIds }
                : {}),
              now: Date.now(),
            },
          );
          return { agent };
        } catch (err) {
          return mapAgentStoreError(err, reply);
        }
      },
    );

    this.app.delete<{ Params: { agentId: string } }>(
      '/api/me/agents/:agentId',
      async (req, reply) => {
        const ownerId = await resolvePersonalAgentOwner(req, reply);
        if (!ownerId) return;
        if (!this.deps.agentStore) {
          return reply.code(404).send({
            error: { code: 'AGENT_NOT_FOUND', message: 'Agent not found' },
          });
        }
        const deleted = await this.deps.agentStore.deleteAgent(
          'personal',
          ownerId,
          req.params.agentId,
        );
        if (!deleted) {
          return reply.code(404).send({
            error: { code: 'AGENT_NOT_FOUND', message: 'Agent not found' },
          });
        }
        return { ok: true, deleted: true };
      },
    );

    this.app.get<{ Params: { teamId: string } }>(
      '/api/teams/:teamId/agents',
      async (req, reply) => {
        const auth = await authorizeTeamRead(req, reply);
        if (!auth) return;
        if (!this.deps.agentStore) {
          return { agents: [] as AgentConfigRecord[], canEdit: auth.canEdit };
        }
        const agents = await this.deps.agentStore.listAgents('team', auth.teamId);
        return { agents, canEdit: auth.canEdit };
      },
    );

    this.app.post<{ Params: { teamId: string } }>(
      '/api/teams/:teamId/agents',
      async (req, reply) => {
        const teamId = await authorizeTeamWrite(req, reply);
        if (!teamId) return;
        if (!this.deps.agentStore) {
          return reply.code(500).send({
            error: { code: 'STORE_UNAVAILABLE', message: 'Agent store is not configured' },
          });
        }
        const parsed = createAgentBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send({
            error: { code: 'INVALID_PAYLOAD', message: 'Invalid team agent payload' },
          });
        }
        try {
          const agent = await this.deps.agentStore.createAgent({
            scope: 'team',
            ownerId: teamId,
            name: parsed.data.name,
            customPrompt: parsed.data.customPrompt,
            voice: parsed.data.voice as AgentConfigRecord['voice'],
            enabledBuiltInTools: parsed.data.enabledBuiltInTools as AgentConfigRecord['enabledBuiltInTools'],
            enabledServerMcpIds: parsed.data.enabledServerMcpIds,
            enabledToolConfigIds: parsed.data.enabledToolConfigIds,
            now: Date.now(),
          });
          return reply.code(201).send({ agent });
        } catch (err) {
          return mapAgentStoreError(err, reply);
        }
      },
    );

    this.app.patch<{ Params: { teamId: string; agentId: string } }>(
      '/api/teams/:teamId/agents/:agentId',
      async (req, reply) => {
        const teamId = await authorizeTeamWrite(req, reply);
        if (!teamId) return;
        if (!this.deps.agentStore) {
          return reply.code(500).send({
            error: { code: 'STORE_UNAVAILABLE', message: 'Agent store is not configured' },
          });
        }
        const parsed = updateAgentBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send({
            error: { code: 'INVALID_PAYLOAD', message: 'Invalid team agent update payload' },
          });
        }
        try {
          const agent = await this.deps.agentStore.updateAgent(
            'team',
            teamId,
            req.params.agentId,
            {
              ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
              ...(parsed.data.customPrompt !== undefined
                ? { customPrompt: parsed.data.customPrompt }
                : {}),
              ...(parsed.data.voice !== undefined
                ? { voice: parsed.data.voice as AgentConfigRecord['voice'] }
                : {}),
              ...(parsed.data.enabledBuiltInTools !== undefined
                ? {
                    enabledBuiltInTools: parsed.data
                      .enabledBuiltInTools as AgentConfigRecord['enabledBuiltInTools'],
                  }
                : {}),
              ...(parsed.data.enabledServerMcpIds !== undefined
                ? { enabledServerMcpIds: parsed.data.enabledServerMcpIds }
                : {}),
              ...(parsed.data.enabledToolConfigIds !== undefined
                ? { enabledToolConfigIds: parsed.data.enabledToolConfigIds }
                : {}),
              now: Date.now(),
            },
          );
          return { agent };
        } catch (err) {
          return mapAgentStoreError(err, reply);
        }
      },
    );

    this.app.delete<{ Params: { teamId: string; agentId: string } }>(
      '/api/teams/:teamId/agents/:agentId',
      async (req, reply) => {
        const teamId = await authorizeTeamWrite(req, reply);
        if (!teamId) return;
        if (!this.deps.agentStore) {
          return reply.code(404).send({
            error: { code: 'AGENT_NOT_FOUND', message: 'Agent not found' },
          });
        }
        const deleted = await this.deps.agentStore.deleteAgent(
          'team',
          teamId,
          req.params.agentId,
        );
        if (!deleted) {
          return reply.code(404).send({
            error: { code: 'AGENT_NOT_FOUND', message: 'Agent not found' },
          });
        }
        return { ok: true, deleted: true };
      },
    );

    this.app.get<{ Params: { roomId: string } }>(
      '/api/rooms/:roomId/agents',
      async (req, reply) => {
        let roomId: string;
        try {
          roomId = normalizeRoomId(req.params.roomId);
        } catch (err) {
          if (err instanceof RoomError && err.code === 'INVALID_ROOM_ID') {
            return reply.code(400).send({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }

        const { actor, disabled } = await resolveRequestActor(req, this.deps.authService);
        if (disabled) {
          return reply.code(401).send({
            error: { code: 'ACCOUNT_DISABLED', message: 'User account is disabled' },
          });
        }
        if (this.deps.config.AUTH_ENABLED && !this.deps.config.ALLOW_GUEST_JOIN && actor.kind !== 'user') {
          return reply.code(401).send({
            error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
          });
        }

        const activeRoom = this.deps.roomRegistry.getRoom(roomId);
        const config = activeRoom
          ? await activeRoom.roomManager.store.getMeetingConfig()
          : this.deps.roomRegistry.getPendingRoomConfig(roomId);
        if (!config) {
          return reply.code(404).send({
            error: { code: 'ROOM_NOT_FOUND', message: 'Room not found' },
          });
        }

        if (
          this.deps.config.AUTH_ENABLED &&
          config.meetingType === 'team' &&
          actor.globalRole !== 'admin' &&
          (actor.kind !== 'user' || actor.teamId !== config.teamId)
        ) {
          return reply.code(403).send({
            error: { code: 'FORBIDDEN', message: 'Team meeting agents are restricted to team members' },
          });
        }

        return this.deps.roomRegistry.getRoomAgents(roomId);
      },
    );
  }

  private registerSocketHandlers(): void {
    this.io.use((socket, next) => {
      void (async () => {
        if (!this.deps.authService) {
          (socket.data as { actor?: AuthActor }).actor = {
            kind: 'guest',
            displayName: 'Guest',
            globalRole: 'guest',
            teamId: null,
          };
          next();
          return;
        }
        const cookies = parseCookieHeader(socket.handshake.headers.cookie);
        const { actor, disabled } = await this.deps.authService.resolveActorFromToken(
          cookies[SESSION_COOKIE_NAME],
        );
        if (disabled) {
          next(new Error('ACCOUNT_DISABLED'));
          return;
        }
        if (
          this.deps.config.AUTH_ENABLED &&
          !this.deps.config.ALLOW_GUEST_JOIN &&
          actor.kind !== 'user'
        ) {
          next(new Error('AUTH_REQUIRED'));
          return;
        }
        (socket.data as { actor?: AuthActor }).actor = actor;
        next();
      })().catch((err) => next(err instanceof Error ? err : new Error('AUTH_ERROR')));
    });

    this.io.on('connection', (socket) => {
      this.log.info({ socketId: socket.id }, 'Signaling socket connected');

      this.handleAck(socket, 'room:join', async (raw) => {
        if (this.socketToMembership.has(socket.id)) {
          throw new RoomError('ALREADY_JOINED', 'Socket has already joined a room');
        }
        const {
          roomId: rawRoomId,
          displayName,
          clientId,
          hostToken,
        } = this.parsePayload(joinSchema, raw);
        const roomId = normalizeRoomId(rawRoomId);
        const actor: AuthActor = (socket.data as { actor?: AuthActor }).actor ?? {
          kind: 'guest',
          displayName: 'Guest',
          globalRole: 'guest',
          teamId: null,
        };

        const pendingConfig = this.deps.roomRegistry.getPendingRoomConfig(roomId);
        const existingRoom = this.deps.roomRegistry.getRoom(roomId);
        const effectiveConfig = existingRoom
          ? await existingRoom.roomManager.store.getMeetingConfig()
          : pendingConfig;

        if (effectiveConfig?.meetingType === 'team') {
          if (actor.kind !== 'user') {
            throw new RoomError('AUTH_REQUIRED', 'Sign-in is required to join team meetings');
          }
          if (actor.globalRole !== 'admin' && actor.teamId !== effectiveConfig.teamId) {
            throw new RoomError(
              'TEAM_MEMBERSHIP_REQUIRED',
              'Only members of this team can join this team meeting',
            );
          }
        } else if (
          this.deps.config.AUTH_ENABLED &&
          !this.deps.config.ALLOW_GUEST_JOIN &&
          actor.kind !== 'user'
        ) {
          throw new RoomError('AUTH_REQUIRED', 'Sign-in is required to join meetings');
        }

        const room = await this.deps.roomRegistry.getOrCreateRoom(roomId);
        const meetingConfig = await room.roomManager.store.getMeetingConfig();

        const banKeys: string[] = [];
        if (actor.kind === 'user') banKeys.push(`user:${actor.userId}`);
        if (clientId) banKeys.push(`client:${clientId}`);
        if (banKeys.length > 0 && (await room.roomManager.store.isBanned(banKeys))) {
          throw new RoomError('BANNED_FROM_ROOM', 'You have been removed from this meeting');
        }

        const isOwnerMatch =
          Boolean(meetingConfig.hostToken && hostToken && meetingConfig.hostToken === hostToken) ||
          Boolean(
            meetingConfig.ownerUserId &&
              actor.kind === 'user' &&
              meetingConfig.ownerUserId === actor.userId,
          );

        let currentPeers = await room.roomManager.store.listPeers();
        const isReconnect = Boolean(
          clientId && currentPeers.some((p) => p.clientId === clientId),
        );
        if (meetingConfig.settings.locked && !isOwnerMatch && !isReconnect) {
          throw new RoomError('ROOM_LOCKED', 'Meeting room is locked');
        }

        if (clientId) {
          const stalePeer = currentPeers.find((p) => p.clientId === clientId);
          if (stalePeer) {
            for (const [sockId, membership] of this.socketToMembership.entries()) {
              if (membership.roomId === roomId && membership.peerId === stalePeer.peerId) {
                this.socketToMembership.delete(sockId);
              }
            }
            await this.cleanupPeerById(roomId, stalePeer.peerId, { skipRoomEmpty: true });
            currentPeers = await room.roomManager.store.listPeers();
          }
        }

        const maxParticipants = this.resolveMaxParticipants();
        if (currentPeers.length >= maxParticipants) {
          throw new RoomError('ROOM_FULL', 'Meeting room is full');
        }

        const currentHostPeerId = await room.roomManager.store.getHostPeerId();
        let assignedRole: RoomRole;
        if (isOwnerMatch || (!currentHostPeerId && currentPeers.length === 0)) {
          assignedRole = 'host';
        } else {
          assignedRole = meetingConfig.settings.defaultJoinRole;
        }

        const peerId = crypto.randomUUID();
        const result = await room.roomManager.joinPeer(peerId, displayName, clientId, {
          userId: actor.kind === 'user' ? actor.userId : undefined,
          roomRole: assignedRole,
        });

        let hostPeerId = currentHostPeerId;
        if (assignedRole === 'host') {
          if (currentHostPeerId && currentHostPeerId !== peerId) {
            await room.roomManager.store.updatePeerRole(currentHostPeerId, 'moderator');
          }
          await room.roomManager.store.setHostPeerId(peerId);
          hostPeerId = peerId;
        }

        const labels = resolveUniquePeerLabels(await room.roomManager.store.listPeers());
        const participantLabel = labels.get(peerId) ?? displayName;
        const bargeInEnabled = await room.roomManager.store.getBargeInEnabled();
        const session = await this.deps.sessionManager?.ensureActiveSession(
          participantLabel,
          roomId,
          {
            meetingType: meetingConfig.meetingType,
            teamId: meetingConfig.teamId,
            ownerUserId: meetingConfig.ownerUserId,
            userId: actor.kind === 'user' ? actor.userId : undefined,
          },
        );

        this.socketToMembership.set(socket.id, { roomId, peerId });
        await socket.join(roomId);
        socket.to(roomId).emit('peer:joined', {
          peerId,
          displayName,
          roomRole: assignedRole,
        });
        this.log.info(
          { socketId: socket.id, roomId, peerId, displayName, roomRole: assignedRole },
          'Peer joined signaling room',
        );

        const roomAgentsInfo = await this.deps.roomRegistry.getRoomAgents(roomId);

        return {
          roomId,
          ...result,
          aiAgents: roomAgentsInfo.active,
          availableAgents: roomAgentsInfo.available,
          bargeInEnabled,
          roomRole: assignedRole,
          permissions: getEffectiveRoomPermissions(assignedRole, meetingConfig.settings),
          hostPeerId,
          meetingType: meetingConfig.meetingType,
          teamId: meetingConfig.teamId ?? null,
          settings: meetingConfig.settings,
          ...(session
            ? {
                sessionId: session.sessionId,
                artifacts: session.artifacts,
                transcript: session.transcript,
              }
            : {}),
        };
      });

      this.handleAck(socket, 'room:leave', async () => {
        await this.cleanupSocketPeer(socket);
        return {};
      });

      this.handleAck(socket, 'transport:create', async (raw) => {
        const { room, peerId } = this.requireJoinedRoom(socket);
        const { direction } = this.parsePayload(transportCreateSchema, raw);
        return room.roomManager.createWebRtcTransport(peerId, direction);
      });

      this.handleAck(socket, 'transport:connect', async (raw) => {
        const { room, peerId } = this.requireJoinedRoom(socket);
        const { transportId, dtlsParameters } = this.parsePayload(transportConnectSchema, raw);
        await room.roomManager.connectTransport(
          peerId,
          transportId,
          dtlsParameters as unknown as mediasoupTypes.DtlsParameters,
        );
        return {};
      });

      this.handleAck(socket, 'producer:create', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { transportId, kind, rtpParameters, appData, paused } = this.parsePayload(
          producerCreateSchema,
          raw,
        );
        const requiredPerm: RoomPermission =
          appData.source === 'mic'
            ? 'media:publish_audio'
            : appData.source === 'screen'
              ? 'media:publish_screen'
              : 'media:publish_video';
        await this.requireRoomPermission(room, peerId, requiredPerm);
        const stored = await room.roomManager.createProducer(
          peerId,
          transportId,
          kind,
          rtpParameters as unknown as mediasoupTypes.RtpParameters,
          appData,
          { paused },
        );
        socket.to(roomId).emit('producer:new', stored);
        if (stored.kind === 'audio') {
          room.aiAgentManager.handleHumanAudioProducer(stored.producerId);
          room.transcriptionService?.handleProducerNew(peerId, stored.producerId, 'audio');
        }
        return { producerId: stored.producerId };
      });

      this.handleAck(socket, 'producer:pause', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { producerId } = this.parsePayload(producerIdSchema, raw);
        await room.roomManager.setProducerPaused(peerId, producerId, true);
        room.aiAgentManager.handleProducerPaused(peerId, producerId);
        this.deps.onProducerPaused?.(peerId, producerId);
        socket.to(roomId).emit('producer:paused', { producerId, peerId });
        return {};
      });

      this.handleAck(socket, 'producer:resume', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { producerId } = this.parsePayload(producerIdSchema, raw);
        await room.roomManager.setProducerPaused(peerId, producerId, false);
        room.aiAgentManager.handleProducerResumed(peerId, producerId);
        this.deps.onProducerResumed?.(peerId, producerId);
        socket.to(roomId).emit('producer:resumed', { producerId, peerId });
        return {};
      });

      this.handleAck(socket, 'producer:close', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { producerId } = this.parsePayload(producerIdSchema, raw);
        const closingProd = await room.roomManager.store.getProducer(producerId);
        await room.roomManager.closeProducer(peerId, producerId);
        room.aiAgentManager.handleProducerClosed(producerId, peerId, closingProd?.appData.source);
        void room.transcriptionService?.handleProducerClosed(producerId);
        this.deps.onProducerClosed?.(producerId, peerId, closingProd?.appData.source);
        socket.to(roomId).emit('producer:closed', { producerId, peerId });
        return {};
      });

      this.handleAck(socket, 'consumer:create', async (raw) => {
        const { room, peerId } = this.requireJoinedRoom(socket);
        const { transportId, producerId, rtpCapabilities } = this.parsePayload(
          consumerCreateSchema,
          raw,
        );
        return room.roomManager.createConsumer(
          peerId,
          transportId,
          producerId,
          rtpCapabilities as unknown as mediasoupTypes.RtpCapabilities,
        );
      });

      this.handleAck(socket, 'consumer:resume', async (raw) => {
        const { room, peerId } = this.requireJoinedRoom(socket);
        const { consumerId } = this.parsePayload(consumerIdSchema, raw);
        await room.roomManager.resumeConsumer(peerId, consumerId);
        return {};
      });

      this.handleAck(socket, 'consumer:setPreferredLayers', async (raw) => {
        const { room, peerId } = this.requireJoinedRoom(socket);
        const { consumerId, spatialLayer, temporalLayer } = this.parsePayload(
          setPreferredLayersSchema,
          raw,
        );
        await room.roomManager.setPreferredLayers(
          peerId,
          consumerId,
          spatialLayer,
          temporalLayer,
        );
        return {};
      });

      this.handleAck(socket, 'ai:invite', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'ai:invite');
        const { agentId } = this.parsePayload(optionalAgentIdSchema, raw ?? {}) ?? {};
        this.log.info({ roomId, peerId, agentId }, 'AI agent invite requested');
        const aiState = await this.deps.roomRegistry.inviteAi(roomId, agentId);
        const agents = room.aiAgentManager.listActiveAgents();
        const targetId = agentId ?? FALLBACK_AGENT_ID;
        const agent = room.aiAgentManager.getAgentInfo(targetId) ?? agents[0];
        return { aiState, state: aiState, ...(agent ? { agent } : {}), agents };
      });

      this.handleAck(socket, 'ai:remove', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'ai:remove');
        const { agentId } = this.parsePayload(optionalAgentIdSchema, raw ?? {}) ?? {};
        this.log.info({ roomId, peerId, agentId }, 'AI agent removal requested');
        const aiState = await this.deps.roomRegistry.removeAi(roomId, agentId);
        const agents = room.aiAgentManager.listActiveAgents();
        return { aiState, state: aiState, agents };
      });

      this.handleAck(socket, 'ai:set-standby', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'ai:configure');
        const { standby, agentId } = this.parsePayload(setStandbySchema, raw);
        this.log.info({ roomId, peerId, standby, agentId }, 'AI agent standby state change requested');
        const aiState = await this.deps.roomRegistry.setAiStandby(roomId, standby, agentId);
        const agents = room.aiAgentManager.listActiveAgents();
        if (!agentId && agents.length === 0) {
          return { aiState };
        }
        return { aiState, state: aiState, ...(agentId ? { agentId } : {}), agents };
      });

      this.handleAck(socket, 'ai:set-barge-in', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'ai:configure');
        const { enabled } = this.parsePayload(setBargeInSchema, raw);
        const bargeInEnabled = await this.deps.roomRegistry.setAiBargeIn(roomId, enabled);
        await room.roomManager.store.setBargeInEnabled(bargeInEnabled);
        this.log.info({ roomId, peerId, bargeInEnabled }, 'AI barge-in setting updated');
        this.io.to(roomId).emit('ai:barge-in', { enabled: bargeInEnabled });
        return { bargeInEnabled };
      });

      this.handleAck(socket, 'session:dismiss-artifact', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'artifacts:dismiss');
        if (!this.deps.sessionManager) {
          throw new RoomError('SESSION_UNAVAILABLE', 'Session manager is not configured');
        }
        const { artifactId } = this.parsePayload(dismissArtifactSchema, raw);
        await this.deps.sessionManager.dismissArtifact(artifactId, roomId);
        return { artifactId };
      });

      this.handleAck(socket, 'room:set-role', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'room:assign_role');
        const { targetPeerId, roomRole } = this.parsePayload(setRoleSchema, raw);
        if (targetPeerId === peerId) {
          throw new RoomError('FORBIDDEN', 'Host cannot change their own role via room:set-role');
        }
        const target = await room.roomManager.store.getPeer(targetPeerId);
        if (!target) {
          throw new RoomError('PEER_NOT_FOUND', 'Target peer not found');
        }
        await room.roomManager.store.updatePeerRole(targetPeerId, roomRole);
        const meetingConfig = await room.roomManager.store.getMeetingConfig();
        const permissions = getEffectiveRoomPermissions(roomRole, meetingConfig.settings);
        this.io.to(roomId).emit('room:role-changed', {
          peerId: targetPeerId,
          roomRole,
          permissions,
        });
        return { peerId: targetPeerId, roomRole, permissions };
      });

      this.handleAck(socket, 'room:transfer-host', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'room:transfer_host');
        const { targetPeerId } = this.parsePayload(targetPeerSchema, raw);
        if (targetPeerId === peerId) {
          throw new RoomError('INVALID_INPUT', 'Target peer is already host');
        }
        const target = await room.roomManager.store.getPeer(targetPeerId);
        if (!target) {
          throw new RoomError('PEER_NOT_FOUND', 'Target peer not found');
        }
        await room.roomManager.store.updatePeerRole(peerId, 'moderator');
        await room.roomManager.store.updatePeerRole(targetPeerId, 'host');
        await room.roomManager.store.setHostPeerId(targetPeerId);
        const meetingConfig = await room.roomManager.store.getMeetingConfig();
        this.io.to(roomId).emit('room:role-changed', {
          peerId,
          roomRole: 'moderator',
          permissions: getEffectiveRoomPermissions('moderator', meetingConfig.settings),
        });
        this.io.to(roomId).emit('room:role-changed', {
          peerId: targetPeerId,
          roomRole: 'host',
          permissions: getEffectiveRoomPermissions('host', meetingConfig.settings),
        });
        this.io.to(roomId).emit('room:host-changed', { hostPeerId: targetPeerId });
        return { hostPeerId: targetPeerId };
      });

      this.handleAck(socket, 'room:update-settings', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'room:manage_settings');
        const patch = this.parsePayload(updateRoomSettingsSchema, raw);
        const settings = await room.roomManager.store.updateSettings(patch);
        this.io.to(roomId).emit('room:settings-updated', { settings });
        return { settings };
      });

      this.handleAck(socket, 'room:mute-peer', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { actorRole } = await this.requireRoomPermission(room, peerId, 'room:mute_peer');
        const { targetPeerId } = this.parsePayload(targetPeerSchema, raw);
        const target = await room.roomManager.store.getPeer(targetPeerId);
        if (!target) {
          throw new RoomError('PEER_NOT_FOUND', 'Target peer not found');
        }
        if (!canModerateTarget(actorRole, target.roomRole ?? 'participant')) {
          throw new RoomError('FORBIDDEN', 'Cannot moderate a peer with equal or higher role');
        }
        await this.mutePeerMicProducers(room, roomId, targetPeerId, peerId);
        return { targetPeerId };
      });

      this.handleAck(socket, 'room:mute-all', async () => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { actorRole } = await this.requireRoomPermission(room, peerId, 'room:mute_all');
        const peers = await room.roomManager.store.listPeers();
        for (const p of peers) {
          if (p.peerId === peerId) continue;
          if (!canModerateTarget(actorRole, p.roomRole ?? 'participant')) continue;
          await this.mutePeerMicProducers(room, roomId, p.peerId, peerId);
        }
        return {};
      });

      this.handleAck(socket, 'room:stop-share', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { actorRole } = await this.requireRoomPermission(room, peerId, 'room:stop_share');
        const { targetPeerId } = this.parsePayload(targetPeerSchema, raw);
        const target = await room.roomManager.store.getPeer(targetPeerId);
        if (!target) {
          throw new RoomError('PEER_NOT_FOUND', 'Target peer not found');
        }
        if (!canModerateTarget(actorRole, target.roomRole ?? 'participant')) {
          throw new RoomError('FORBIDDEN', 'Cannot moderate a peer with equal or higher role');
        }
        const producers = await room.roomManager.store.listProducers();
        for (const prod of producers) {
          if (prod.peerId === targetPeerId && prod.appData.source === 'screen') {
            await room.roomManager.closeProducer(targetPeerId, prod.producerId);
            room.aiAgentManager.handleProducerClosed(prod.producerId, targetPeerId, 'screen');
            this.deps.onProducerClosed?.(prod.producerId, targetPeerId, 'screen');
            this.io.to(roomId).emit('producer:closed', {
              producerId: prod.producerId,
              peerId: targetPeerId,
            });
          }
        }
        return { targetPeerId };
      });

      this.handleAck(socket, 'room:kick', async (raw) => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        const { actorRole } = await this.requireRoomPermission(room, peerId, 'room:kick');
        const { targetPeerId, ban } = this.parsePayload(kickPeerSchema, raw);
        const target = await room.roomManager.store.getPeer(targetPeerId);
        if (!target) {
          throw new RoomError('PEER_NOT_FOUND', 'Target peer not found');
        }
        if (!canModerateTarget(actorRole, target.roomRole ?? 'participant')) {
          throw new RoomError('FORBIDDEN', 'Cannot kick a peer with equal or higher role');
        }
        if (ban !== false) {
          const now = Date.now();
          if (target.userId) {
            await room.roomManager.store.addBan({
              key: `user:${target.userId}`,
              bannedByPeerId: peerId,
              bannedAt: now,
            });
          }
          if (target.clientId) {
            await room.roomManager.store.addBan({
              key: `client:${target.clientId}`,
              bannedByPeerId: peerId,
              bannedAt: now,
            });
          }
        }

        const targetSocket = this.findSocketByPeerId(roomId, targetPeerId);
        if (targetSocket) {
          this.socketToMembership.delete(targetSocket.id);
          targetSocket.emit('room:kicked', { banned: ban !== false });
          await targetSocket.leave(roomId);
        }
        await this.cleanupPeerById(roomId, targetPeerId);
        targetSocket?.disconnect(true);
        return { targetPeerId, banned: ban !== false };
      });

      this.handleAck(socket, 'room:end', async () => {
        const { room, roomId, peerId } = this.requireJoinedRoom(socket);
        await this.requireRoomPermission(room, peerId, 'room:end');
        this.io.to(roomId).emit('room:ended', { endedByPeerId: peerId });
        const socketsToDetach: Socket[] = [];
        for (const [sockId, membership] of this.socketToMembership.entries()) {
          if (membership.roomId === roomId) {
            this.socketToMembership.delete(sockId);
            const s = this.io.sockets.sockets.get(sockId);
            if (s) socketsToDetach.push(s);
          }
        }
        await this.deps.roomRegistry.destroyRoom(roomId);
        for (const s of socketsToDetach) {
          await s.leave(roomId);
        }
        return { ended: true };
      });

      socket.on('ai:videoFrame', (raw: unknown) => {
        void this.handleVideoFrameSocket(socket, raw);
      });

      socket.on('disconnect', (reason) => {
        this.log.info({ socketId: socket.id, reason }, 'Signaling socket disconnected');
        void this.cleanupSocketPeer(socket);
      });
    });
  }

  private resolveMaxParticipants(): number {
    return (
      this.deps.maxParticipants ??
      this.deps.config.MAX_PARTICIPANTS_PER_ROOM ??
      DEFAULT_MAX_ROOM_PARTICIPANTS
    );
  }

  private handleAck<T>(
    socket: Socket,
    event: string,
    handler: (payload: unknown) => Promise<T>,
  ): void {
    socket.on(event, async (payload: unknown, ack?: (res: AckResult<T>) => void) => {
      try {
        const data = await handler(payload);
        ack?.({ ok: true, data });
      } catch (err) {
        const code = err instanceof RoomError ? err.code : 'INTERNAL_ERROR';
        const message = err instanceof Error ? err.message : 'Unknown signaling error';
        const membership = this.socketToMembership.get(socket.id);
        this.log.warn(
          {
            socketId: socket.id,
            roomId: membership?.roomId,
            peerId: membership?.peerId,
            event,
            code,
            message,
          },
          'Signaling request failed',
        );
        ack?.({ ok: false, error: { code, message } });
      }
    });
  }

  private parsePayload<T>(schema: z.ZodType<T>, raw: unknown): T {
    const parsed = schema.safeParse(raw ?? {});
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join('; ');
      throw new RoomError('INVALID_INPUT', msg);
    }
    return parsed.data;
  }

  private requireJoinedRoom(socket: Socket): { room: RoomInstance; roomId: string; peerId: string } {
    const membership = this.socketToMembership.get(socket.id);
    if (!membership) {
      throw new RoomError('NOT_JOINED', 'Must join room before issuing signaling commands');
    }
    const room = this.deps.roomRegistry.getRoom(membership.roomId);
    if (!room) {
      throw new RoomError('ROOM_NOT_FOUND', `Room ${membership.roomId} is no longer active`);
    }
    return { room, roomId: membership.roomId, peerId: membership.peerId };
  }

  private async requireRoomPermission(
    room: RoomInstance,
    peerId: string,
    permission: RoomPermission,
  ): Promise<{ actorRole: RoomRole }> {
    const peer = await room.roomManager.store.getPeer(peerId);
    const actorRole: RoomRole = peer?.roomRole ?? 'participant';
    const meetingConfig = await room.roomManager.store.getMeetingConfig();
    if (!hasRoomPermission(actorRole, permission, meetingConfig.settings)) {
      throw new RoomError('FORBIDDEN', `Missing room permission: ${permission}`);
    }
    return { actorRole };
  }

  private findSocketByPeerId(roomId: string, peerId: string): Socket | undefined {
    for (const [sockId, membership] of this.socketToMembership.entries()) {
      if (membership.roomId === roomId && membership.peerId === peerId) {
        return this.io.sockets.sockets.get(sockId);
      }
    }
    return undefined;
  }

  private async mutePeerMicProducers(
    room: RoomInstance,
    roomId: string,
    targetPeerId: string,
    mutedByPeerId: string,
  ): Promise<void> {
    const producers = await room.roomManager.store.listProducers();
    for (const prod of producers) {
      if (prod.peerId === targetPeerId && prod.appData.source === 'mic' && !prod.paused) {
        await room.roomManager.setProducerPaused(targetPeerId, prod.producerId, true);
        room.aiAgentManager.handleProducerPaused(targetPeerId, prod.producerId);
        this.deps.onProducerPaused?.(targetPeerId, prod.producerId);
        this.io.to(roomId).emit('producer:paused', {
          producerId: prod.producerId,
          peerId: targetPeerId,
        });
      }
    }
    const targetSocket = this.findSocketByPeerId(roomId, targetPeerId);
    targetSocket?.emit('room:muted-by-host', { mutedByPeerId });
  }

  private async handleVideoFrameSocket(socket: Socket, raw: unknown): Promise<void> {
    const membership = this.socketToMembership.get(socket.id);
    if (!membership) return;
    const room = this.deps.roomRegistry.getRoom(membership.roomId);
    if (!room) return;

    const { roomId, peerId } = membership;
    const peer = await room.roomManager.store.getPeer(peerId);
    const meetingConfig = await room.roomManager.store.getMeetingConfig();
    if (!hasRoomPermission(peer?.roomRole ?? 'participant', 'ai:video_frame', meetingConfig.settings)) {
      return;
    }
    const parsed = videoFrameSchema.safeParse(raw);
    if (!parsed.success) {
      this.log.debug({ socketId: socket.id, roomId }, 'Dropped invalid ai:videoFrame payload');
      return;
    }

    const approxBytes = Buffer.byteLength(parsed.data.jpegBase64, 'base64');
    if (approxBytes > MAX_FRAME_BYTES) {
      this.log.warn(
        { socketId: socket.id, roomId, peerId, approxBytes, maxBytes: MAX_FRAME_BYTES },
        'Dropped oversized ai:videoFrame payload',
      );
      return;
    }

    const producers = await room.roomManager.store.listProducers();
    const hasActiveProducer = producers.some(
      (p) =>
        p.peerId === peerId &&
        p.kind === 'video' &&
        p.appData.source === parsed.data.source &&
        !p.paused,
    );
    if (!hasActiveProducer) {
      this.log.debug(
        { roomId, peerId, source: parsed.data.source },
        'Dropped ai:videoFrame because peer has no active unpaused producer for source',
      );
      return;
    }

    const latestMembership = this.socketToMembership.get(socket.id);
    if (!latestMembership || latestMembership.peerId !== peerId || latestMembership.roomId !== roomId) {
      return;
    }

    const throttleKey = `${roomId}:${peerId}:${parsed.data.source}`;
    const now = Date.now();
    const lastAccepted = this.lastAcceptedFrameByKey.get(throttleKey) ?? 0;
    if (now - lastAccepted < MIN_FRAME_INTERVAL_MS) return;
    this.lastAcceptedFrameByKey.set(throttleKey, now);

    const frame: VideoFramePayload = {
      ...parsed.data,
      peerId,
    };

    this.log.debug(
      {
        roomId,
        peerId,
        source: parsed.data.source,
        bytes: approxBytes,
      },
      'Forwarding ai:videoFrame to AI agent',
    );
    room.aiAgentManager.handleVideoFrame(frame);
    this.deps.onVideoFrame?.(frame);
  }

  private async cleanupSocketPeer(socket: Socket): Promise<void> {
    const membership = this.socketToMembership.get(socket.id);
    if (!membership) return;
    this.socketToMembership.delete(socket.id);
    if (socket.connected) {
      await socket.leave(membership.roomId);
    }
    await this.cleanupPeerById(membership.roomId, membership.peerId);
  }

  private async cleanupPeerById(
    roomId: string,
    peerId: string,
    options?: { skipRoomEmpty?: boolean },
  ): Promise<void> {
    this.lastAcceptedFrameByKey.delete(`${roomId}:${peerId}:webcam`);
    this.lastAcceptedFrameByKey.delete(`${roomId}:${peerId}:screen`);

    const room = this.deps.roomRegistry.getRoom(roomId);
    if (!room) return;

    const producers = await room.roomManager.store.listProducers();
    const peerProducerSources = new Map(
      producers.filter((p) => p.peerId === peerId).map((p) => [p.producerId, p.appData.source]),
    );

    const closedProducers = await room.roomManager.leavePeer(peerId);
    for (const producerId of closedProducers) {
      const source = peerProducerSources.get(producerId);
      room.aiAgentManager.handleProducerClosed(producerId, peerId, source);
      void room.transcriptionService?.handleProducerClosed(producerId);
      this.deps.onProducerClosed?.(producerId, peerId, source);
      this.io.to(roomId).emit('producer:closed', { producerId, peerId });
    }
    room.aiAgentManager.handlePeerLeft(peerId);
    this.deps.onPeerLeft?.(peerId);
    this.io.to(roomId).emit('peer:left', { peerId });

    if (!options?.skipRoomEmpty) {
      const remaining = await room.roomManager.store.listPeers();
      if (remaining.length === 0) {
        await this.deps.roomRegistry.destroyRoom(roomId);
        return;
      }

      const currentHost = await room.roomManager.store.getHostPeerId();
      if (currentHost === peerId) {
        const priority: Record<RoomRole, number> = {
          host: 0,
          moderator: 1,
          participant: 2,
          viewer: 3,
        };
        const sorted = [...remaining].sort((a, b) => {
          const pDiff =
            priority[a.roomRole ?? 'participant'] - priority[b.roomRole ?? 'participant'];
          if (pDiff !== 0) return pDiff;
          return (a.joinedAt ?? 0) - (b.joinedAt ?? 0);
        });
        const nextHost = sorted[0];
        if (nextHost) {
          await room.roomManager.store.updatePeerRole(nextHost.peerId, 'host');
          await room.roomManager.store.setHostPeerId(nextHost.peerId);
          const meetingConfig = await room.roomManager.store.getMeetingConfig();
          this.io.to(roomId).emit('room:role-changed', {
            peerId: nextHost.peerId,
            roomRole: 'host',
            permissions: getEffectiveRoomPermissions('host', meetingConfig.settings),
          });
          this.io.to(roomId).emit('room:host-changed', { hostPeerId: nextHost.peerId });
        }
      }
    }
  }
}
