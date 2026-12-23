import dgram from 'node:dgram';
import {
  ActivityHandling,
  EndSensitivity,
  StartSensitivity,
  type LiveServerMessage,
} from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AudioBridge,
  INBOUND_MIX_FRAME_SAMPLES,
  type InboundAudioMeta,
} from '../src/ai/AudioBridge.js';
import {
  GeminiLiveAgent,
  type GeminiLiveConnectParams,
  type IGeminiSessionFactory,
} from '../src/ai/GeminiLiveAgent.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import { RtpPacketizer } from '../src/ai/RtpPacket.js';
import { loadConfig } from '../src/config/env.js';

function createSpeechMockCodec(fillValue = 400): IOpusCodec {
  return {
    decodeOpusTo16k: vi.fn(() => new Int16Array(INBOUND_MIX_FRAME_SAMPLES).fill(fillValue)),
    encode48kFrame: vi.fn(() => Buffer.from([0x01, 0x02])),
    dispose: vi.fn(),
  };
}

describe('Voice Detection Fix (Backend)', () => {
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

  it('REQ-4: emits bounded 20ms zero-PCM silence keepalive frames after inbound RTP gap and resets on next packet', async () => {
    const frames: Array<{ pcm: Int16Array; meta?: InboundAudioMeta }> = [];
    const bridge = new AudioBridge(
      createSpeechMockCodec(500),
      {
        onPcm16k: (pcm, meta) => {
          frames.push({ pcm, meta });
        },
        onDrained: vi.fn(),
      },
      {
        inboundSilenceThresholdMs: 50,
        inboundSilenceKeepaliveMaxMs: 100,
        inboundKeepaliveIntervalMs: 20,
      },
    );
    bridges.push(bridge);
    await bridge.start();

    // No keepalive before any inbound RTP packet arrives
    await new Promise((r) => setTimeout(r, 90));
    expect(frames).toHaveLength(0);

    const sender = dgram.createSocket('udp4');
    sockets.push(sender);
    const packetizer = new RtpPacketizer({ payloadType: 111, ssrc: 0x12345678 });

    // Send 1 speech RTP packet, then stop (simulating DTX silence gap)
    sender.send(packetizer.createPacket(Buffer.from([0xaa, 0xbb])), bridge.inboundPort, '127.0.0.1');

    // Wait enough time for threshold (50ms) + max keepalive (100ms = 5 frames) + margin
    await new Promise((r) => setTimeout(r, 240));

    // Frame 0 is the speech packet; frames 1..5 are keepalive silence (capped at 5 frames = 100ms)
    expect(frames.length).toBe(6);
    expect(frames[0].meta?.dominantSsrc).toBe(0x12345678);

    for (let i = 1; i < frames.length; i++) {
      expect(frames[i].pcm).toHaveLength(INBOUND_MIX_FRAME_SAMPLES);
      expect(frames[i].pcm.every((v) => v === 0)).toBe(true);
      expect(frames[i].meta?.dominantSsrc).toBeNull();
      expect(frames[i].meta?.ssrcRms.size).toBe(0);
    }

    // Wait another 80ms: must NOT emit beyond inboundSilenceKeepaliveMaxMs
    const countAfterCap = frames.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(frames.length).toBe(countAfterCap);

    // Send another RTP packet -> resets keepalive budget for the new gap
    sender.send(packetizer.createPacket(Buffer.from([0xcc, 0xdd])), bridge.inboundPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 240));
    expect(frames.length).toBe(countAfterCap + 6);

    // Unregistering last SSRC stops keepalive cleanly before new gap
    bridge.unregisterInboundSsrc(0x12345678);
    const beforeUnreg = frames.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(frames.length).toBe(beforeUnreg);
  });

  it('REQ-4: disables inbound silence keepalive when inboundSilenceThresholdMs is 0 and stops cleanly on close', async () => {
    const frames: Int16Array[] = [];
    const bridge = new AudioBridge(
      createSpeechMockCodec(500),
      {
        onPcm16k: (pcm) => frames.push(pcm),
        onDrained: vi.fn(),
      },
      {
        inboundSilenceThresholdMs: 0,
        inboundSilenceKeepaliveMaxMs: 100,
        inboundKeepaliveIntervalMs: 20,
      },
    );
    bridges.push(bridge);
    await bridge.start();

    const sender = dgram.createSocket('udp4');
    sockets.push(sender);
    const packetizer = new RtpPacketizer({ payloadType: 111, ssrc: 0x99887766 });
    sender.send(packetizer.createPacket(Buffer.from([0x11])), bridge.inboundPort, '127.0.0.1');

    await new Promise((r) => setTimeout(r, 120));
    expect(frames).toHaveLength(1);
  });

  it('REQ-4: close() stops active keepalive timer and emits no further frames', async () => {
    const frames: Int16Array[] = [];
    const bridge = new AudioBridge(
      createSpeechMockCodec(500),
      {
        onPcm16k: (pcm) => frames.push(pcm),
        onDrained: vi.fn(),
      },
      {
        inboundSilenceThresholdMs: 30,
        inboundSilenceKeepaliveMaxMs: 1000,
        inboundKeepaliveIntervalMs: 20,
      },
    );
    bridges.push(bridge);
    await bridge.start();

    const sender = dgram.createSocket('udp4');
    sockets.push(sender);
    const packetizer = new RtpPacketizer({ payloadType: 111, ssrc: 0x55667788 });
    sender.send(packetizer.createPacket(Buffer.from([0x22])), bridge.inboundPort, '127.0.0.1');

    await new Promise((r) => setTimeout(r, 80));
    expect(frames.length).toBeGreaterThanOrEqual(2);

    await bridge.close();
    const countAtClose = frames.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(frames.length).toBe(countAtClose);
  });

  it('REQ-5: configures GeminiLiveAgent automaticActivityDetection with END_SENSITIVITY_LOW, prefixPaddingMs=40, silenceDurationMs=600', async () => {
    const config = loadConfig({ GEMINI_API_KEY: 'test-key' });
    let capturedParams: GeminiLiveConnectParams | undefined;

    const factory: IGeminiSessionFactory = {
      connect: vi.fn(async (params) => {
        capturedParams = params;
        params.callbacks.onopen();
        queueMicrotask(() => {
          params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: vi.fn(),
          sendClientContent: vi.fn(),
          close: vi.fn(),
        };
      }),
    };

    const agent = new GeminiLiveAgent(config, factory, {
      onStateChange: vi.fn(),
      onModelAudio24k: vi.fn(),
      onModelTurnComplete: vi.fn(),
    });
    await agent.connect();
    agent.disconnect();

    expect(capturedParams?.config.realtimeInputConfig).toEqual({
      activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
        prefixPaddingMs: 40,
        silenceDurationMs: 600,
      },
    });
  });
});
