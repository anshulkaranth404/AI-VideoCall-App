import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig, logConfigSummary } from '../src/config/env.js';
import {
  BACKEND_COMPONENTS,
  createComponentLogger,
  createLogger,
} from '../src/logging/logger.js';

function createMemoryLogStream() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim().length > 0) lines.push(line);
      }
      callback();
    },
  });
  return {
    stream,
    getRecords: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('MOD REQ-1: Backend config & logger extensions for modular tools, MCP, and sessions', () => {
  it('REQ-1: loads defaults for GEMINI_TEXT_MODEL, MCP_MODULES_DIR, MCP_CONFIG_PATH, SESSION_DATA_DIR, and AI_TOOL_TIMEOUT_MS', () => {
    const cfg = loadConfig({});
    expect(cfg.GEMINI_TEXT_MODEL).toBe('gemini-4-hydrogen');
    expect(cfg.MCP_MODULES_DIR).toBe('./mcp-servers');
    expect(cfg.MCP_CONFIG_PATH).toBeUndefined();
    expect(cfg.SESSION_DATA_DIR).toBe('./data/sessions');
    expect(cfg.AI_TOOL_TIMEOUT_MS).toBe(15000);
  });

  it('REQ-1: accepts valid overrides and validates GEMINI_TEXT_MODEL, MCP_MODULES_DIR, SESSION_DATA_DIR, and AI_TOOL_TIMEOUT_MS', () => {
    const custom = loadConfig({
      GEMINI_TEXT_MODEL: 'gemini-4-hydrogen',
      MCP_MODULES_DIR: '/srv/mcp-modules',
      MCP_CONFIG_PATH: '  /srv/mcp-servers.json  ',
      SESSION_DATA_DIR: '/var/data/sessions',
      AI_TOOL_TIMEOUT_MS: '25000',
    });

    expect(custom.GEMINI_TEXT_MODEL).toBe('gemini-4-hydrogen');
    expect(custom.MCP_MODULES_DIR).toBe('/srv/mcp-modules');
    expect(custom.MCP_CONFIG_PATH).toBe('/srv/mcp-servers.json');
    expect(custom.SESSION_DATA_DIR).toBe('/var/data/sessions');
    expect(custom.AI_TOOL_TIMEOUT_MS).toBe(25000);

    const blankConfigPath = loadConfig({ MCP_CONFIG_PATH: '   ' });
    expect(blankConfigPath.MCP_CONFIG_PATH).toBeUndefined();

    expect(() => loadConfig({ GEMINI_TEXT_MODEL: '   ' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MCP_MODULES_DIR: '  ' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ SESSION_DATA_DIR: '  ' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ AI_TOOL_TIMEOUT_MS: '500' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ AI_TOOL_TIMEOUT_MS: '200000' })).toThrow(ConfigValidationError);
  });

  it('REQ-1: logs new config fields safely in logConfigSummary without secrets', () => {
    const mem = createMemoryLogStream();
    const logger = createLogger({ level: 'info', pretty: false, destination: mem.stream });
    const cfg = loadConfig({
      GEMINI_API_KEY: 'super-secret-key',
      MCP_CONFIG_PATH: './extra-mcp.json',
    });

    logConfigSummary(cfg, logger);

    const records = mem.getRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      geminiTextModel: 'gemini-4-hydrogen',
      mcpModulesDir: './mcp-servers',
      mcpConfigPath: './extra-mcp.json',
      sessionDataDir: './data/sessions',
      aiToolTimeoutMs: 15000,
    });
    expect(JSON.stringify(records[0])).not.toContain('super-secret-key');
  });

  it('REQ-1: registers ai.tools, ai.mcp, session.store, and session.insights in BACKEND_COMPONENTS and redacts nested tokens/headers', () => {
    expect(BACKEND_COMPONENTS).toContain('ai.tools');
    expect(BACKEND_COMPONENTS).toContain('ai.mcp');
    expect(BACKEND_COMPONENTS).toContain('session.store');
    expect(BACKEND_COMPONENTS).toContain('mediasoup.room-registry');
    expect(BACKEND_COMPONENTS).toHaveLength(16);

    const mem = createMemoryLogStream();
    const root = createLogger({ level: 'info', pretty: false, destination: mem.stream });
    const mcpLog = createComponentLogger(root, 'ai.mcp');
    mcpLog.info(
      {
        server: {
          token: 'tok-123',
          headers: { Authorization: 'Bearer abc', authorization: 'Bearer def' },
        },
      },
      'connecting mcp',
    );

    const [record] = mem.getRecords();
    expect(record).toMatchObject({
      component: 'ai.mcp',
      server: {
        token: '[REDACTED]',
        headers: { Authorization: '[REDACTED]', authorization: '[REDACTED]' },
      },
    });
  });
});
