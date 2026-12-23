import os from 'node:os';
import net from 'node:net';
import { z } from 'zod';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
  type LogLevel,
} from '../logging/logger.js';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface AppConfig {
  PORT: number;
  ICE_SERVERS: IceServerConfig[];
  ANNOUNCED_IP: string;
  MEDIASOUP_LISTEN_IP: string;
  MEDIASOUP_MIN_PORT: number;
  MEDIASOUP_MAX_PORT: number;
  MEDIASOUP_WORKERS: number;
  MAX_ROOMS: number;
  MAX_PARTICIPANTS_PER_ROOM: number;
  MAX_CONCURRENT_AI_AGENTS: number;
  GEMINI_API_KEY: string | undefined;
  GEMINI_MODEL: string;
  GEMINI_THINKING_LEVEL?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
  GEMINI_LANGUAGE_CODE: string;
  CORS_ORIGIN: string;
  AI_THINKING_TIMEOUT_MS: number;
  GEMINI_TEXT_MODEL: string;
  MCP_MODULES_DIR: string;
  MCP_CONFIG_PATH: string | undefined;
  MCP_SERVERS_JSON: string | undefined;
  MCP_ENABLED_SERVERS: string[] | undefined;
  MCP_DISABLED_SERVERS: string[] | undefined;
  MCP_CONNECT_TIMEOUT_MS: number;
  SESSION_DATA_DIR: string;
  AI_TOOL_TIMEOUT_MS: number;
  LOG_LEVEL: LogLevel;
  LOG_PRETTY: boolean;
  AUTH_ENABLED: boolean;
  SESSION_SECRET: string | undefined;
  ALLOW_GUEST_JOIN: boolean;
  APP_PUBLIC_URL: string;
  SESSION_TTL_MS: number;
  ADMIN_EMAILS: string[] | undefined;
  ADMIN_DEFAULT_PASSWORD: string | undefined;
  USER_DATA_DIR: string;
  TEAM_DATA_DIR: string;
  TOOL_CONFIG_DATA_DIR: string;
  AGENT_DATA_DIR: string;
  AUTH_SESSION_DATA_DIR: string;
  TRANSCRIPTION_ENABLED: boolean;
  GEMINI_TRANSCRIPTION_MODEL: string;
  TRANSCRIPTION_VAD_RMS_THRESHOLD: number;
  TRANSCRIPTION_SILENCE_HANGOVER_MS: number;
  TRANSCRIPTION_MAX_UTTERANCE_MS: number;
  TRANSCRIPTION_MIN_UTTERANCE_MS: number;
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

const iceServerEntrySchema = z.object({
  urls: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]),
  username: z.string().optional(),
  credential: z.string().optional(),
});

const optionalIceServersSchema = z
  .string()
  .optional()
  .transform((raw, ctx): IceServerConfig[] | undefined => {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ICE_SERVERS must be valid JSON',
      });
      return z.NEVER;
    }
    const validated = z.array(iceServerEntrySchema).safeParse(parsed);
    if (!validated.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ICE_SERVERS must be an array of { urls, username?, credential? } objects',
      });
      return z.NEVER;
    }
    return validated.data;
  });

const optionalTrimmedString = z
  .string()
  .optional()
  .transform((val) => {
    const trimmed = val?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

const optionalCsvStringList = z
  .string()
  .optional()
  .transform((val) => {
    const trimmed = val?.trim();
    if (!trimmed) return undefined;
    const items = trimmed
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return items.length > 0 ? items : undefined;
  });

function parseBooleanString(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  throw new Error(`Invalid boolean string "${raw}"`);
}

function optionalBooleanField(defaultValue: boolean, fieldName: string) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      try {
        return parseBooleanString(val, defaultValue);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err instanceof Error ? err.message : `Invalid ${fieldName} boolean value`,
        });
        return z.NEVER;
      }
    });
}

function createEnvSchema(defaultPretty: boolean) {
  return z
    .object({
      PORT: z.coerce.number().int().min(1).max(65535).default(3001),
      ANNOUNCED_IP: z.string().trim().min(1).default('127.0.0.1'),
      MEDIASOUP_LISTEN_IP: z.string().trim().min(1).default('0.0.0.0'),
      MEDIASOUP_MIN_PORT: z.coerce.number().int().min(1024).max(65534).default(40000),
      MEDIASOUP_MAX_PORT: z.coerce.number().int().min(1025).max(65535).default(40100),
      MEDIASOUP_WORKERS: z.coerce
        .number()
        .int()
        .min(1)
        .max(64)
        .default(Math.max(1, Math.min(os.cpus().length, 4))),
      MAX_ROOMS: z.coerce.number().int().min(1).max(1000).default(50),
      MAX_PARTICIPANTS_PER_ROOM: z.coerce.number().int().min(2).max(32).default(8),
      MAX_CONCURRENT_AI_AGENTS: z.coerce.number().int().min(1).max(100).default(10),
      GEMINI_API_KEY: optionalTrimmedString,
      GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.8-live'),
      GEMINI_THINKING_LEVEL: optionalTrimmedString.pipe(
        z.enum(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']).optional(),
      ),
      GEMINI_LANGUAGE_CODE: z.string().trim().min(1).default('en-IN'),
      CORS_ORIGIN: z.string().trim().min(1).default('http://localhost:5173'),
      AI_THINKING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
      GEMINI_TEXT_MODEL: z.string().trim().min(1).default('gemini-4-hydrogen'),
      MCP_MODULES_DIR: z.string().trim().min(1).default('./mcp-servers'),
      MCP_CONFIG_PATH: optionalTrimmedString,
      MCP_SERVERS_JSON: optionalTrimmedString.superRefine((val, ctx) => {
        if (!val) return;
        try {
          const parsed = JSON.parse(val) as unknown;
          const isArray = Array.isArray(parsed);
          const isServersObj =
            parsed !== null &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            Array.isArray((parsed as { servers?: unknown }).servers);
          if (!isArray && !isServersObj) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'MCP_SERVERS_JSON must be a JSON array or { servers: [...] } object',
            });
          }
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'MCP_SERVERS_JSON must be valid JSON',
          });
        }
      }),
      MCP_ENABLED_SERVERS: optionalCsvStringList,
      MCP_DISABLED_SERVERS: optionalCsvStringList,
      MCP_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(120000).default(8000),
      SESSION_DATA_DIR: z.string().trim().min(1).default('./data/sessions'),
      AI_TOOL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
      LOG_LEVEL: z
        .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
        .default('info'),
      ICE_SERVERS: optionalIceServersSchema,
      LOG_PRETTY: optionalBooleanField(defaultPretty, 'LOG_PRETTY'),
      AUTH_ENABLED: optionalBooleanField(false, 'AUTH_ENABLED'),
      SESSION_SECRET: optionalTrimmedString,
      ALLOW_GUEST_JOIN: optionalBooleanField(true, 'ALLOW_GUEST_JOIN'),
      APP_PUBLIC_URL: z.string().trim().min(1).default('http://localhost:5173'),
      SESSION_TTL_MS: z.coerce.number().int().min(60000).max(2592000000).default(604800000),
      ADMIN_EMAILS: optionalCsvStringList.transform((list) =>
        list ? list.map((email) => email.toLowerCase()) : undefined,
      ),
      ADMIN_DEFAULT_PASSWORD: optionalTrimmedString,
      USER_DATA_DIR: z.string().trim().min(1).default('./data/users'),
      TEAM_DATA_DIR: z.string().trim().min(1).default('./data/teams'),
      TOOL_CONFIG_DATA_DIR: z.string().trim().min(1).default('./data/tool-configs'),
      AGENT_DATA_DIR: z.string().trim().min(1).default('./data/agents'),
      AUTH_SESSION_DATA_DIR: z.string().trim().min(1).default('./data/auth-sessions'),
      TRANSCRIPTION_ENABLED: optionalBooleanField(true, 'TRANSCRIPTION_ENABLED'),
      GEMINI_TRANSCRIPTION_MODEL: z.string().trim().min(1).default('gemini-3.5-flash'),
      TRANSCRIPTION_VAD_RMS_THRESHOLD: z.coerce.number().int().min(1).max(32767).default(150),
      TRANSCRIPTION_SILENCE_HANGOVER_MS: z.coerce.number().int().min(100).max(10000).default(900),
      TRANSCRIPTION_MAX_UTTERANCE_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
      TRANSCRIPTION_MIN_UTTERANCE_MS: z.coerce.number().int().min(100).max(10000).default(400),
    })
    .superRefine((data, ctx) => {
      if (data.MEDIASOUP_MIN_PORT >= data.MEDIASOUP_MAX_PORT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MEDIASOUP_MIN_PORT'],
          message: 'MEDIASOUP_MIN_PORT must be strictly less than MEDIASOUP_MAX_PORT',
        });
      }
      if (data.AUTH_ENABLED && (!data.SESSION_SECRET || data.SESSION_SECRET.length < 32)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SESSION_SECRET'],
          message: 'SESSION_SECRET (>= 32 chars) is required when AUTH_ENABLED=true',
        });
      }
      if (data.TRANSCRIPTION_MIN_UTTERANCE_MS >= data.TRANSCRIPTION_MAX_UTTERANCE_MS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TRANSCRIPTION_MIN_UTTERANCE_MS'],
          message:
            'TRANSCRIPTION_MIN_UTTERANCE_MS must be strictly less than TRANSCRIPTION_MAX_UTTERANCE_MS',
        });
      }
    });
}

/**
 * Parses and validates backend configuration from environment variables.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
  const defaultPretty = nodeEnv !== 'production' && nodeEnv !== 'test';
  const schema = createEnvSchema(defaultPretty);

  const result = schema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new ConfigValidationError(`Invalid backend configuration: ${details}`);
  }
  const iceServers = result.data.ICE_SERVERS ?? [];

  return {
    ...result.data,
    ICE_SERVERS: iceServers,
    GEMINI_API_KEY: result.data.GEMINI_API_KEY,
    MCP_CONFIG_PATH: result.data.MCP_CONFIG_PATH,
    MCP_SERVERS_JSON: result.data.MCP_SERVERS_JSON,
    MCP_ENABLED_SERVERS: result.data.MCP_ENABLED_SERVERS,
    MCP_DISABLED_SERVERS: result.data.MCP_DISABLED_SERVERS,
    SESSION_SECRET: result.data.SESSION_SECRET,
    ADMIN_EMAILS: result.data.ADMIN_EMAILS,
    ADMIN_DEFAULT_PASSWORD: result.data.ADMIN_DEFAULT_PASSWORD,
  };
}

/**
 * Emits a sanitized startup configuration log under component `config`.
 */
export function logConfigSummary(config: AppConfig, logger: AppLogger): void {
  const log = createComponentLogger(logger, 'config');
  log.info(
    {
      port: config.PORT,
      announcedIp: config.ANNOUNCED_IP,
      mediasoupListenIp: config.MEDIASOUP_LISTEN_IP,
      rtcPortRange: `${config.MEDIASOUP_MIN_PORT}-${config.MEDIASOUP_MAX_PORT}`,
      workers: config.MEDIASOUP_WORKERS,
      maxRooms: config.MAX_ROOMS,
      maxParticipantsPerRoom: config.MAX_PARTICIPANTS_PER_ROOM,
      maxConcurrentAiAgents: config.MAX_CONCURRENT_AI_AGENTS,
      geminiApiKeyConfigured: Boolean(config.GEMINI_API_KEY),
      geminiModel: config.GEMINI_MODEL,
      geminiThinkingLevel: config.GEMINI_THINKING_LEVEL,
      geminiTextModel: config.GEMINI_TEXT_MODEL,
      mcpModulesDir: config.MCP_MODULES_DIR,
      mcpConfigPath: config.MCP_CONFIG_PATH,
      mcpServersJsonConfigured: Boolean(config.MCP_SERVERS_JSON),
      mcpEnabledServers: config.MCP_ENABLED_SERVERS,
      mcpDisabledServers: config.MCP_DISABLED_SERVERS,
      mcpConnectTimeoutMs: config.MCP_CONNECT_TIMEOUT_MS,
      sessionDataDir: config.SESSION_DATA_DIR,
      aiToolTimeoutMs: config.AI_TOOL_TIMEOUT_MS,
      corsOrigin: config.CORS_ORIGIN,
      thinkingTimeoutMs: config.AI_THINKING_TIMEOUT_MS,
      logLevel: config.LOG_LEVEL,
      logPretty: config.LOG_PRETTY,
      authEnabled: config.AUTH_ENABLED,
      allowGuestJoin: config.ALLOW_GUEST_JOIN,
      appPublicUrl: config.APP_PUBLIC_URL,
      sessionSecretConfigured: Boolean(config.SESSION_SECRET),
      adminDefaultPasswordConfigured: Boolean(config.ADMIN_DEFAULT_PASSWORD),
    },
    'Loaded backend configuration',
  );
}

export interface ResolveAnnouncedIpOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  logger?: AppLogger;
}

const PUBLIC_IP_PROVIDERS: Array<{ url: string; parse: (body: string) => string | null }> = [
  {
    url: 'https://api.ipify.org',
    parse: (body) => body.trim(),
  },
  {
    url: 'https://1.1.1.1/cdn-cgi/trace',
    parse: (body) => {
      const match = /^ip=([^\r\n]+)$/m.exec(body);
      return match ? match[1].trim() : null;
    },
  },
];

/**
 * Resolves the MediaSoup ANNOUNCED_IP.
 * When ANNOUNCED_IP is 'auto', queries public IPv4 endpoints with a bounded timeout.
 */
export async function resolveAnnouncedIp(
  config: AppConfig,
  options: ResolveAnnouncedIpOptions = {},
): Promise<string> {
  const isAuto = config.ANNOUNCED_IP.toLowerCase() === 'auto';

  if (!isAuto) {
    return config.ANNOUNCED_IP;
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  const log = createComponentLogger(options.logger ?? createSilentLogger(), 'config');

  for (const provider of PUBLIC_IP_PROVIDERS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(provider.url, { signal: controller.signal });
      if (!res.ok) continue;
      const candidate = provider.parse(await res.text());
      if (candidate && net.isIPv4(candidate)) {
        log.info({ announcedIp: candidate, provider: provider.url }, 'Resolved public ANNOUNCED_IP');
        return candidate;
      }
    } catch (err) {
      log.debug({ err, provider: provider.url }, 'Public IP lookup failed');
    } finally {
      clearTimeout(timer);
    }
  }

  const fallback = isAuto ? '127.0.0.1' : config.ANNOUNCED_IP;
  log.warn({ fallback }, 'Failed to auto-detect public IP; falling back to ANNOUNCED_IP');
  return fallback;
}
