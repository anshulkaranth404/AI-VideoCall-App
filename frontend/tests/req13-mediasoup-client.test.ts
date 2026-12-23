import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { MediasoupClient, VP8_SIMULCAST_ENCODINGS } from '../src/webrtc/MediasoupClient';
import type { ProducerInfo } from '../src/webrtc/signaling';

function createMockTransport(id: string) {
  const emitter = new EventEmitter();
  let prodSeq = 0;
  let consSeq = 0;

  return Object.assign(emitter, {
    id,
    closed: false,
    produce: vi.fn(async (opts: Record<string, unknown>) => {
      const appData = opts.appData as { source: string };
      // Simulate mediasoup-client triggering 'produce' callback
      let serverId = `srv-prod-${++prodSeq}`;
      const produceListeners = emitter.listeners('produce');
      if (produceListeners.length > 0) {
        await new Promise<void>((resolve, reject) => {
          produceListeners[0](
            { kind: opts.track ? (opts.track as MediaStreamTrack).kind : 'audio', rtpParameters: {}, appData },
            ({ id: returnedId }: { id: string }) => {
              serverId = returnedId;
              resolve();
            },
            reject,
          );
        });
      }

      return {
        id: serverId,
        kind: (opts.track as MediaStreamTrack).kind,
        paused: false,
        closed: false,
        appData,
        pause: vi.fn(function (this: { paused: boolean }) {
          this.paused = true;
        }),
        resume: vi.fn(function (this: { paused: boolean }) {
          this.paused = false;
        }),
        replaceTrack: vi.fn(async () => undefined),
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
      };
    }),
    consume: vi.fn(async (opts: { id: string; producerId: string; kind: 'audio' | 'video' }) => {
      const track = { id: `remote-track-${++consSeq}`, kind: opts.kind, stop: vi.fn() } as unknown as MediaStreamTrack;
      return {
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track,
        closed: false,
        close: vi.fn(function (this: { closed: boolean }) {
          this.closed = true;
        }),
      };
    }),
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
  });
}

describe('REQ-13: MediasoupClient (Opus DTX/FEC, VP8 simulcast, screen share & adaptive layers)', () => {
  it('REQ-13: loads device, produces Opus DTX/FEC & 3-layer VP8 simulcast, supports screen share, replaceTrack, and remote consumption', async () => {
    const sendTransport = createMockTransport('t-send');
    const recvTransport = createMockTransport('t-recv');

    const mockDevice = {
      rtpCapabilities: { codecs: [] },
      load: vi.fn(async () => undefined),
      createSendTransport: vi.fn(() => sendTransport),
      createRecvTransport: vi.fn(() => recvTransport),
    };

    let srvProdSeq = 0;
    const signaling = {
      createTransport: vi.fn(async (direction: 'send' | 'recv') => ({
        id: direction === 'send' ? 't-send' : 't-recv',
        iceParameters: {},
        iceCandidates: [],
        dtlsParameters: {},
      })),
      connectTransport: vi.fn(async () => undefined),
      createProducer: vi.fn(async () => ({ producerId: `srv-p-${++srvProdSeq}` })),
      pauseProducer: vi.fn(async () => undefined),
      resumeProducer: vi.fn(async () => undefined),
      closeProducer: vi.fn(async () => undefined),
      createConsumer: vi.fn(async ({ producerId }: { producerId: string }) => ({
        consumerId: `cons-${producerId}`,
        producerId,
        peerId: producerId === 'ai-prod' ? 'ai-agent' : 'peer-2',
        kind: producerId === 'ai-prod' ? ('audio' as const) : ('video' as const),
        rtpParameters: {},
        appData: { source: producerId === 'ai-prod' ? ('ai-audio' as const) : ('webcam' as const) },
      })),
      resumeConsumer: vi.fn(async () => undefined),
      setPreferredLayers: vi.fn(async () => undefined),
    };

    const onRemoteTrack = vi.fn();
    const onRemoteTrackClosed = vi.fn();

    const client = new MediasoupClient(signaling as never, {
      deviceFactory: () => mockDevice as never,
      onRemoteTrack,
      onRemoteTrackClosed,
    });

    await client.init({ codecs: [] });
    expect(mockDevice.load).toHaveBeenCalledTimes(1);
    expect(signaling.createTransport).toHaveBeenCalledWith('send');
    expect(signaling.createTransport).toHaveBeenCalledWith('recv');

    const micTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;
    const camTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;

    await client.startMedia(micTrack, camTrack);

    // Opus FEC & 3-layer VP8 simulcast assertions (DTX disabled per VOICE-DETECTION-FIX-SPEC)
    expect(sendTransport.produce).toHaveBeenCalledWith(
      expect.objectContaining({
        track: micTrack,
        codecOptions: { opusDtx: false, opusFec: true },
        appData: { source: 'mic' },
      }),
    );
    expect(sendTransport.produce).toHaveBeenCalledWith(
      expect.objectContaining({
        track: camTrack,
        encodings: VP8_SIMULCAST_ENCODINGS,
        appData: { source: 'webcam' },
      }),
    );
    expect(VP8_SIMULCAST_ENCODINGS).toHaveLength(3);

    // Pause & resume mic
    await client.setMicMuted(true);
    expect(signaling.pauseProducer).toHaveBeenCalledWith('srv-p-1');
    await client.setMicMuted(false);
    expect(signaling.resumeProducer).toHaveBeenCalledWith('srv-p-1');

    // Replace mic track (e.g. device switch / GTCRN change)
    const newMicTrack = { id: 'mic-2', kind: 'audio', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;
    await client.replaceAudioTrack(newMicTrack);

    // Screen share start & stop
    const screenTrack = { id: 'scr-1', kind: 'video', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;
    await client.startScreenShare(screenTrack);
    expect(sendTransport.produce).toHaveBeenCalledWith(
      expect.objectContaining({
        track: screenTrack,
        appData: { source: 'screen' },
      }),
    );
    await client.stopScreenShare();
    expect(signaling.closeProducer).toHaveBeenCalledWith('srv-p-3');

    // Consume remote video and AI audio producer
    const remoteVideoProd: ProducerInfo = {
      producerId: 'rem-vid-1',
      peerId: 'peer-2',
      kind: 'video',
      appData: { source: 'webcam' },
    };
    const aiAudioProd: ProducerInfo = {
      producerId: 'ai-prod',
      peerId: 'ai-agent',
      kind: 'audio',
      appData: { source: 'ai-audio' },
    };

    await client.consumeProducer(remoteVideoProd);
    await client.consumeProducer(aiAudioProd);

    expect(signaling.resumeConsumer).toHaveBeenCalledWith('cons-rem-vid-1');
    expect(signaling.resumeConsumer).toHaveBeenCalledWith('cons-ai-prod');
    expect(onRemoteTrack).toHaveBeenCalledTimes(2);

    // Adaptive preferred layer downgrade/upgrade
    await client.setPreferredLayers('cons-rem-vid-1', 0, 1);
    expect(signaling.setPreferredLayers).toHaveBeenCalledWith('cons-rem-vid-1', 0, 1);

    client.removeRemoteProducer('rem-vid-1');
    expect(onRemoteTrackClosed).toHaveBeenCalledWith('rem-vid-1', 'peer-2', 'webcam');

    await client.dispose();
    expect(sendTransport.close).toHaveBeenCalled();
    expect(recvTransport.close).toHaveBeenCalled();
  });
});
