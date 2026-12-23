import jpeg from 'jpeg-js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

const HEADER_HEIGHT = 28;
const DEFAULT_STALE_TTL_MS = 5000;
const DEFAULT_JPEG_QUALITY = 70;
const DEFAULT_MAX_TILES = 6;
const MAX_DECODE_RESOLUTION_MP = 4;
const MAX_DECODE_MEMORY_MB = 64;

const BG_COLOR: readonly [number, number, number] = [11, 15, 23]; // #0B0F17
const TILE_BG_COLOR: readonly [number, number, number] = [17, 24, 39]; // #111827
const BORDER_COLOR: readonly [number, number, number] = [30, 41, 59]; // #1E293B
const SPEAKER_BORDER_COLOR: readonly [number, number, number] = [16, 185, 129]; // #10B981
const PILL_BG_COLOR: readonly [number, number, number] = [11, 15, 23];
const TEXT_COLOR: readonly [number, number, number] = [248, 250, 252]; // #F8FAFC

export type VideoFeedSource = 'webcam' | 'screen';

export interface UpsertVideoFrameInput {
  peerId: string;
  label: string;
  source: VideoFeedSource;
  jpegBase64: string;
  receivedAt?: number;
}

export interface CompositeFeedSummary {
  key: string;
  peerId: string;
  label: string;
  source: VideoFeedSource;
  receivedAt: number;
}

export interface RenderCompositeOptions {
  activeSpeakerPeerId?: string | null;
  activeSpeakerName?: string | null;
  cameraOffNames?: string[];
  now?: number;
}

export interface RenderedCompositeFrame {
  jpegBase64: string;
  width: number;
  height: number;
  feedCount: number;
}

export interface VideoCompositorOptions {
  staleTtlMs?: number;
  jpegQuality?: number;
  maxTiles?: number;
  logger?: AppLogger;
}

interface StoredDecodedFeed {
  key: string;
  peerId: string;
  label: string;
  source: VideoFeedSource;
  receivedAt: number;
  width: number;
  height: number;
  rgba: Uint8Array;
}

/**
 * Compact 5x7 ASCII bitmap glyphs (7 rows, MSB bit 4 = leftmost pixel).
 */
const FONT_5X7: Record<string, readonly number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  ':': [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
  '?': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
  '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  a: [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  b: [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x1e],
  c: [0x00, 0x00, 0x0e, 0x10, 0x10, 0x11, 0x0e],
  d: [0x01, 0x01, 0x0d, 0x13, 0x11, 0x11, 0x0f],
  e: [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  f: [0x06, 0x09, 0x08, 0x1c, 0x08, 0x08, 0x08],
  g: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  h: [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x11],
  i: [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
  j: [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
  k: [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
  l: [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  m: [0x00, 0x00, 0x1a, 0x15, 0x15, 0x11, 0x11],
  n: [0x00, 0x00, 0x16, 0x19, 0x11, 0x11, 0x11],
  o: [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  p: [0x00, 0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10],
  q: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x01],
  r: [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
  s: [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
  t: [0x08, 0x08, 0x1c, 0x08, 0x08, 0x09, 0x06],
  u: [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0d],
  v: [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
  w: [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
  x: [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
  y: [0x00, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  z: [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
};

function normalizeAscii(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '?');
}

function feedKey(peerId: string, source: VideoFeedSource): string {
  return `${peerId}:${source}`;
}

function computeGridLayout(count: number): {
  cols: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
} {
  if (count <= 1) return { cols: 1, rows: 1, tileWidth: 640, tileHeight: 360 };
  if (count === 2) return { cols: 1, rows: 2, tileWidth: 640, tileHeight: 360 };
  if (count <= 4) return { cols: 2, rows: 2, tileWidth: 480, tileHeight: 270 };
  if (count <= 6) return { cols: 3, rows: 2, tileWidth: 320, tileHeight: 180 };
  if (count <= 9) return { cols: 3, rows: 3, tileWidth: 320, tileHeight: 180 };
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  return { cols, rows, tileWidth: 320, tileHeight: 180 };
}

function fillRect(
  dst: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: readonly [number, number, number],
): void {
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(canvasWidth, x + w);
  const y1 = Math.min(canvasHeight, y + h);
  const [r, g, b] = color;

  for (let py = y0; py < y1; py++) {
    let idx = (py * canvasWidth + x0) * 4;
    for (let px = x0; px < x1; px++) {
      dst[idx] = r;
      dst[idx + 1] = g;
      dst[idx + 2] = b;
      dst[idx + 3] = 255;
      idx += 4;
    }
  }
}

function drawBorder(
  dst: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  color: readonly [number, number, number],
): void {
  fillRect(dst, canvasWidth, canvasHeight, x, y, w, thickness, color);
  fillRect(dst, canvasWidth, canvasHeight, x, y + h - thickness, w, thickness, color);
  fillRect(dst, canvasWidth, canvasHeight, x, y, thickness, h, color);
  fillRect(dst, canvasWidth, canvasHeight, x + w - thickness, y, thickness, h, color);
}

function drawBitmapText(
  dst: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  rawText: string,
  startX: number,
  startY: number,
  maxWidth: number,
  scale: number,
  color: readonly [number, number, number],
): number {
  const text = normalizeAscii(rawText);
  const charAdvance = 5 * scale + scale;
  const maxChars = Math.max(0, Math.floor((maxWidth + scale) / charAdvance));
  const rendered =
    text.length > maxChars && maxChars > 3 ? `${text.slice(0, maxChars - 3)}...` : text.slice(0, maxChars);

  const [r, g, b] = color;
  let cursorX = startX;

  for (let i = 0; i < rendered.length; i++) {
    const ch = rendered[i];
    const glyph = FONT_5X7[ch] ?? FONT_5X7['?'];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) === 0) continue;
        const baseX = cursorX + col * scale;
        const baseY = startY + row * scale;
        for (let sy = 0; sy < scale; sy++) {
          const py = baseY + sy;
          if (py < 0 || py >= canvasHeight) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = baseX + sx;
            if (px < 0 || px >= canvasWidth) continue;
            const idx = (py * canvasWidth + px) * 4;
            dst[idx] = r;
            dst[idx + 1] = g;
            dst[idx + 2] = b;
            dst[idx + 3] = 255;
          }
        }
      }
    }
    cursorX += charAdvance;
  }

  return Math.max(0, cursorX - startX - scale);
}

function blitAspectFit(
  dst: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  feed: StoredDecodedFeed,
  tileX: number,
  tileY: number,
  tileW: number,
  tileH: number,
): void {
  if (feed.width <= 0 || feed.height <= 0) return;

  const scale = Math.min(tileW / feed.width, tileH / feed.height);
  const drawW = Math.max(1, Math.round(feed.width * scale));
  const drawH = Math.max(1, Math.round(feed.height * scale));
  const offsetX = tileX + Math.floor((tileW - drawW) / 2);
  const offsetY = tileY + Math.floor((tileH - drawH) / 2);

  for (let dy = 0; dy < drawH; dy++) {
    const py = offsetY + dy;
    if (py < 0 || py >= canvasHeight) continue;
    const sy = Math.min(feed.height - 1, Math.floor((dy * feed.height) / drawH));
    const srcRowBase = sy * feed.width;
    const dstRowBase = py * canvasWidth;

    for (let dx = 0; dx < drawW; dx++) {
      const px = offsetX + dx;
      if (px < 0 || px >= canvasWidth) continue;
      const sx = Math.min(feed.width - 1, Math.floor((dx * feed.width) / drawW));
      const srcIdx = (srcRowBase + sx) * 4;
      const dstIdx = (dstRowBase + px) * 4;
      dst[dstIdx] = feed.rgba[srcIdx];
      dst[dstIdx + 1] = feed.rgba[srcIdx + 1];
      dst[dstIdx + 2] = feed.rgba[srcIdx + 2];
      dst[dstIdx + 3] = 255;
    }
  }
}

/**
 * Pure-JS multi-candidate video frame compositor producing labelled JPEG grids
 * so Gemini Live sees all active participants simultaneously with clear attribution.
 */
export class VideoCompositor {
  private readonly staleTtlMs: number;
  private readonly jpegQuality: number;
  private readonly maxTiles: number;
  private readonly log: AppLogger;
  private readonly feeds = new Map<string, StoredDecodedFeed>();

  constructor(options: VideoCompositorOptions = {}) {
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
    this.jpegQuality = options.jpegQuality ?? DEFAULT_JPEG_QUALITY;
    this.maxTiles = Math.max(1, options.maxTiles ?? DEFAULT_MAX_TILES);
    this.log = createComponentLogger(options.logger ?? createSilentLogger(), 'ai.manager');
  }

  upsertFrame(entry: UpsertVideoFrameInput): void {
    const key = feedKey(entry.peerId, entry.source);
    try {
      const buf = Buffer.from(entry.jpegBase64, 'base64');
      const decoded = jpeg.decode(buf, {
        useTArray: true,
        formatAsRGBA: true,
        tolerantDecoding: true,
        maxResolutionInMP: MAX_DECODE_RESOLUTION_MP,
        maxMemoryUsageInMB: MAX_DECODE_MEMORY_MB,
      });
      if (!decoded || decoded.width <= 0 || decoded.height <= 0 || decoded.data.length === 0) {
        return;
      }
      this.feeds.set(key, {
        key,
        peerId: entry.peerId,
        label: entry.label,
        source: entry.source,
        receivedAt: entry.receivedAt ?? Date.now(),
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.data,
      });
    } catch (err) {
      this.log.debug({ err, peerId: entry.peerId, source: entry.source }, 'Ignored corrupt video JPEG frame');
    }
  }

  evictPeerSource(peerId: string, source: VideoFeedSource): boolean {
    return this.feeds.delete(feedKey(peerId, source));
  }

  evictPeer(peerId: string): boolean {
    const removedWebcam = this.feeds.delete(feedKey(peerId, 'webcam'));
    const removedScreen = this.feeds.delete(feedKey(peerId, 'screen'));
    return removedWebcam || removedScreen;
  }

  getActiveEntries(now = Date.now()): CompositeFeedSummary[] {
    return this.getActiveDecodedFeeds(now).map((f) => ({
      key: f.key,
      peerId: f.peerId,
      label: f.label,
      source: f.source,
      receivedAt: f.receivedAt,
    }));
  }

  renderComposite(options: RenderCompositeOptions = {}): RenderedCompositeFrame | null {
    const now = options.now ?? Date.now();
    const allActive = this.getActiveDecodedFeeds(now);
    if (allActive.length === 0) {
      return null;
    }

    const active =
      allActive.length <= this.maxTiles
        ? allActive
        : [...allActive]
            .sort((a, b) => {
              const aScreen = a.source === 'screen' ? 1 : 0;
              const bScreen = b.source === 'screen' ? 1 : 0;
              if (aScreen !== bScreen) return bScreen - aScreen;
              const aSpeaker = options.activeSpeakerPeerId && a.peerId === options.activeSpeakerPeerId ? 1 : 0;
              const bSpeaker = options.activeSpeakerPeerId && b.peerId === options.activeSpeakerPeerId ? 1 : 0;
              if (aSpeaker !== bSpeaker) return bSpeaker - aSpeaker;
              return b.receivedAt - a.receivedAt;
            })
            .slice(0, this.maxTiles);

    const { cols, rows, tileWidth, tileHeight } = computeGridLayout(active.length);
    const width = cols * tileWidth;
    const height = HEADER_HEIGHT + rows * tileHeight;
    const rgba = new Uint8Array(width * height * 4);
    fillRect(rgba, width, height, 0, 0, width, height, BG_COLOR);

    const headerParts: string[] = [];
    if (options.activeSpeakerName) {
      headerParts.push(`SPEAKING: ${options.activeSpeakerName}`);
    }
    headerParts.push(`ON: ${active.map((f) => f.label).join(', ')}`);
    if (options.cameraOffNames && options.cameraOffNames.length > 0) {
      headerParts.push(`OFF: ${options.cameraOffNames.join(', ')}`);
    }
    drawBitmapText(rgba, width, height, headerParts.join(' | '), 10, 7, width - 20, 2, TEXT_COLOR);

    for (let i = 0; i < active.length; i++) {
      const feed = active[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const tileX = col * tileWidth;
      const tileY = HEADER_HEIGHT + row * tileHeight;

      fillRect(rgba, width, height, tileX, tileY, tileWidth, tileHeight, TILE_BG_COLOR);
      blitAspectFit(rgba, width, height, feed, tileX, tileY, tileWidth, tileHeight);

      const isActiveSpeaker = Boolean(
        options.activeSpeakerPeerId && feed.peerId === options.activeSpeakerPeerId,
      );
      drawBorder(
        rgba,
        width,
        height,
        tileX,
        tileY,
        tileWidth,
        tileHeight,
        isActiveSpeaker ? 4 : 2,
        isActiveSpeaker ? SPEAKER_BORDER_COLOR : BORDER_COLOR,
      );

      const labelText = normalizeAscii(feed.label);
      const scale = 2;
      const pillPadX = 8;
      const pillPadY = 4;
      const approxTextW = Math.min(tileWidth - 28, Math.max(12, labelText.length * 12 - 2));
      const pillW = Math.min(tileWidth - 16, approxTextW + pillPadX * 2);
      const pillH = 7 * scale + pillPadY * 2;
      const pillX = tileX + 8;
      const pillY = tileY + tileHeight - pillH - 8;

      fillRect(rgba, width, height, pillX, pillY, pillW, pillH, PILL_BG_COLOR);
      drawBitmapText(
        rgba,
        width,
        height,
        labelText,
        pillX + pillPadX,
        pillY + pillPadY,
        pillW - pillPadX * 2,
        scale,
        TEXT_COLOR,
      );
    }

    const encoded = jpeg.encode({ width, height, data: rgba }, this.jpegQuality);
    return {
      jpegBase64: encoded.data.toString('base64'),
      width,
      height,
      feedCount: active.length,
    };
  }

  renderAllCamerasOffFrame(cameraOffNames: string[]): {
    jpegBase64: string;
    width: number;
    height: number;
  } {
    const width = 640;
    const height = 180;
    const rgba = new Uint8Array(width * height * 4);
    fillRect(rgba, width, height, 0, 0, width, height, BG_COLOR);

    drawBitmapText(
      rgba,
      width,
      height,
      'NO ACTIVE VIDEO - ALL CAMERAS OFF',
      24,
      58,
      width - 48,
      2,
      TEXT_COLOR,
    );
    if (cameraOffNames.length > 0) {
      drawBitmapText(
        rgba,
        width,
        height,
        `OFF: ${cameraOffNames.join(', ')}`,
        24,
        98,
        width - 48,
        2,
        TEXT_COLOR,
      );
    }

    const encoded = jpeg.encode({ width, height, data: rgba }, this.jpegQuality);
    return {
      jpegBase64: encoded.data.toString('base64'),
      width,
      height,
    };
  }

  clear(): void {
    this.feeds.clear();
  }

  private getActiveDecodedFeeds(now: number): StoredDecodedFeed[] {
    const active: StoredDecodedFeed[] = [];
    for (const [key, feed] of this.feeds.entries()) {
      if (now - feed.receivedAt > this.staleTtlMs) {
        this.feeds.delete(key);
      } else {
        active.push(feed);
      }
    }
    active.sort((a, b) => {
      const peerCmp = a.peerId.localeCompare(b.peerId);
      if (peerCmp !== 0) return peerCmp;
      if (a.source === b.source) return 0;
      return a.source === 'webcam' ? -1 : 1;
    });
    return active;
  }
}
