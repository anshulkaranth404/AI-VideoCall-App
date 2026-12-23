export const ROOM_ID_REGEX = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;

export function isValidRoomId(raw: string): boolean {
  return ROOM_ID_REGEX.test(raw.trim().toLowerCase());
}

/**
 * Extracts and normalizes a room ID from either a raw code (e.g. "abc-defg-hij")
 * or a full/relative invite link (e.g. "https://host/room/abc-defg-hij").
 * Returns null if the input does not resolve to a valid room ID.
 */
export function extractRoomId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  const roomPathMatch = /\/room\/([^/?#]+)/i.exec(trimmed);
  if (roomPathMatch) {
    try {
      candidate = decodeURIComponent(roomPathMatch[1]);
    } catch {
      return null;
    }
  }

  const normalized = candidate.trim().toLowerCase();
  return ROOM_ID_REGEX.test(normalized) ? normalized : null;
}
