import { describe, expect, it } from 'vitest';
import { parseRtpPacket, RtpPacketizer } from '../src/ai/RtpPacket.js';
import { OpusAudioCodec, upsample24kTo48k } from '../src/ai/OpusAudioCodec.js';

describe('REQ-4: RFC 3550 RTP parser/packetizer & opusscript audio codec', () => {
  it('REQ-4: parses standard RTP headers, CSRC, extensions, and padding, and rejects malformed/RTCP packets', () => {
    // Reject truncated and non-v2 packets
    expect(parseRtpPacket(Buffer.alloc(11))).toBeNull();
    const badVer = Buffer.alloc(16);
    badVer[0] = 0x40; // V=1
    expect(parseRtpPacket(badVer)).toBeNull();

    // Reject RTCP SR (PT=200 -> 200 & 0x7f = 72)
    const rtcpPacket = Buffer.alloc(16);
    rtcpPacket[0] = 0x80; // V=2
    rtcpPacket[1] = 200; // PT=200 (SR)
    expect(parseRtpPacket(rtcpPacket)).toBeNull();

    // Standard RTP with CC=1 (4 bytes), X=1 (4+4=8 bytes ext), P=1 (2 bytes padding)
    const payload = Buffer.from([0xaa, 0xbb, 0xcc]);
    const buf = Buffer.alloc(12 + 4 + 8 + payload.length + 2);
    buf[0] = 0x80 | 0x20 | 0x10 | 0x01; // V=2, P=1, X=1, CC=1
    buf[1] = 0x80 | 111; // M=1, PT=111
    buf.writeUInt16BE(42, 2);
    buf.writeUInt32BE(9600, 4);
    buf.writeUInt32BE(0x12345678, 8);
    // CSRC[0] at 12..15
    buf.writeUInt32BE(0xdeadbeef, 12);
    // Extension header at 16..19: profile=0xbede, length=1 (1x 32-bit word = 4 bytes)
    buf.writeUInt16BE(0xbede, 16);
    buf.writeUInt16BE(1, 18);
    // Extension data at 20..23
    // Payload at 24..26
    payload.copy(buf, 24);
    // Padding at 27..28 (last byte = padding length 2)
    buf[buf.length - 1] = 2;

    const parsed = parseRtpPacket(buf);
    expect(parsed).not.toBeNull();
    expect(parsed?.payloadType).toBe(111);
    expect(parsed?.marker).toBe(true);
    expect(parsed?.sequenceNumber).toBe(42);
    expect(parsed?.timestamp).toBe(9600);
    expect(parsed?.ssrc).toBe(0x12345678);
    expect(Buffer.compare(parsed!.payload, payload)).toBe(0);
  });

  it('REQ-4: RtpPacketizer wraps 16-bit seqNum, steps timestamp by 960, and round-trips through parseRtpPacket', () => {
    const packetizer = new RtpPacketizer({
      payloadType: 111,
      ssrc: 0x01020304,
      initialSequenceNumber: 65535,
      initialTimestamp: 0xfffffff0,
    });

    const pkt1 = packetizer.createPacket(Buffer.from([1, 2, 3]), true);
    const pkt2 = packetizer.createPacket(Buffer.from([4, 5, 6]), false);

    const parsed1 = parseRtpPacket(pkt1);
    const parsed2 = parseRtpPacket(pkt2);
    expect(parsed1).toMatchObject({
      payloadType: 111,
      marker: true,
      sequenceNumber: 65535,
      timestamp: 0xfffffff0,
      ssrc: 0x01020304,
    });
    expect(parsed2).toMatchObject({
      payloadType: 111,
      marker: false,
      sequenceNumber: 0,
      timestamp: (0xfffffff0 + 960) >>> 0,
      ssrc: 0x01020304,
    });
    expect(Buffer.compare(parsed2!.payload, Buffer.from([4, 5, 6]))).toBe(0);
  });

  it('REQ-4: OpusAudioCodec encodes 48kHz PCM, decodes directly to 16kHz PCM, upsamples 24kHz->48kHz, handles corrupt Opus, and disposes', () => {
    const codec = new OpusAudioCodec();

    // Generate 20ms (960 samples) 48kHz sine wave
    const pcm48k = new Int16Array(960);
    for (let i = 0; i < 960; i++) {
      pcm48k[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 12000);
    }

    const opusPacket = codec.encode48kFrame(pcm48k);
    expect(opusPacket).not.toBeNull();
    expect(opusPacket!.length).toBeGreaterThan(2);

    const pcm16k = codec.decodeOpusTo16k(opusPacket!);
    expect(pcm16k).not.toBeNull();
    expect(pcm16k!.length).toBe(320); // 20ms @ 16kHz

    // Corrupt Opus payload should safely return null instead of crashing
    const corrupt = codec.decodeOpusTo16k(Buffer.from([0xff, 0xff, 0x00, 0x01]));
    expect(corrupt).toBeNull();

    // Linear 2x upsample from 24kHz -> 48kHz
    const pcm24k = new Int16Array([0, 1000, 2000, 1000]);
    const upsampled = upsample24kTo48k(pcm24k);
    expect(upsampled.length).toBe(8);
    expect(Array.from(upsampled)).toEqual([0, 500, 1000, 1500, 2000, 1500, 1000, 1000]);

    // Idempotent dispose
    codec.dispose();
    codec.dispose();
    expect(codec.encode48kFrame(pcm48k)).toBeNull();
    expect(codec.decodeOpusTo16k(opusPacket!)).toBeNull();
  });
});
