import dgram from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioBridge } from '../src/ai/AudioBridge.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import { parseRtpPacket, RtpPacketizer } from '../src/ai/RtpPacket.js';

function createFastMockCodec(): IOpusCodec {
  return {
    decodeOpusTo16k: vi.fn(() => new Int16Array(320)),
    encode48kFrame: vi.fn(() => Buffer.from([0xaa, 0xbb, 0xcc])),
    dispose: vi.fn(),
  };
}

describe('REQ-19.3 (Part 1): RtpPacketizer.advanceTimestamp', () => {
  it('REQ-19.3: advances 32-bit unsigned RTP timestamp with wraparound without advancing sequenceNumber, ignoring non-positive/NaN deltas', () => {
    const packetizer = new RtpPacketizer({
      payloadType: 111,
      ssrc: 0x22223333,
      initialSequenceNumber: 0,
      initialTimestamp: 0xfffffe00,
      timestampStep: 960,
    });

    // Safe no-ops for non-positive or non-finite values
    packetizer.advanceTimestamp(0);
    packetizer.advanceTimestamp(-500);
    packetizer.advanceTimestamp(Number.NaN);

    // Wraps cleanly across 2^32 boundary without mutating sequenceNumber
    packetizer.advanceTimestamp(4800);

    const parsed = parseRtpPacket(packetizer.createPacket(Buffer.from([0xaa, 0xbb]), true));
    expect(parsed).toMatchObject({
      payloadType: 111,
      marker: true,
      sequenceNumber: 0,
      timestamp: (0xfffffe00 + 4800) >>> 0,
      ssrc: 0x22223333,
    });
  });
});

describe('REQ-19.1–REQ-19.3: Monotonic outbound RTP pacer, pre-buffer & gap timestamps', () => {
  const bridges: AudioBridge[] = [];
  const sockets: dgram.Socket[] = [];

  afterEach(async () => {
    for (const b of bridges.splice(0)) {
      await b.close();
    }
    for (const s of sockets.splice(0)) {
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  });

  async function setupOutboundBridge(opts?: {
    outboundPrebufferFrames?: number;
    onDrained?: () => void;
  }) {
    const receiver = dgram.createSocket('udp4');
    sockets.push(receiver);
    await new Promise<void>((resolve) => receiver.bind(0, '127.0.0.1', resolve));
    const port = receiver.address().port;

    const packets: Array<{ buf: Buffer; atNs: bigint }> = [];
    receiver.on('message', (buf) => {
      packets.push({ buf: Buffer.from(buf), atNs: process.hrtime.bigint() });
    });

    const onDrained = opts?.onDrained ?? vi.fn();
    const bridge = new AudioBridge(
      createFastMockCodec(),
      { onPcm16k: vi.fn(), onDrained },
      { outboundPrebufferFrames: opts?.outboundPrebufferFrames },
    );
    bridges.push(bridge);
    await bridge.start();
    bridge.setOutboundTarget('127.0.0.1', port);

    return { bridge, packets, onDrained };
  }

  it('REQ-19.1: paces 25 outbound frames (~480ms ideal span) without Windows setInterval 31ms drift', async () => {
    const onDrained = vi.fn();
    const { bridge, packets } = await setupOutboundBridge({ onDrained });

    bridge.enqueuePcm24k(new Int16Array(25 * 480).fill(500));
    bridge.markTurnComplete();

    await vi.waitFor(() => {
      expect(packets).toHaveLength(25);
      expect(onDrained).toHaveBeenCalledTimes(1);
    }, { timeout: 2500 });

    const spanMs = Number(packets[24].atNs - packets[0].atNs) / 1e6;
    expect(spanMs).toBeGreaterThanOrEqual(430);
    expect(spanMs).toBeLessThanOrEqual(560);
  });

  it('REQ-19.2: holds startup outbound frames until outboundPrebufferFrames is reached, while flushing short turns on turnComplete', async () => {
    const onDrained = vi.fn();
    const { bridge, packets } = await setupOutboundBridge({
      outboundPrebufferFrames: 3,
      onDrained,
    });

    // Only 1 frame queued without turnComplete -> held in pre-buffer
    bridge.enqueuePcm24k(new Int16Array(480).fill(100));
    await new Promise((r) => setTimeout(r, 45));
    expect(packets).toHaveLength(0);

    // 2 more frames reach the 3-frame threshold -> playback starts immediately
    bridge.enqueuePcm24k(new Int16Array(960).fill(100));
    await vi.waitFor(() => {
      expect(packets.length).toBeGreaterThanOrEqual(3);
    });

    bridge.markTurnComplete();
    await vi.waitFor(() => {
      expect(onDrained).toHaveBeenCalledTimes(1);
    });

    // Next short turn (< prebuffer threshold) flushes immediately once turnComplete arrives
    bridge.enqueuePcm24k(new Int16Array(480).fill(200));
    bridge.markTurnComplete();
    await vi.waitFor(() => {
      expect(packets).toHaveLength(4);
      expect(onDrained).toHaveBeenCalledTimes(2);
    });
  });

  it('REQ-3: AudioBridge defaults outboundPrebufferFrames to 2 frames (40 ms)', async () => {
    const { bridge, packets } = await setupOutboundBridge();

    // 1 frame (480 samples at 24 kHz) is held below the 2-frame default prebuffer
    bridge.enqueuePcm24k(new Int16Array(480).fill(100));
    await new Promise((r) => setTimeout(r, 35));
    expect(packets).toHaveLength(0);

    // 2nd frame reaches the 2-frame default threshold -> playback starts immediately without turnComplete
    bridge.enqueuePcm24k(new Int16Array(480).fill(100));
    await vi.waitFor(() => {
      expect(packets).toHaveLength(2);
    });
  });

  it('REQ-19.3: packetizes at send time, sets marker bit across silence gaps, and advances RTP timestamp by elapsed silence', async () => {
    const onDrained = vi.fn();
    const { bridge, packets } = await setupOutboundBridge({ onDrained });

    // Turn 1
    bridge.enqueuePcm24k(new Int16Array(480).fill(300));
    bridge.markTurnComplete();
    await vi.waitFor(() => {
      expect(packets).toHaveLength(1);
      expect(onDrained).toHaveBeenCalledTimes(1);
    });

    // Wall-clock silence gap (~120 ms => ~5760 samples @ 48 kHz)
    await new Promise((r) => setTimeout(r, 120));

    // Turn 2
    bridge.enqueuePcm24k(new Int16Array(480).fill(400));
    bridge.markTurnComplete();
    await vi.waitFor(() => {
      expect(packets).toHaveLength(2);
      expect(onDrained).toHaveBeenCalledTimes(2);
    });

    const pkt1 = parseRtpPacket(packets[0].buf)!;
    const pkt2 = parseRtpPacket(packets[1].buf)!;

    expect(pkt1.marker).toBe(true);
    expect(pkt2.marker).toBe(true);
    expect(pkt2.sequenceNumber).toBe((pkt1.sequenceNumber + 1) & 0xffff);
    expect((pkt2.timestamp - pkt1.timestamp) >>> 0).toBeGreaterThanOrEqual(3800);
  });

  it('REQ-19.4: multi-speaker inbound mixer drains at real-time 20ms cadence with zero sample drops on Windows', async () => {
    const outCodec = createFastMockCodec();
    const mixedFrames: Array<{ len: number; atNs: bigint }> = [];

    const bridge = new AudioBridge(
      outCodec,
      {
        onPcm16k: (pcm) => {
          mixedFrames.push({ len: pcm.length, atNs: process.hrtime.bigint() });
        },
        onDrained: vi.fn(),
      },
      {
        mixIntervalMs: 20,
        inboundCodecFactory: () => createFastMockCodec(),
      },
    );
    bridges.push(bridge);
    await bridge.start();

    const ssrc1 = 0xaaaa0001;
    const ssrc2 = 0xaaaa0002;
    bridge.registerInboundSsrc(ssrc1);
    bridge.registerInboundSsrc(ssrc2);

    const p1 = new RtpPacketizer({ payloadType: 111, ssrc: ssrc1 });
    const p2 = new RtpPacketizer({ payloadType: 111, ssrc: ssrc2 });
    const sender = dgram.createSocket('udp4');
    sockets.push(sender);

    const t0 = process.hrtime.bigint();
    for (let round = 0; round < 5; round++) {
      const targetNs = t0 + BigInt(round * 80) * 1_000_000n;
      while (process.hrtime.bigint() + 2_000_000n < targetNs) {
        const waitMs = Math.max(1, Math.floor(Number(targetNs - process.hrtime.bigint()) / 1e6 - 2));
        await new Promise((r) => setTimeout(r, waitMs));
      }
      for (let f = 0; f < 4; f++) {
        sender.send(p1.createPacket(Buffer.from([1, 2])), bridge.inboundPort, '127.0.0.1');
        sender.send(p2.createPacket(Buffer.from([3, 4])), bridge.inboundPort, '127.0.0.1');
      }
    }

    await vi.waitFor(() => {
      const totalSamples = mixedFrames.reduce((sum, f) => sum + f.len, 0);
      expect(totalSamples).toBe(20 * 320);
    }, { timeout: 1500 });

    const spanMs = Number(mixedFrames[mixedFrames.length - 1].atNs - mixedFrames[0].atNs) / 1e6;
    expect(spanMs).toBeLessThanOrEqual(470);
  });
});
