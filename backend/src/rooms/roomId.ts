import crypto from 'node:crypto';
import { RoomError } from '../mediasoup/RoomManager.js';

const ROOM_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/**
 * Valid room IDs: 3-48 lowercase alphanumeric/hyphen characters,
 * starting and ending with an alphanumeric character.
 */
export const ROOM_ID_REGEX = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;

function randomChars(length: number): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return out;
}

/**
 * Generates a human-friendly Google Meet-style room code (`xxx-xxxx-xxx`)
 * using an unambiguous lowercase alphanumeric alphabet.
 */
export function generateRoomId(): string {
  return `${randomChars(3)}-${randomChars(4)}-${randomChars(3)}`;
}

export function isValidRoomId(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return ROOM_ID_REGEX.test(trimmed);
}

/**
 * Normalizes (trims and lowercases) a room ID and throws `RoomError('INVALID_ROOM_ID')`
 * when the format is invalid.
 */
export function normalizeRoomId(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!ROOM_ID_REGEX.test(normalized)) {
    throw new RoomError(
      'INVALID_ROOM_ID',
      'Room ID must be 3-48 lowercase letters, digits, or hyphens',
    );
  }
  return normalized;
}
