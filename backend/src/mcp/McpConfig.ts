import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

const baseManifestFields = {
  id: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]+$/, 'MCP server id must match ^[a-zA-Z0-9_-]+$'),
  name: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  instructionsHint: z.string().trim().optional(),
};

const stdioManifestSchema = z.object({
  ...baseManifestFields,
  transport: z.literal('stdio'),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().trim().min(1).optional(),
  env: z.record(z.string()).optional(),
});

const httpManifestSchema = z.object({
  ...baseManifestFields,
  transport: z.literal('http'),
  url: z.string().trim().url(),
  headers: z.record(z.string()).optional(),
});

export const mcpManifestSchema = z.discriminatedUnion('transport', [
  stdioManifestSchema,
  httpManifestSchema,
]);

const mcpConfigFileSchema = z.object({
  servers: z.array(mcpManifestSchema).default([]),
});

export type StdioMcpServerConfig = z.infer<typeof stdioManifestSchema>;
export type HttpMcpServerConfig = z.infer<typeof httpManifestSchema>;
export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

export interface DiscoverMcpOptions {
  modulesDir: string;
  configPath?: string;
  serversJson?: string;
  enabledServers?: string[];
  disabledServers?: string[];
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: AppLogger;
}

function substituteEnvPlaceholders(
  raw: string,
  env: NodeJS.ProcessEnv,
  missingVars: Set<string>,
): string {
  return raw.replace(/\$\{([A-Z0-9_]+)\}/gi, (_match, varName: string) => {
    const val = env[varName];
    if (val === undefined) {
      missingVars.add(varName);
      return '';
    }
    return val;
  });
}

function substituteRecord(
  record: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  missingVars: Set<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = typeof v === 'string' ? substituteEnvPlaceholders(v, env, missingVars) : v;
  }
  return out;
}

function substituteRawManifestFields(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { value: unknown; missingVars: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { value: raw, missingVars: [] };
  }
  const obj = raw as Record<string, unknown>;
  const missingVars = new Set<string>();
  const copy: Record<string, unknown> = { ...obj };

  for (const key of ['url', 'command', 'cwd'] as const) {
    if (typeof copy[key] === 'string') {
      copy[key] = substituteEnvPlaceholders(copy[key], env, missingVars);
    }
  }
  if (Array.isArray(copy.args)) {
    copy.args = copy.args.map((item) =>
      typeof item === 'string' ? substituteEnvPlaceholders(item, env, missingVars) : item,
    );
  }
  if (copy.env && typeof copy.env === 'object' && !Array.isArray(copy.env)) {
    copy.env = substituteRecord(copy.env as Record<string, unknown>, env, missingVars);
  }
  if (copy.headers && typeof copy.headers === 'object' && !Array.isArray(copy.headers)) {
    copy.headers = substituteRecord(copy.headers as Record<string, unknown>, env, missingVars);
  }

  return { value: copy, missingVars: Array.from(missingVars) };
}

function isRelativePathArg(arg: string): boolean {
  return (
    arg.startsWith('./') ||
    arg.startsWith('../') ||
    arg.startsWith('.\\') ||
    arg.startsWith('..\\')
  );
}

function normalizeManifest(parsed: McpServerConfig, moduleDir: string): McpServerConfig {
  if (parsed.transport === 'stdio') {
    const resolvedArgs = parsed.args.map((arg) =>
      isRelativePathArg(arg) ? path.resolve(moduleDir, arg) : arg,
    );
    const resolvedCwd = parsed.cwd ? path.resolve(moduleDir, parsed.cwd) : moduleDir;
    return {
      ...parsed,
      args: resolvedArgs,
      cwd: resolvedCwd,
    };
  }

  return parsed;
}

/**
 * Discovers enabled MCP servers with precedence:
 * `serversJson` (inline JSON) > `configPath` (file) > `modulesDir` (`<folder>/mcp.json`).
 * Missing folders/files degrade cleanly to `[]`.
 */
export async function discoverMcpServers(options: DiscoverMcpOptions): Promise<McpServerConfig[]> {
  const log = createComponentLogger(options.logger ?? createSilentLogger(), 'ai.mcp');
  const baseDir = options.baseDir ?? process.cwd();
  const env = options.env ?? process.env;
  const resolvedModulesDir = path.resolve(baseDir, options.modulesDir);

  const discovered: McpServerConfig[] = [];
  const seenIds = new Set<string>();
  const enabledAllowlist =
    options.enabledServers && options.enabledServers.length > 0
      ? new Set(options.enabledServers)
      : null;
  const disabledDenylist = new Set(options.disabledServers ?? []);

  const registerConfig = (raw: unknown, sourceDir: string, sourceLabel: string) => {
    const { value: substitutedRaw, missingVars } = substituteRawManifestFields(raw, env);
    if (missingVars.length > 0) {
      const serverId =
        substitutedRaw && typeof substitutedRaw === 'object' && 'id' in substitutedRaw
          ? String((substitutedRaw as { id?: unknown }).id ?? '')
          : undefined;
      log.warn(
        { serverId, missingEnvVars: missingVars, source: sourceLabel },
        'Skipping MCP server due to missing environment variable(s) in manifest placeholder',
      );
      return;
    }
    const validated = mcpManifestSchema.safeParse(substitutedRaw);
    if (!validated.success) {
      log.warn(
        { source: sourceLabel, issues: validated.error.issues.map((i) => i.message) },
        'Skipping invalid MCP manifest',
      );
      return;
    }
    if (seenIds.has(validated.data.id)) {
      log.warn(
        { serverId: validated.data.id, source: sourceLabel },
        'Skipping duplicate MCP server id (overridden by higher-precedence config)',
      );
      return;
    }
    seenIds.add(validated.data.id);
    if (!validated.data.enabled) {
      log.debug({ serverId: validated.data.id, source: sourceLabel }, 'Skipping disabled MCP server');
      return;
    }
    if (disabledDenylist.has(validated.data.id)) {
      log.info({ serverId: validated.data.id, source: sourceLabel }, 'Skipping MCP server excluded by MCP_DISABLED_SERVERS');
      return;
    }
    if (enabledAllowlist && !enabledAllowlist.has(validated.data.id)) {
      log.info({ serverId: validated.data.id, source: sourceLabel }, 'Skipping MCP server not in MCP_ENABLED_SERVERS');
      return;
    }
    discovered.push(normalizeManifest(validated.data, sourceDir));
  };

  if (options.serversJson) {
    try {
      const rawJson = JSON.parse(options.serversJson) as unknown;
      const serverList = Array.isArray(rawJson)
        ? rawJson
        : rawJson && typeof rawJson === 'object' && Array.isArray((rawJson as { servers?: unknown }).servers)
          ? (rawJson as { servers: unknown[] }).servers
          : null;
      if (!serverList) {
        log.warn('Invalid MCP_SERVERS_JSON payload; ignoring');
      } else {
        for (const srv of serverList) {
          registerConfig(srv, baseDir, 'env:MCP_SERVERS_JSON');
        }
      }
    } catch (err) {
      log.warn({ err }, 'Failed parsing MCP_SERVERS_JSON; ignoring');
    }
  }

  if (options.configPath) {
    const resolvedConfigPath = path.resolve(baseDir, options.configPath);
    try {
      const rawText = await fs.readFile(resolvedConfigPath, 'utf8');
      const rawJson = JSON.parse(rawText) as unknown;
      const parsedFile = mcpConfigFileSchema.safeParse(rawJson);
      if (!parsedFile.success) {
        log.warn(
          { configPath: resolvedConfigPath, issues: parsedFile.error.issues.map((i) => i.message) },
          'Invalid MCP config file; ignoring',
        );
      } else {
        const configDir = path.dirname(resolvedConfigPath);
        for (const srv of parsedFile.data.servers) {
          registerConfig(srv, configDir, resolvedConfigPath);
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        log.info({ configPath: resolvedConfigPath }, 'MCP config file not found; ignoring');
      } else {
        log.warn({ configPath: resolvedConfigPath, err }, 'Failed reading MCP config file');
      }
    }
  }

  try {
    const entries = await fs.readdir(resolvedModulesDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const modDir = path.join(resolvedModulesDir, entry.name);
      const manifestPath = path.join(modDir, 'mcp.json');
      try {
        const rawText = await fs.readFile(manifestPath, 'utf8');
        const rawJson = JSON.parse(rawText) as unknown;
        registerConfig(rawJson, modDir, manifestPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') continue;
        log.warn({ manifestPath, err }, 'Failed reading drop-in MCP manifest; skipping module');
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      log.info({ modulesDir: resolvedModulesDir }, 'MCP modules directory not present; skipping drop-in scan');
    } else {
      log.warn({ modulesDir: resolvedModulesDir, err }, 'Unable to scan MCP modules directory');
    }
  }

  return discovered;
}
