import 'dotenv/config';
import { FileAgentStore } from './agents/FileAgentStore.js';
import { AuthService } from './auth/AuthService.js';
import { FileAuthSessionStore } from './auth/FileAuthSessionStore.js';
import { FileUserStore } from './auth/FileUserStore.js';
import { hashPassword } from './auth/password.js';
import { loadConfig, logConfigSummary, resolveAnnouncedIp } from './config/env.js';
import { createComponentLogger, createLogger } from './logging/logger.js';
import { discoverMcpServers } from './mcp/McpConfig.js';
import { McpClientManager } from './mcp/McpClientManager.js';
import { RoomRegistry } from './mediasoup/RoomRegistry.js';
import { WorkerPool } from './mediasoup/WorkerPool.js';
import { FileSessionStore } from './sessions/FileSessionStore.js';
import { SessionManager } from './sessions/SessionManager.js';
import { SignalingServer } from './signaling/SignalingServer.js';
import { FileTeamStore } from './teams/FileTeamStore.js';
import { CardGenerationModule } from './tools/modules/CardGenerationModule.js';
import { TranscriptSummaryModule } from './tools/modules/TranscriptSummaryModule.js';
import { FileToolConfigStore } from './tools/FileToolConfigStore.js';
import { ToolRegistry } from './tools/ToolRegistry.js';

const config = loadConfig();
const rootLogger = createLogger({
  level: config.LOG_LEVEL,
  pretty: config.LOG_PRETTY,
});
const appLogger = createComponentLogger(rootLogger, 'app');

async function main(): Promise<void> {
  logConfigSummary(config, rootLogger);
  config.ANNOUNCED_IP = await resolveAnnouncedIp(config, { logger: rootLogger });

  const workerPool = new WorkerPool(config, undefined, rootLogger);
  await workerPool.init();

  const serverRef: { current?: SignalingServer } = {};

  const sessionStore = new FileSessionStore(config.SESSION_DATA_DIR, rootLogger);
  const sessionManager = new SessionManager({
    store: sessionStore,
    logger: rootLogger,
    callbacks: {
      onArtifactAdded: (artifact, roomId) => serverRef.current?.broadcastArtifact(roomId, artifact),
      onArtifactRemoved: (artifactId, roomId) =>
        serverRef.current?.broadcastArtifactRemoved(roomId, artifactId),
      onTranscriptEntry: (entry, roomId) =>
        serverRef.current?.broadcastTranscriptEntry(roomId, entry),
    },
  });

  const toolRegistry = new ToolRegistry({
    defaultTimeoutMs: config.AI_TOOL_TIMEOUT_MS,
    logger: rootLogger,
  });
  toolRegistry.registerModule(new CardGenerationModule(sessionManager));
  toolRegistry.registerModule(new TranscriptSummaryModule({ sessionManager, config }));

  const mcpConfigs = await discoverMcpServers({
    modulesDir: config.MCP_MODULES_DIR,
    configPath: config.MCP_CONFIG_PATH,
    serversJson: config.MCP_SERVERS_JSON,
    enabledServers: config.MCP_ENABLED_SERVERS,
    disabledServers: config.MCP_DISABLED_SERVERS,
    baseDir: process.cwd(),
    logger: rootLogger,
  });
  const mcpClientManager = new McpClientManager({
    connectTimeoutMs: config.MCP_CONNECT_TIMEOUT_MS,
    toolRegistry,
    logger: rootLogger,
  });
  const mcpModules = await mcpClientManager.connectAll(mcpConfigs);
  for (const mod of mcpModules) {
    toolRegistry.registerModule(mod);
  }

  const userStore = new FileUserStore(config.USER_DATA_DIR);
  const bootstrapPasswordHash = config.ADMIN_DEFAULT_PASSWORD
    ? await hashPassword(config.ADMIN_DEFAULT_PASSWORD)
    : null;
  for (const adminEmail of config.ADMIN_EMAILS ?? []) {
    await userStore.ensureBootstrapAdmin(adminEmail, { passwordHash: bootstrapPasswordHash });
  }
  const teamStore = new FileTeamStore(config.TEAM_DATA_DIR);
  const toolConfigStore = new FileToolConfigStore(config.TOOL_CONFIG_DATA_DIR);
  const agentStore = new FileAgentStore(config.AGENT_DATA_DIR);
  const authSessionStore = new FileAuthSessionStore(config.AUTH_SESSION_DATA_DIR);
  const authService = new AuthService({
    config,
    userStore,
    teamStore,
    authSessionStore,
  });

  const roomRegistry = new RoomRegistry({
    config,
    workerPool,
    logger: rootLogger,
    sessionManager,
    toolRegistry,
    mcpClientManager,
    teamStore,
    toolConfigStore,
    agentStore,
    callbacks: {
      onSpeakerActive: (roomId, peerId) => serverRef.current?.broadcastSpeakerActive(roomId, peerId),
      onAiStateChange: (roomId, state, message, agents) =>
        serverRef.current?.broadcastAiState(roomId, state, message, agents),
      onAiProducerNew: (roomId, producer) =>
        serverRef.current?.broadcastProducerNew(roomId, producer),
      onAiProducerClosed: (roomId, producerId, peerId) =>
        serverRef.current?.broadcastProducerClosed(roomId, producerId, peerId),
      onToolStatus: (roomId, event) => serverRef.current?.broadcastToolStatus(roomId, event),
    },
  });

  const server = new SignalingServer({
    config,
    workerPool,
    roomRegistry,
    logger: rootLogger,
    sessionManager,
    toolRegistry,
    mcpClientManager,
    authService,
    userStore,
    teamStore,
    toolConfigStore,
    agentStore,
    authSessionStore,
  });
  serverRef.current = server;

  const { url } = await server.listen(config.PORT, '0.0.0.0');
  appLogger.info(
    {
      url,
      workers: workerPool.size,
      maxRooms: config.MAX_ROOMS,
      maxParticipantsPerRoom: config.MAX_PARTICIPANTS_PER_ROOM,
      maxConcurrentAiAgents: config.MAX_CONCURRENT_AI_AGENTS,
      announcedIp: config.ANNOUNCED_IP,
      geminiModel: config.GEMINI_MODEL,
      geminiTextModel: config.GEMINI_TEXT_MODEL,
      loadedTools: toolRegistry.listTools().length,
      mcpServers: mcpClientManager.getServerStatuses().length,
    },
    'AI-VIDCALL backend started',
  );

  const shutdown = async (signal: string) => {
    appLogger.info({ signal }, 'Shutdown signal received; cleaning up');
    await roomRegistry.closeAll();
    await sessionManager.finalizeAllActiveSessions();
    await mcpClientManager.closeAll();
    await toolRegistry.dispose();
    await server.close();
    await workerPool.close();
    appLogger.info({ signal }, 'Backend shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  appLogger.fatal({ err }, 'Fatal backend startup error');
  process.exit(1);
});
