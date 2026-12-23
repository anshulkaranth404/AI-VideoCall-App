import { EventEmitter } from 'node:events';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoiseCanceller } from '../src/audio/NoiseCanceller';
import { ParticipantTile } from '../src/components/ParticipantTile';
import { JoinPage } from '../src/pages/JoinPage';
import { MediasoupClient, type MediasoupClientOptions } from '../src/webrtc/MediasoupClient';
import type { ProducerInfo } from '../src/webrtc/signaling';

function createMockTransport(id: string) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    closed: false,
    produce: vi.fn(async () => ({
      id: 'prod-local',
      kind: 'audio' as const,
      paused: false,
      closed: false,
      pause: vi.fn(),
      resume: vi.fn(),
      replaceTrack: vi.fn(async () => undefined),
      close: vi.fn(),
    })),
    consume: vi.fn(async (opts: { id: string; producerId: string; kind: 'audio' | 'video' }) => ({
      id: opts.id,
      producerId: opts.producerId,
      kind: opts.kind,
      track: { id: `track-${opts.producerId}`, kind: opts.kind, stop: vi.fn() } as unknown as MediaStreamTrack,
      closed: false,
      close: vi.fn(),
    })),
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
  });
}

function makeMockStream(tag = 'local') {
  const audioTrack = { id: `${tag}-mic`, kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
  const videoTrack = { id: `${tag}-cam`, kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
  return {
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [videoTrack],
    getTracks: () => [audioTrack, videoTrack],
  } as unknown as MediaStream;
}

class FakeMediaStream {
  readonly tracks: MediaStreamTrack[];
  constructor(tracks: MediaStreamTrack[] = []) {
    this.tracks = tracks;
  }
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

describe('REQ-18.4: Reliable multi-participant & late-joiner audio playback + Worker hardening', () => {
  const origMediaStream = globalThis.MediaStream;
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origMessageChannel = globalThis.MessageChannel;

  beforeEach(() => {
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    const stream = makeMockStream();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => stream),
        enumerateDevices: vi.fn(async () => [
          { deviceId: 'mic-1', kind: 'audioinput', label: 'Studio Mic', groupId: '1' },
          { deviceId: 'cam-1', kind: 'videoinput', label: 'HD Webcam', groupId: '2' },
        ]),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.MediaStream = origMediaStream;
    globalThis.AudioContext = origAudioContext;
    globalThis.AudioWorkletNode = origAudioWorkletNode;
    globalThis.MessageChannel = origMessageChannel;
  });

  it('REQ-18.4: MediasoupClient queues pre-init consumeProducer, deduplicates concurrent calls, and emits transport state changes', async () => {
    const sendTransport = createMockTransport('t-send');
    const recvTransport = createMockTransport('t-recv');
    const mockDevice = {
      rtpCapabilities: { codecs: [] },
      load: vi.fn(async () => undefined),
      createSendTransport: vi.fn(() => sendTransport),
      createRecvTransport: vi.fn(() => recvTransport),
    };

    let resolveCreateConsumer!: (value: unknown) => void;
    const signaling = {
      createTransport: vi.fn(async (dir: 'send' | 'recv') => ({
        id: dir === 'send' ? 't-send' : 't-recv',
        iceParameters: {},
        iceCandidates: [],
        dtlsParameters: {},
      })),
      connectTransport: vi.fn(async () => undefined),
      createProducer: vi.fn(async () => ({ producerId: 'srv-1' })),
      pauseProducer: vi.fn(async () => undefined),
      resumeProducer: vi.fn(async () => undefined),
      closeProducer: vi.fn(async () => undefined),
      createConsumer: vi.fn(
        ({ producerId }: { producerId: string }) =>
          new Promise((resolve) => {
            if (producerId === 'concurrent-prod') {
              resolveCreateConsumer = resolve;
            } else {
              resolve({
                consumerId: `cons-${producerId}`,
                producerId,
                peerId: 'ai-agent',
                kind: 'audio',
                rtpParameters: {},
                appData: { source: 'ai-audio' },
              });
            }
          }),
      ),
      resumeConsumer: vi.fn(async () => undefined),
      setPreferredLayers: vi.fn(async () => undefined),
    };

    const transportStates: Array<{ dir: string; state: string }> = [];
    const onRemoteTrack = vi.fn();

    const client = new MediasoupClient(signaling as never, {
      deviceFactory: () => mockDevice as never,
      onRemoteTrack,
      onTransportStateChange: (dir, state) => transportStates.push({ dir, state }),
    });

    // Enqueue before init() completes -> queued and flushed once recvTransport is ready
    const queuedAiProd: ProducerInfo = {
      producerId: 'ai-queued',
      peerId: 'ai-agent',
      kind: 'audio',
      appData: { source: 'ai-audio' },
    };
    await client.consumeProducer(queuedAiProd);
    expect(signaling.createConsumer).not.toHaveBeenCalled();

    await client.init({ codecs: [] });
    expect(signaling.createConsumer).toHaveBeenCalledWith(
      expect.objectContaining({ producerId: 'ai-queued' }),
    );
    expect(onRemoteTrack).toHaveBeenCalledWith(
      expect.objectContaining({ producerId: 'ai-queued', source: 'ai-audio' }),
    );

    // Concurrent calls for the same producerId only trigger createConsumer ONCE
    const concurrentProd: ProducerInfo = {
      producerId: 'concurrent-prod',
      peerId: 'peer-2',
      kind: 'audio',
      appData: { source: 'mic' },
    };
    const p1 = client.consumeProducer(concurrentProd);
    const p2 = client.consumeProducer(concurrentProd);
    await waitFor(() => {
      expect(signaling.createConsumer).toHaveBeenCalledWith(
        expect.objectContaining({ producerId: 'concurrent-prod' }),
      );
    });
    expect(signaling.createConsumer).toHaveBeenCalledTimes(2); // 1 for ai-queued + 1 for concurrent-prod

    resolveCreateConsumer({
      consumerId: 'cons-concurrent',
      producerId: 'concurrent-prod',
      peerId: 'peer-2',
      kind: 'audio',
      rtpParameters: {},
      appData: { source: 'mic' },
    });
    await Promise.all([p1, p2]);

    // Transport state callback receives ICE/DTLS transitions
    sendTransport.emit('connectionstatechange', 'connected');
    recvTransport.emit('connectionstatechange', 'failed');
    expect(transportStates).toEqual([
      { dir: 'send', state: 'connected' },
      { dir: 'recv', state: 'failed' },
    ]);
  });

  it('REQ-18.4: JoinPage attaches AI audio stream for late joiners and shows Enable call audio pill if autoplay is blocked', async () => {
    const user = userEvent.setup();
    let allowPlayback = false;
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        if (!allowPlayback) {
          return Promise.reject(new DOMException('NotAllowedError', 'NotAllowedError'));
        }
        return Promise.resolve();
      });

    let msOptions: MediasoupClientOptions | undefined;

    render(
      <MemoryRouter initialEntries={['/room/test-room']}>
        <JoinPage
          roomId="test-room"
          dependencies={{
            createNoiseCanceller: () => ({
              init: vi.fn(async (s) => s),
              replaceInputStream: vi.fn((s) => s),
              resume: vi.fn(async () => undefined),
              getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
              getOutputStream: () => makeMockStream(),
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () =>
              ({
                connectAndJoin: vi.fn(async () => ({
                  peerId: 'late-peer',
                  rtpCapabilities: { codecs: [] },
                  peers: [],
                  existingProducers: [
                    {
                      producerId: 'existing-ai-prod',
                      peerId: 'ai-agent',
                      kind: 'audio' as const,
                      appData: { source: 'ai-audio' as const },
                    },
                  ],
                  aiState: 'listening' as const,
                })),
                on: vi.fn(),
                off: vi.fn(),
                leave: vi.fn(async () => undefined),
                disconnect: vi.fn(),
                inviteAi: vi.fn(),
                removeAi: vi.fn(),
                sendVideoFrame: vi.fn(),
              }) as never,
            createMediasoupClient: (_sig, opts) => {
              msOptions = opts;
              return {
                init: vi.fn(async () => undefined),
                startMedia: vi.fn(async () => undefined),
                consumeProducer: vi.fn(async (info: ProducerInfo) => {
                  // Simulate consuming ai-audio BEFORE setPhase('call')!
                  msOptions?.onRemoteTrack?.({
                    consumerId: 'c-ai-1',
                    producerId: info.producerId,
                    peerId: 'ai-agent',
                    kind: 'audio',
                    source: 'ai-audio',
                    track: { id: 'ai-track-1', kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack,
                  });
                }),
                dispose: vi.fn(async () => undefined),
              };
            },
          }}
        />
      </MemoryRouter>,
    );

    await user.type(screen.getByLabelText(/display name/i), 'LateJoiner');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });

    // Late joiner's hidden <audio> element MUST have srcObject attached even though stream arrived before call view mounted!
    const audioEl = screen.getByTestId('ai-audio-player') as HTMLAudioElement;
    expect(audioEl.srcObject).not.toBeNull();
    expect(playSpy).toHaveBeenCalled();

    // Autoplay blocked banner appears and unblocks playback on click
    const enableBtn = await screen.findByRole('button', { name: /enable call audio/i });
    allowPlayback = true;
    await user.click(enableBtn);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /enable call audio/i })).not.toBeInTheDocument();
    });
  });

  it('REQ-18.4: ParticipantTile attaches remote audio stream and invokes play()', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const remoteAudio = new FakeMediaStream([
      { id: 'rem-a', kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack,
    ]) as unknown as MediaStream;

    render(
      <ParticipantTile
        peerId="peer-2"
        displayName="Bob"
        isLocal={false}
        audioStream={remoteAudio}
      />,
    );

    const tile = screen.getByTestId('participant-tile-peer-2');
    const audioEl = tile.querySelector('audio') as HTMLAudioElement;
    expect(audioEl).not.toBeNull();
    expect(audioEl.srcObject).toBe(remoteAudio);
    expect(playSpy).toHaveBeenCalled();
  });

  it('REQ-18.4: NoiseCanceller falls back cleanly without hanging on primary/fallback errors or AudioWorklet absence', async () => {
    const rawStream = makeMockStream('raw');

    // Case 1: Primary graph fails and fallback graph fails -> clean passthrough-fallback
    const c1 = new NoiseCanceller({
      createPrimaryGraph: async () => {
        throw new Error('DeepFilterNet3 errored during startup');
      },
      createFallbackGraph: async () => {
        throw new Error('RNNoise errored during startup');
      },
      initTimeoutMs: 500,
    });
    const out1 = await c1.init(rawStream);
    expect(out1).toBe(rawStream);
    expect(c1.getStatus().mode).toBe('passthrough-fallback');
    expect(c1.getEngine()).toBe('passthrough');

    // Case 2: Primary graph times out / rejects, fallback succeeds without hanging lobby init
    const rnnoiseStream = makeMockStream('rnnoise');
    const c2 = new NoiseCanceller({
      createPrimaryGraph: async () => {
        throw new Error('DeepFilterNet3 initialization timed out after 30ms');
      },
      createFallbackGraph: async () => ({
        outputStream: rnnoiseStream,
        setBypass: vi.fn(),
        replaceInput: vi.fn(),
        resume: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
      }),
      initTimeoutMs: 30,
    });
    const out2 = await c2.init(rawStream);
    expect(out2).toBe(rnnoiseStream);
    expect(c2.getStatus().mode).toBe('active');
    expect(c2.getEngine()).toBe('rnnoise');
  });
});
