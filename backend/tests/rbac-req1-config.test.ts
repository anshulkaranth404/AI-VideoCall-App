import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig, logConfigSummary } from '../src/config/env.js';
import type { AppLogger } from '../src/logging/logger.js';

describe('REQ-1: Auth & Storage Config Validation', () => {
  it('loads safe auth and storage defaults when AUTH_ENABLED is omitted', () => {
    const config = loadConfig({});
    expect(config.AUTH_ENABLED).toBe(false);
    expect(config.ALLOW_GUEST_JOIN).toBe(true);
    expect(config.APP_PUBLIC_URL).toBe('http://localhost:5173');
    expect(config.SESSION_TTL_MS).toBe(604_800_000);
    expect(config.SESSION_SECRET).toBeUndefined();
    expect(config.ADMIN_EMAILS).toBeUndefined();
    expect(config.ADMIN_DEFAULT_PASSWORD).toBeUndefined();
    expect(config.USER_DATA_DIR).toBe('./data/users');
    expect(config.TEAM_DATA_DIR).toBe('./data/teams');
    expect(config.TOOL_CONFIG_DATA_DIR).toBe('./data/tool-configs');
    expect(config.AUTH_SESSION_DATA_DIR).toBe('./data/auth-sessions');
  });

  it('requires SESSION_SECRET (>= 32 chars) when AUTH_ENABLED=true', () => {
    expect(() => loadConfig({ AUTH_ENABLED: 'true' })).toThrow(ConfigValidationError);
    expect(() =>
      loadConfig({ AUTH_ENABLED: 'true', SESSION_SECRET: 'too-short-secret' }),
    ).toThrow(ConfigValidationError);

    const valid = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'a'.repeat(32),
    });
    expect(valid.AUTH_ENABLED).toBe(true);
    expect(valid.SESSION_SECRET).toBe('a'.repeat(32));
  });

  it('parses and normalizes ADMIN_EMAILS as lowercase trimmed array and trims ADMIN_DEFAULT_PASSWORD', () => {
    const config = loadConfig({
      ADMIN_EMAILS: ' Admin@Example.com , owner2@example.com , ',
      ADMIN_DEFAULT_PASSWORD: '  secret-admin-pass  ',
    });
    expect(config.ADMIN_EMAILS).toEqual(['admin@example.com', 'owner2@example.com']);
    expect(config.ADMIN_DEFAULT_PASSWORD).toBe('secret-admin-pass');
  });

  it('never logs SESSION_SECRET or ADMIN_DEFAULT_PASSWORD in logConfigSummary', () => {
    const logged: Array<Record<string, unknown>> = [];
    const logger = {
      info: (obj: Record<string, unknown>) => logged.push(obj),
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
      fatal: () => undefined,
      child: () => logger,
    } as unknown as AppLogger;

    const config = loadConfig({
      AUTH_ENABLED: 'true',
      SESSION_SECRET: 'super-secret-value-at-least-32-chars',
      ADMIN_DEFAULT_PASSWORD: 'admin-password-should-not-leak',
    });
    logConfigSummary(config, logger);
    const serialized = JSON.stringify(logged);
    expect(serialized).not.toContain('super-secret-value-at-least-32-chars');
    expect(serialized).not.toContain('admin-password-should-not-leak');
    expect(logged[0]).toMatchObject({
      authEnabled: true,
      sessionSecretConfigured: true,
      adminDefaultPasswordConfigured: true,
    });
    expect(logged[0]).not.toHaveProperty('oauthGoogleConfigured');
    expect(logged[0]).not.toHaveProperty('oauthGithubConfigured');
  });
});
