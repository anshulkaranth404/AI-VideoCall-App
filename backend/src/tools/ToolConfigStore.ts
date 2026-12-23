import crypto from 'node:crypto';
import net from 'node:net';
import type { MeetingDefaults } from '../auth/types.js';
import { RoomError } from '../mediasoup/RoomManager.js';

export type ToolConfigScope = 'team' | 'personal';

export class ToolConfigStoreError extends RoomError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'ToolConfigStoreError';
  }
}

export interface McpToolConfigRecord {
  configId: string;
  scope: ToolConfigScope;
  ownerId: string;
  name: string;
  transport: 'http';
  url: string;
  encryptedHeaders?: string;
  enabled: boolean;
  instructionsHint?: string;
  createdAt: number;
  updatedAt: number;
}

export interface MaskedMcpToolConfig {
  configId: string;
  scope: ToolConfigScope;
  ownerId: string;
  name: string;
  transport: 'http';
  url: string;
  hasHeaders: boolean;
  enabled: boolean;
  instructionsHint?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UserSettingsRecord {
  userId: string;
  settings: MeetingDefaults;
  updatedAt: number;
}

export interface ToolConfigStore {
  createToolConfig(
    input: Omit<McpToolConfigRecord, 'configId' | 'createdAt' | 'updatedAt'> & { now: number },
  ): Promise<McpToolConfigRecord>;
  getToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
  ): Promise<McpToolConfigRecord | null>;
  listToolConfigsForScope(
    scope: ToolConfigScope,
    ownerId: string,
    filter?: { enabledOnly?: boolean },
  ): Promise<McpToolConfigRecord[]>;
  updateToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
    patch: Partial<
      Pick<McpToolConfigRecord, 'name' | 'url' | 'encryptedHeaders' | 'enabled' | 'instructionsHint'>
    > & { now: number },
  ): Promise<McpToolConfigRecord>;
  deleteToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
  ): Promise<boolean>;

  getUserSettings(userId: string): Promise<UserSettingsRecord | null>;
  saveUserSettings(
    userId: string,
    settings: MeetingDefaults,
    now: number,
  ): Promise<UserSettingsRecord>;
}

function isDisallowedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isDisallowedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    return isDisallowedIpv4(normalized.slice('::ffff:'.length));
  }
  return false;
}

export function validateRemoteMcpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ToolConfigStoreError('INVALID_TOOL_URL', 'Invalid MCP server URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolConfigStoreError(
      'INVALID_TOOL_URL',
      'Only http:// and https:// remote MCP URLs are permitted',
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new ToolConfigStoreError(
      'INVALID_TOOL_URL',
      'Localhost and internal hostnames are not permitted for remote MCP URLs',
    );
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4 && isDisallowedIpv4(host)) {
    throw new ToolConfigStoreError(
      'INVALID_TOOL_URL',
      'Private, loopback, or link-local IPv4 addresses are not permitted',
    );
  }
  if (ipVersion === 6 && isDisallowedIpv6(host)) {
    throw new ToolConfigStoreError(
      'INVALID_TOOL_URL',
      'Private, loopback, or link-local IPv6 addresses are not permitted',
    );
  }

  return parsed;
}

function deriveAesKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(`mcp-headers:${secret}`).digest();
}

export function encryptToolHeaders(headers: Record<string, string>, secret: string): string {
  const key = deriveAesKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(headers), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptToolHeaders(envelope: string, secret: string): Record<string, string> {
  const parts = envelope.split('.');
  if (parts.length !== 3) {
    throw new ToolConfigStoreError('INVALID_HEADER_ENVELOPE', 'Corrupt encrypted header payload');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveAesKey(secret);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivB64, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8')) as Record<string, string>;
}

export function maskToolConfig(record: McpToolConfigRecord): MaskedMcpToolConfig {
  return {
    configId: record.configId,
    scope: record.scope,
    ownerId: record.ownerId,
    name: record.name,
    transport: record.transport,
    url: record.url,
    hasHeaders: Boolean(record.encryptedHeaders),
    enabled: record.enabled,
    ...(record.instructionsHint !== undefined ? { instructionsHint: record.instructionsHint } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
