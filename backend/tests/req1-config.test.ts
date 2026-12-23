import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { ConfigValidationError, loadConfig, resolveAnnouncedIp } from '../src/config/env.js';

describe('REQ-1: Backend environment configuration & validation', () => {
  it('loads sensible defaults when env is empty and allows omitted GEMINI_API_KEY', () => {
    const config = loadConfig({});

    expect(config.PORT).toBe(3001);
    expect(config.ANNOUNCED_IP).toBe('127.0.0.1');
    expect(config.MEDIASOUP_LISTEN_IP).toBe('0.0.0.0');
    expect(config.MEDIASOUP_MIN_PORT).toBe(40000);
    expect(config.MEDIASOUP_MAX_PORT).toBe(40100);
    expect(config.MEDIASOUP_WORKERS).toBe(Math.min(os.cpus().length, 4));
    expect(config.GEMINI_API_KEY).toBeUndefined();
    expect(config.GEMINI_MODEL).toBe('gemini-3.8-live');
    expect(config.GEMINI_THINKING_LEVEL).toBeUndefined();
    expect('SILERO_VAD_MODEL_PATH' in config).toBe(false);
    expect('VAD_HANGOVER_FRAMES' in config).toBe(false);
    expect(config.CORS_ORIGIN).toBe('http://localhost:5173');
    expect(config.AI_THINKING_TIMEOUT_MS).toBe(30000);
  });

  it('parses valid explicit env overrides and trims blank GEMINI_API_KEY to undefined', () => {
    const config = loadConfig({
      PORT: '4000',
      ANNOUNCED_IP: '203.0.113.10',
      MEDIASOUP_LISTEN_IP: '127.0.0.1',
      MEDIASOUP_MIN_PORT: '42000',
      MEDIASOUP_MAX_PORT: '42500',
      MEDIASOUP_WORKERS: '2',
      GEMINI_API_KEY: '   ',
      GEMINI_MODEL: 'gemini-3.8-live',
      GEMINI_THINKING_LEVEL: 'MEDIUM',
      CORS_ORIGIN: 'https://call.example.com',
      AI_THINKING_TIMEOUT_MS: '45000',
    });

    expect(config.PORT).toBe(4000);
    expect(config.ANNOUNCED_IP).toBe('203.0.113.10');
    expect(config.MEDIASOUP_MIN_PORT).toBe(42000);
    expect(config.MEDIASOUP_MAX_PORT).toBe(42500);
    expect(config.MEDIASOUP_WORKERS).toBe(2);
    expect(config.GEMINI_API_KEY).toBeUndefined();
    expect(config.GEMINI_MODEL).toBe('gemini-3.8-live');
    expect(config.GEMINI_THINKING_LEVEL).toBe('MEDIUM');
    expect(config.AI_THINKING_TIMEOUT_MS).toBe(45000);
  });

  it('throws ConfigValidationError when MEDIASOUP_MIN_PORT >= MEDIASOUP_MAX_PORT', () => {
    expect(() =>
      loadConfig({
        MEDIASOUP_MIN_PORT: '40100',
        MEDIASOUP_MAX_PORT: '40050',
      }),
    ).toThrow(ConfigValidationError);
  });

  it('throws ConfigValidationError on out-of-range ports, workers, or invalid timeout', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MEDIASOUP_MIN_PORT: '80' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MEDIASOUP_WORKERS: '0' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ AI_THINKING_TIMEOUT_MS: '500' })).toThrow(ConfigValidationError);
  });

  it('REQ-1: removes all VAD_* and SILERO_VAD_MODEL_PATH config fields', () => {
    const defaults = loadConfig({
      SILERO_VAD_MODEL_PATH: '/app/models/silero_vad.onnx',
      VAD_HANGOVER_FRAMES: '8',
    });
    expect('SILERO_VAD_MODEL_PATH' in defaults).toBe(false);
    expect('VAD_SPEECH_START_THRESHOLD' in defaults).toBe(false);
    expect('VAD_SPEECH_END_THRESHOLD' in defaults).toBe(false);
    expect('VAD_HANGOVER_FRAMES' in defaults).toBe(false);
    expect('VAD_PRE_ROLL_FRAMES' in defaults).toBe(false);
    expect('VAD_INBOUND_SILENCE_TIMEOUT_MS' in defaults).toBe(false);
  });

  it('REQ-1: loads GEMINI_LANGUAGE_CODE default en-IN, accepts overrides, and rejects blank', () => {
    const defaults = loadConfig({});
    expect(defaults.GEMINI_LANGUAGE_CODE).toBe('en-IN');

    const custom = loadConfig({ GEMINI_LANGUAGE_CODE: 'en-US' });
    expect(custom.GEMINI_LANGUAGE_CODE).toBe('en-US');

    expect(() => loadConfig({ GEMINI_LANGUAGE_CODE: '   ' })).toThrow(ConfigValidationError);
  });

  it('REQ-1: removes EXPOSURE_MODE and defaults ICE_SERVERS to [] even if EXPOSURE_MODE=cloudflare is in env', () => {
    const defaults = loadConfig({});
    expect('EXPOSURE_MODE' in defaults).toBe(false);
    expect(defaults.ICE_SERVERS).toEqual([]);

    const withStaleEnv = loadConfig({ EXPOSURE_MODE: 'cloudflare' });
    expect('EXPOSURE_MODE' in withStaleEnv).toBe(false);
    expect(withStaleEnv.ICE_SERVERS).toEqual([]);

    const customIce = loadConfig({
      ICE_SERVERS: JSON.stringify([{ urls: 'stun:stun.example.com:3478' }]),
    });
    expect(customIce.ICE_SERVERS).toEqual([{ urls: 'stun:stun.example.com:3478' }]);
    expect(() => loadConfig({ ICE_SERVERS: '{bad-json' })).toThrow(ConfigValidationError);
  });

  it('REQ-2: resolveAnnouncedIp only auto-detects when ANNOUNCED_IP is auto', async () => {
    const fetchFn = vi.fn(async () => new Response('198.51.100.25\n', { status: 200 }));

    const localCfg = loadConfig({ EXPOSURE_MODE: 'cloudflare' });
    expect(await resolveAnnouncedIp(localCfg, { fetchFn })).toBe('127.0.0.1');
    expect(fetchFn).not.toHaveBeenCalled();

    const explicitCfg = loadConfig({ ANNOUNCED_IP: '203.0.113.42' });
    expect(await resolveAnnouncedIp(explicitCfg, { fetchFn })).toBe('203.0.113.42');
    expect(fetchFn).not.toHaveBeenCalled();

    const autoCfg = loadConfig({ ANNOUNCED_IP: 'auto' });
    expect(await resolveAnnouncedIp(autoCfg, { fetchFn })).toBe('198.51.100.25');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
