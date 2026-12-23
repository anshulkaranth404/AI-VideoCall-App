import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

export interface ParsedRtpPacket {
  payloadType: number;
  marker: boolean;
  sequenceNumber: number;
  timestamp: number;
  ssrc: number;
  payload: Buffer;
}

export interface RtpPacketizerOptions {
  payloadType: number;
  ssrc: number;
  initialSequenceNumber?: number;
  initialTimestamp?: number;
  timestampStep?: number;
  logger?: AppLogger;
}

/**
 * Parses an RFC 3550 RTP packet, handling CSRC entries, header extensions,
 * and padding while filtering malformed or RTCP packets.
 */
export function parseRtpPacket(buf: Buffer): ParsedRtpPacket | null {
  if (buf.length < 12) return null;

  const firstByte = buf[0];
  const version = (firstByte >>> 6) & 0x03;
  if (version !== 2) return null;

  const secondByte = buf[1];
  // Reject RTCP packet types (RFC 5761 PT 72-79 / raw 200-207)
  if (secondByte >= 200 && secondByte <= 207) return null;

  const payloadType = secondByte & 0x7f;
  if (payloadType >= 72 && payloadType <= 76) return null;

  const marker = (secondByte & 0x80) !== 0;
  const hasPadding = (firstByte & 0x20) !== 0;
  const hasExtension = (firstByte & 0x10) !== 0;
  const csrcCount = firstByte & 0x0f;

  const sequenceNumber = buf.readUInt16BE(2);
  const timestamp = buf.readUInt32BE(4);
  const ssrc = buf.readUInt32BE(8);

  let offset = 12 + csrcCount * 4;
  if (offset > buf.length) return null;

  if (hasExtension) {
    if (offset + 4 > buf.length) return null;
    const extLengthWords = buf.readUInt16BE(offset + 2);
    offset += 4 + extLengthWords * 4;
    if (offset > buf.length) return null;
  }

  let end = buf.length;
  if (hasPadding) {
    if (end <= offset) return null;
    const paddingLen = buf[buf.length - 1];
    if (paddingLen === 0 || offset + paddingLen > buf.length) return null;
    end = buf.length - paddingLen;
  }

  return {
    payloadType,
    marker,
    sequenceNumber,
    timestamp,
    ssrc,
    payload: buf.subarray(offset, end),
  };
}

/**
 * Serializes raw encoded media frames into RFC 3550 RTP packets with
 * monotonic wrapping sequence numbers and timestamps.
 */
export class RtpPacketizer {
  private sequenceNumber: number;
  private timestamp: number;
  private readonly payloadType: number;
  private readonly ssrc: number;
  private readonly timestampStep: number;

  constructor(options: RtpPacketizerOptions) {
    this.payloadType = options.payloadType & 0x7f;
    this.ssrc = options.ssrc >>> 0;
    this.sequenceNumber = (options.initialSequenceNumber ?? 0) & 0xffff;
    this.timestamp = (options.initialTimestamp ?? 0) >>> 0;
    this.timestampStep = options.timestampStep ?? 960;

    const log = createComponentLogger(options.logger ?? createSilentLogger(), 'ai.rtp');
    log.debug(
      {
        payloadType: this.payloadType,
        ssrc: this.ssrc,
        timestampStep: this.timestampStep,
      },
      'Initialized RTP packetizer',
    );
  }

  /**
   * Advances the unsigned 32-bit RTP timestamp across silence gaps without altering sequence numbers.
   */
  advanceTimestamp(deltaSamples: number): void {
    if (!Number.isFinite(deltaSamples) || deltaSamples <= 0) return;
    this.timestamp = (this.timestamp + Math.round(deltaSamples)) >>> 0;
  }

  createPacket(payload: Buffer, marker = false): Buffer {
    const packet = Buffer.allocUnsafe(12 + payload.length);
    packet[0] = 0x80; // V=2, P=0, X=0, CC=0
    packet[1] = (marker ? 0x80 : 0x00) | this.payloadType;
    packet.writeUInt16BE(this.sequenceNumber, 2);
    packet.writeUInt32BE(this.timestamp, 4);
    packet.writeUInt32BE(this.ssrc, 8);
    payload.copy(packet, 12);

    this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
    this.timestamp = (this.timestamp + this.timestampStep) >>> 0;

    return packet;
  }
}
