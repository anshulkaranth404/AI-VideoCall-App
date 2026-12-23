import { pino, stdTimeFunctions, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export const BACKEND_COMPONENTS = [
  'app',
  'config',
  'mediasoup.worker-pool',
  'mediasoup.room-store',
  'mediasoup.room-manager',
  'mediasoup.room-registry',
  'signaling.http',
  'signaling.socket',
  'ai.rtp',
  'ai.opus-codec',
  'ai.audio-bridge',
  'ai.gemini-live',
  'ai.manager',
  'ai.tools',
  'ai.mcp',
  'session.store',
] as const;

export type BackendComponent = (typeof BACKEND_COMPONENTS)[number];
export type AppLogger = Logger;

export interface CreateLoggerOptions {
  level?: LogLevel;
  pretty?: boolean;
  destination?: DestinationStream;
}

/**
 * Builds pino configuration options with ISO timestamps, secret redaction,
 * and optional pino-pretty transport formatting for local development.
 */
export function buildPinoOptions(options: CreateLoggerOptions = {}): LoggerOptions {
  const level = options.level ?? 'info';
  const usePretty = Boolean(options.pretty) && !options.destination;

  const pinoOpts: LoggerOptions = {
    level,
    base: { service: 'ai-vidcall-backend' },
    timestamp: stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'GEMINI_API_KEY',
        'apiKey',
        'authorization',
        '*.apiKey',
        '*.GEMINI_API_KEY',
        '*.token',
        '*.headers.Authorization',
        '*.headers.authorization',
        'req.headers.authorization',
      ],
      censor: '[REDACTED]',
    },
  };

  if (usePretty) {
    pinoOpts.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:HH:MM:ss.l',
        ignore: 'pid,hostname,service',
        messageFormat: '[{component}] {msg}',
        singleLine: false,
      },
    };
  }

  return pinoOpts;
}

export function createLogger(options: CreateLoggerOptions = {}): AppLogger {
  const pinoOpts = buildPinoOptions(options);
  return options.destination ? pino(pinoOpts, options.destination) : pino(pinoOpts);
}

export function createComponentLogger(parent: AppLogger, component: BackendComponent): AppLogger {
  return parent.child({ component });
}

export function createSilentLogger(): AppLogger {
  return pino({ level: 'silent', base: { service: 'ai-vidcall-backend' } });
}
