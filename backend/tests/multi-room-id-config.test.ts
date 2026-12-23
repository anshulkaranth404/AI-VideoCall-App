import { describe, expect, it } from 'vitest';
import { loadConfig, ConfigValidationError } from '../src/config/env.js';
import { RoomError } from '../src/mediasoup/RoomManager.js';
import { generateRoomId, isValidRoomId, normalizeRoomId } from '../src/rooms/roomId.js';

describe('REQ-1: Room ID utilities and multi-room config', () => {
  it('REQ-1: generateRoomId produces xxx-xxxx-xxx codes from unambiguous alphabet', () => {
    const codeRegex = /^[abcdefghjkmnpqrstuvwxyz23456789]{3}-[abcdefghjkmnpqrstuvwxyz23456789]{4}-[abcdefghjkmnpqrstuvwxyz23456789]{3}$/;
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const id = generateRoomId();
      expect(id).toMatch(codeRegex);
      expect(id).not.toMatch(/[01ilo]/);
      expect(isValidRoomId(id)).toBe(true);
      seen.add(id);
    }
    expect(seen.size).toBe(50);
  });

  it('REQ-1: normalizeRoomId trims, lowercases, and accepts valid room IDs', () => {
    expect(normalizeRoomId('  ABC-Defg-Hjk  ')).toBe('abc-defg-hjk');
    expect(normalizeRoomId('design-sync-42')).toBe('design-sync-42');
    expect(normalizeRoomId('a1b')).toBe('a1b');
  });

  it('REQ-1: normalizeRoomId rejects invalid room IDs with RoomError INVALID_ROOM_ID', () => {
    const invalidInputs = [
      '',
      '   ',
      'ab',
      'a'.repeat(49),
      '-abc',
      'abc-',
      'abc def',
      '../secret',
      'room_123',
      'room/123',
    ];
    for (const raw of invalidInputs) {
      expect(isValidRoomId(raw)).toBe(false);
      expect(() => normalizeRoomId(raw)).toThrowError(RoomError);
      try {
        normalizeRoomId(raw);
      } catch (err) {
        expect(err).toBeInstanceOf(RoomError);
        expect((err as RoomError).code).toBe('INVALID_ROOM_ID');
      }
    }
  });

  it('REQ-1: loadConfig parses multi-room capacity defaults and overrides', () => {
    const defaults = loadConfig({});
    expect(defaults.MAX_ROOMS).toBe(50);
    expect(defaults.MAX_PARTICIPANTS_PER_ROOM).toBe(8);
    expect(defaults.MAX_CONCURRENT_AI_AGENTS).toBe(10);

    const custom = loadConfig({
      MAX_ROOMS: '25',
      MAX_PARTICIPANTS_PER_ROOM: '12',
      MAX_CONCURRENT_AI_AGENTS: '5',
    });
    expect(custom.MAX_ROOMS).toBe(25);
    expect(custom.MAX_PARTICIPANTS_PER_ROOM).toBe(12);
    expect(custom.MAX_CONCURRENT_AI_AGENTS).toBe(5);
  });

  it('REQ-1: loadConfig rejects out-of-range multi-room capacity limits', () => {
    expect(() => loadConfig({ MAX_ROOMS: '0' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MAX_ROOMS: '1001' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MAX_PARTICIPANTS_PER_ROOM: '1' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MAX_PARTICIPANTS_PER_ROOM: '33' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MAX_CONCURRENT_AI_AGENTS: '0' })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ MAX_CONCURRENT_AI_AGENTS: '101' })).toThrow(ConfigValidationError);
  });
});
