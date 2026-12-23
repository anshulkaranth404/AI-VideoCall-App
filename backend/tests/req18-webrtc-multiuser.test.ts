import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import type os from 'node:os';
import { Writable } from 'node:stream';
import type { LiveServerMessage } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { AiAgentManager } from '../src/ai/AiAgentManager.js';
import { AudioBridge } from '../src/ai/AudioBridge.js';
import type { IOpusCodec } from '../src/ai/OpusAudioCodec.js';
import { RtpPacketizer } from '../src/ai/RtpPacket.js';
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/logging/logger.js';
import { InMemoryRoomStore } from '../src/mediasoup/RoomStore.js';
import { RoomManager, resolveWebRtcListenInfos } from '../src/mediasoup/RoomManager.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';

function createMemoryLogStream() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim().length > 0) {
          lines.push(line);
        }
      }
      callback();
    },
  });
  return {
    stream,
    getRecords: (): Array<Record<string, unknown>> =>
      lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

function iface(address: string, family: 'IPv4' | 'IPv6', internal: boolean): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
    family,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: family === 'IPv4' ? `${address}/24` : `${address}/64`,
  } as os.NetworkInterfaceInfo;
}

describe('REQ-18.1: Local/LAN WebRTC ICE candidate resolution & INFO observability', () => {
  it('REQ-18.1: resolves LAN IPv4 interfaces ahead of 127.0.0.1 fallback, filters link-local/IPv6, caps at 2, and respects explicit ANNOUNCED_IP', () => {
    const devCfg = loadConfig({ MEDIASOUP_LISTEN_IP: '0.0.0.0', ANNOUNCED_IP: '127.0.0.1' });

    const infos = resolveWebRtcListenInfos(devCfg, () => ({
      'Wi-Fi': [iface('fe80::1', 'IPv6', false), iface('192.168.29.212', 'IPv4', false)],
      'LinkLocal': [iface('169.254.1.2', 'IPv4', false)],
      Loopback: [iface('127.0.0.1', 'IPv4', true)],
    }));

    expect(infos).toEqual([
      { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '192.168.29.212' },
      { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: '192.168.29.212' },
      { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '127.0.0.1' },
      { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: '127.0.0.1' },
    ]);

    // Caps non-internal IPv4 LAN addresses at 2, preferring RFC1918 private LAN addresses
    const capped = resolveWebRtcListenInfos(devCfg, () => ({
      PublicNic: [iface('198.51.100.10', 'IPv4', false)],
      LanA: [iface('10.0.0.5', 'IPv4', false)],
      LanB: [iface('172.16.0.9', 'IPv4', false)],
      LanC: [iface('192.168.1.44', 'IPv4', false)],
      Loopback: [iface('127.0.0.1', 'IPv4', true)],
    }));
    const announcedOrder = capped.map((i) => `${i.protocol}:${i.announcedAddress}`);
    expect(announcedOrder).toHaveLength(6); // 2 LAN IPs * 2 + 127.0.0.1 * 2
    expect(announcedOrder.slice(0, 4)).not.toContain('udp:198.51.100.10');
    expect(announcedOrder.slice(4)).toEqual(['udp:127.0.0.1', 'tcp:127.0.0.1']);

    // Offline / loopback-only host falls back cleanly to 127.0.0.1 only
    const loopbackOnly = resolveWebRtcListenInfos(devCfg, () => ({
      Loopback: [iface('127.0.0.1', 'IPv4', true)],
    }));
    expect(loopbackOnly).toEqual([
      { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '127.0.0.1' },
      { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: '127.0.0.1' },
    ]);

    // Explicit non-loopback ANNOUNCED_IP advertises ONLY the configured IP
    const prodCfg = loadConfig({ MEDIASOUP_LISTEN_IP: '0.0.0.0', ANNOUNCED_IP: '203.0.113.5' });
    const prodInfos = resolveWebRtcListenInfos(prodCfg, () => ({
      'Wi-Fi': [iface('192.168.29.212', 'IPv4', false)],
      Loopback: [iface('127.0.0.1', 'IPv4', true)],
    }));
    expect(prodInfos).toEqual([
      { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '203.0.113.5' },
      { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: '203.0.113.5' },
    ]);
  });

  it('REQ-18.1: logs WebRtcTransport ICE/DTLS state changes, consumer lifecycle, and producer broadcasts at INFO level', async () => {
    const mem = createMemoryLogStream();
    const rootLogger = createLogger({ level: 'info', pretty: false, destination: mem.stream });
    const config = loadConfig({ NODE_ENV: 'test', MEDIASOUP_WORKERS: '1', LOG_LEVEL: 'info' });

    const createdTransports: Array<EventEmitter & { id: string }> = [];
    const alo = Object.assign(new EventEmitter(), {
      id: 'alo-1',
      closed: false,
      addProducer: vi.fn(async () => undefined),
      close: vi.fn(),
    });

    const router = {
      id: 'router-1',
      rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
      closed: false,
      close: vi.fn(),
      canConsume: vi.fn(() => true),
      createAudioLevelObserver: vi.fn(async () => alo),
      createWebRtcTransport: vi.fn(async () => {
        const t = Object.assign(new EventEmitter(), {
          id: `wt-${createdTransports.length + 1}`,
          iceParameters: { usernameFragment: 'u', password: 'p' },
          iceCandidates: [
            { protocol: 'udp', address: '192.168.29.212', port: 40001 },
            { protocol: 'udp', address: '127.0.0.1', port: 40002 },
          ],
          dtlsParameters: { role: 'auto', fingerprints: [] },
          closed: false,
          connect: vi.fn(async () => undefined),
          consume: vi.fn(async ({ producerId }: { producerId: string }) => ({
            id: 'cons-1',
            producerId,
            kind: 'audio' as const,
            rtpParameters: { codecs: [] },
            paused: true,
            closed: false,
            resume: vi.fn(async () => undefined),
            close: vi.fn(),
          })),
          close: vi.fn(),
        });
        createdTransports.push(t);
        return t;
      }),
    };

    const worker = Object.assign(new EventEmitter(), {
      pid: 99,
      closed: false,
      close: vi.fn(),
      createRouter: vi.fn(async () => router),
    });

    const pool = new WorkerPool(config, (async () => worker) as never, rootLogger);
    await pool.init();
    const store = new InMemoryRoomStore(rootLogger);
    const room = new RoomManager(config, pool, store, rootLogger);
    await room.init();

    await room.joinPeer('p1', 'Alice');
    await room.registerExternalProducer({
      producerId: 'ai-p1',
      peerId: 'ai-agent',
      kind: 'audio',
      appData: { source: 'ai-audio' },
    });

    const t = await room.createWebRtcTransport('p1', 'recv');
    createdTransports[0].emit('icestatechange', 'connected');
    createdTransports[0].emit('dtlsstatechange', 'connected');
    createdTransports[0].emit('iceselectedtuplechange', {
      localIp: '192.168.29.212',
      localPort: 40001,
      remoteIp: '192.168.29.212',
      remotePort: 55100,
      protocol: 'udp',
    });

    await room.connectTransport('p1', t.id, { role: 'client', fingerprints: [] } as never);
    const cons = await room.createConsumer('p1', t.id, 'ai-p1', { codecs: [] });
    await room.resumeConsumer('p1', cons.consumerId);

    const { RoomRegistry } = await import('../src/mediasoup/RoomRegistry.js');
    const roomRegistry = new RoomRegistry({ config, workerPool: pool, logger: rootLogger });
    const server = new SignalingServer({ config, workerPool: pool, roomRegistry, logger: rootLogger });
    server.broadcastProducerNew('test-room', {
      producerId: 'ai-p1',
      peerId: 'ai-agent',
      kind: 'audio',
      appData: { source: 'ai-audio' },
    });
    server.broadcastProducerClosed('test-room', 'ai-p1', 'ai-agent');
    await roomRegistry.closeAll();
    await server.close();
    await room.close();
    await pool.close();

    const records = mem.getRecords();
    const roomLogs = records.filter((r) => r.component === 'mediasoup.room-manager');
    const msgs = roomLogs.map((r) => r.msg);

    expect(msgs).toContain('WebRTC transport created');
    expect(msgs).toContain('WebRTC transport ICE state changed');
    expect(msgs).toContain('WebRTC transport DTLS state changed');
    expect(msgs).toContain('WebRTC transport ICE tuple selected');
    expect(msgs).toContain('WebRTC transport DTLS connected');
    expect(msgs).toContain('Consumer created');
    expect(msgs).toContain('Consumer resumed');

    const sigLogs = records.filter((r) => r.component === 'signaling.socket').map((r) => r.msg);
    expect(sigLogs).toContain('Broadcasting producer:new');
    expect(sigLogs).toContain('Broadcasting producer:closed');
  });
});

describe('REQ-18.2: AudioBridge per-SSRC Opus decoding & 16 kHz Int16-clamped PCM mixing', () => {
  it('REQ-18.2: allocates a dedicated decoder per SSRC, mixes overlapping speakers at 16 kHz with Int16 clamping, and disposes cleanly', async () => {
    const outCodec: IOpusCodec = {
      decodeOpusTo16k: vi.fn(() => new Int16Array(320)),
      encode48kFrame: vi.fn(() => Buffer.from([0x01])),
      dispose: vi.fn(),
    };

    const inboundCodecs: Array<IOpusCodec & { nextSamples: number[] }> = [];
    const inboundCodecFactory = vi.fn(() => {
      const nextSamples: number[] = [];
      const c: IOpusCodec & { nextSamples: number[] } = {
        nextSamples,
        decodeOpusTo16k: vi.fn((payload: Buffer) => {
          const val = nextSamples.shift() ?? payload.readInt16BE(0);
          return new Int16Array(320).fill(val);
        }),
        encode48kFrame: vi.fn(() => null),
        dispose: vi.fn(),
      };
      inboundCodecs.push(c);
      return c;
    });

    const receivedFrames: Int16Array[] = [];
    const bridge = new AudioBridge(
      outCodec,
      {
        onPcm16k: (pcm) => receivedFrames.push(pcm),
        onDrained: vi.fn(),
      },
      {
        inboundCodecFactory,
        mixIntervalMs: 15,
        activeStreamWindowMs: 250,
      },
    );

    await bridge.start();
    const ssrc1 = 0x11111111;
    const ssrc2 = 0x22222222;
    bridge.registerInboundSsrc(ssrc1);
    bridge.registerInboundSsrc(ssrc2);

    const p1 = new RtpPacketizer({ payloadType: 111, ssrc: ssrc1 });
    const p2 = new RtpPacketizer({ payloadType: 111, ssrc: ssrc2 });
    const sender = dgram.createSocket('udp4');

    const payloadVal = (v: number) => {
      const b = Buffer.alloc(2);
      b.writeInt16BE(v, 0);
      return b;
    };

    // Simultaneous +20000 and +20000 -> single 320-sample mixed frame clamped to +32767
    sender.send(p1.createPacket(payloadVal(20000)), bridge.inboundPort, '127.0.0.1');
    sender.send(p2.createPacket(payloadVal(20000)), bridge.inboundPort, '127.0.0.1');

    await vi.waitFor(() => {
      expect(receivedFrames.length).toBeGreaterThanOrEqual(1);
    });
    expect(inboundCodecFactory).toHaveBeenCalledTimes(2);
    expect(receivedFrames).toHaveLength(1);
    expect(receivedFrames[0]).toHaveLength(320);
    expect(receivedFrames[0][0]).toBe(32767);

    // Simultaneous -25000 and -25000 -> clamped to -32768
    receivedFrames.length = 0;
    sender.send(p1.createPacket(payloadVal(-25000)), bridge.inboundPort, '127.0.0.1');
    sender.send(p2.createPacket(payloadVal(-25000)), bridge.inboundPort, '127.0.0.1');

    await vi.waitFor(() => {
      expect(receivedFrames.length).toBeGreaterThanOrEqual(1);
    });
    expect(receivedFrames).toHaveLength(1);
    expect(receivedFrames[0][0]).toBe(-32768);

    // Unregistering SSRC 1 disposes only SSRC 1's decoder; SSRC 2 keeps working
    bridge.unregisterInboundSsrc(ssrc1);
    expect(inboundCodecs[0].dispose).toHaveBeenCalledTimes(1);
    expect(inboundCodecs[1].dispose).not.toHaveBeenCalled();

    receivedFrames.length = 0;
    sender.send(p2.createPacket(payloadVal(1234)), bridge.inboundPort, '127.0.0.1');
    await vi.waitFor(() => {
      expect(receivedFrames.length).toBeGreaterThanOrEqual(1);
    });
    expect(receivedFrames[0][0]).toBe(1234);

    sender.close();
    await bridge.close();

    // Shared or owned codecs are disposed at most once
    expect(outCodec.dispose).toHaveBeenCalledTimes(1);
    expect(inboundCodecs[0].dispose).toHaveBeenCalledTimes(1);
    expect(inboundCodecs[1].dispose).toHaveBeenCalledTimes(1);
  });
});

describe('REQ-18.3 (REQ-7): AiAgentManager simultaneous multi-participant hearing & greeting grace window', () => {
  function setupMultiUserAiEnv() {
    const alo = Object.assign(new EventEmitter(), {
      id: 'alo-1',
      closed: false,
      addProducer: vi.fn(async () => undefined),
      close: vi.fn(),
    });

    const createdConsumers: Array<{ id: string; producerId: string; closed: boolean; close: ReturnType<typeof vi.fn> }> = [];
    const plainTransports: Array<EventEmitter & {
      id: string;
      closed: boolean;
      tuple: { localIp: string; localPort: number; protocol: 'udp' };
      connect: ReturnType<typeof vi.fn>;
      consume: ReturnType<typeof vi.fn>;
      produce: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    let ptSeq = 0;
    let consSeq = 0;

    const router = {
      id: 'router-1',
      rtpCapabilities: { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000 }] },
      closed: false,
      close: vi.fn(),
      canConsume: vi.fn(() => true),
      createAudioLevelObserver: vi.fn(async () => alo),
      createPlainTransport: vi.fn(async () => {
        const idx = ++ptSeq;
        const pt = Object.assign(new EventEmitter(), {
          id: `plain-${idx}`,
          closed: false,
          tuple: { localIp: '127.0.0.1', localPort: 46000 + idx, protocol: 'udp' as const },
          connect: vi.fn(async () => undefined),
          consume: vi.fn(async ({ producerId }: { producerId: string }) => {
            const ssrc = 0x30000000 + ++consSeq;
            const c = {
              id: `plain-cons-${consSeq}`,
              producerId,
              rtpParameters: { encodings: [{ ssrc }] },
              closed: false,
              close: vi.fn(function (this: { closed: boolean }) {
                this.closed = true;
              }),
            };
            createdConsumers.push(c);
            return c;
          }),
          produce: vi.fn(async () => ({
            id: 'ai-prod-1',
            kind: 'audio' as const,
            closed: false,
            close: vi.fn(function (this: { closed: boolean }) {
              this.closed = true;
            }),
          })),
          close: vi.fn(function (this: { closed: boolean }) {
            this.closed = true;
          }),
        });
        plainTransports.push(pt);
        return pt;
      }),
    };

    const worker = Object.assign(new EventEmitter(), {
      pid: 222,
      closed: false,
      close: vi.fn(),
      createRouter: vi.fn(async () => router),
    });

    return { router, worker, plainTransports, createdConsumers };
  }

  it('REQ-18.3: subscribes all existing and newly joined human audio producers concurrently and resets VAD only when zero remain', async () => {
    const env = setupMultiUserAiEnv();
    const config = loadConfig({ NODE_ENV: 'test', MEDIASOUP_WORKERS: '1', GEMINI_API_KEY: 'live-key' });
    const pool = new WorkerPool(config, (async () => env.worker) as never);
    await pool.init();
    const store = new InMemoryRoomStore();
    const room = new RoomManager(config, pool, store);
    await room.init();

    await store.addPeer({ peerId: 'peer-a', displayName: 'Alice' });
    await store.addProducer({ producerId: 'prod-a', peerId: 'peer-a', kind: 'audio', appData: { source: 'mic' } });
    await store.addProducer({ producerId: 'vid-a', peerId: 'peer-a', kind: 'video', appData: { source: 'webcam' } });
    await store.addPeer({ peerId: 'peer-b', displayName: 'Bob' });
    await store.addProducer({ producerId: 'prod-b', peerId: 'peer-b', kind: 'audio', appData: { source: 'mic' } });

    const eventsTimeline: Array<{ event: string; at: number }> = [];
    const sendClientContent = vi.fn(() => {
      eventsTimeline.push({ event: 'sendGreeting', at: Date.now() });
    });

    const manager = new AiAgentManager({
      config,
      roomManager: room,
      greetingDelayMs: 50,
      geminiSessionFactoryFactory: () => ({
        connect: vi.fn(async (params) => {
          params.callbacks.onopen();
          queueMicrotask(() => params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage));
          return { sendRealtimeInput: vi.fn(), sendClientContent, close: vi.fn() };
        }),
      }),
      codecFactory: () => ({
        decodeOpusTo16k: vi.fn(() => new Int16Array(320)),
        encode48kFrame: vi.fn(() => Buffer.from([1])),
        dispose: vi.fn(),
      }),
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: () => {
          eventsTimeline.push({ event: 'onAiProducerNew', at: Date.now() });
        },
        onAiProducerClosed: vi.fn(),
      },
    });

    const state = await manager.invite();
    expect(state).toBe('thinking');

    // Both existing human audio producers (NOT vid-a or ai-prod-1) subscribed immediately at invite time
    const consumedIds = env.createdConsumers.map((c) => c.producerId);
    expect(consumedIds).toEqual(['prod-a', 'prod-b']);

    // Greeting waited >= ~35ms after broadcasting producer:new so clients can finish consumer handshake
    const pubAt = eventsTimeline.find((e) => e.event === 'onAiProducerNew')!.at;
    const greetAt = eventsTimeline.find((e) => e.event === 'sendGreeting')!.at;
    expect(greetAt - pubAt).toBeGreaterThanOrEqual(35);

    // Late-joining 3rd participant audio producer is ALSO subscribed without closing Alice or Bob
    await store.addPeer({ peerId: 'peer-c', displayName: 'Charlie' });
    await store.addProducer({ producerId: 'prod-c', peerId: 'peer-c', kind: 'audio', appData: { source: 'mic' } });
    manager.handleHumanAudioProducer('prod-c');

    await vi.waitFor(() => {
      expect(env.createdConsumers.map((c) => c.producerId)).toEqual(['prod-a', 'prod-b', 'prod-c']);
    });
    expect(env.createdConsumers[0].closed).toBe(false);
    expect(env.createdConsumers[1].closed).toBe(false);

    // Closing Alice only closes Alice's consumer; Bob & Charlie remain open
    const active = (
      manager as unknown as { active: { inputConsumers: Map<string, unknown> } }
    ).active;
    manager.handleProducerClosed('prod-a');
    expect(env.createdConsumers[0].close).toHaveBeenCalledTimes(1);
    expect(env.createdConsumers[1].closed).toBe(false);
    expect(env.createdConsumers[2].closed).toBe(false);
    expect(active.inputConsumers.size).toBe(2);

    // Closing remaining producers removes them from inputConsumers cleanly
    manager.handleProducerClosed('prod-b');
    expect(active.inputConsumers.size).toBe(1);
    manager.handleProducerClosed('prod-c');
    expect(active.inputConsumers.size).toBe(0);

    await manager.remove();
    await room.close();
    await pool.close();
  });

  it('REQ-18.3: aborts greeting cleanly if AI agent is removed during greetingDelayMs window', async () => {
    const env = setupMultiUserAiEnv();
    const config = loadConfig({ NODE_ENV: 'test', MEDIASOUP_WORKERS: '1', GEMINI_API_KEY: 'live-key' });
    const pool = new WorkerPool(config, (async () => env.worker) as never);
    await pool.init();
    const store = new InMemoryRoomStore();
    const room = new RoomManager(config, pool, store);
    await room.init();

    const sendClientContent = vi.fn();
    const manager = new AiAgentManager({
      config,
      roomManager: room,
      greetingDelayMs: 120,
      geminiSessionFactoryFactory: () => ({
        connect: vi.fn(async (params) => {
          params.callbacks.onopen();
          queueMicrotask(() => params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage));
          return { sendRealtimeInput: vi.fn(), sendClientContent, close: vi.fn() };
        }),
      }),
      codecFactory: () => ({
        decodeOpusTo16k: vi.fn(() => new Int16Array(320)),
        encode48kFrame: vi.fn(() => Buffer.from([1])),
        dispose: vi.fn(),
      }),
      callbacks: {
        onStateChange: vi.fn(),
        onAiProducerNew: vi.fn(),
        onAiProducerClosed: vi.fn(),
      },
    });

    const invitePromise = manager.invite();
    // Wait just past producer broadcast into the 120ms greeting delay, then remove!
    await new Promise((r) => setTimeout(r, 30));
    await manager.remove();
    await invitePromise.catch(() => undefined);

    expect(sendClientContent).not.toHaveBeenCalled();
    expect(await store.getAiState()).toBe('absent');

    await room.close();
    await pool.close();
  });
});
