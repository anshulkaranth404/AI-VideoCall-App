import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockCreateDeepFilterNetAudioWorklet } = vi.hoisted(() => ({
  mockCreateDeepFilterNetAudioWorklet: vi.fn(),
}));

vi.mock('@workadventure/noise-suppression/deepfilternet', () => ({
  DEEPFILTERNET_SAMPLE_RATE: 48000,
  createDeepFilterNetAudioWorklet: mockCreateDeepFilterNetAudioWorklet,
}));

import { NoiseCanceller } from '../src/audio/NoiseCanceller';
import { JoinPage } from '../src/pages/JoinPage';
import { MediasoupClient } from '../src/webrtc/MediasoupClient';

describe('Voice Detection Fix (Frontend)', () => {
  const originalAudioContext = globalThis.AudioContext;

  afterEach(() => {
    vi.clearAllMocks();
    if (originalAudioContext) {
      globalThis.AudioContext = originalAudioContext;
    } else {
      delete (globalThis as { AudioContext?: unknown }).AudioContext;
    }
  });

  it('REQ-1: initializes DeepFilterNet3 with PauseGate disabled (pauseAttenuationDb=25) and postGain enabled', async () => {
    const outputStream = { getAudioTracks: () => [] } as unknown as MediaStream;
    const inputStream = { getAudioTracks: () => [] } as unknown as MediaStream;
    const sourceNode = { connect: vi.fn(), disconnect: vi.fn() };
    const destinationNode = { stream: outputStream };
    const workletNode = { connect: vi.fn(), disconnect: vi.fn() };

    class MockAudioContext {
      state = 'running';
      sampleRate = 48000;
      createMediaStreamSource = vi.fn(() => sourceNode);
      createMediaStreamDestination = vi.fn(() => destinationNode);
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    Object.defineProperty(MockAudioContext.prototype, 'audioWorklet', {
      value: {},
      configurable: true,
    });
    globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;

    mockCreateDeepFilterNetAudioWorklet.mockResolvedValue({
      node: workletNode,
      ready: Promise.resolve({ type: 'ready', frameSamples: 480 }),
      dispose: vi.fn(),
    });

    const canceller = new NoiseCanceller();
    await canceller.init(inputStream);

    expect(mockCreateDeepFilterNetAudioWorklet).toHaveBeenCalledTimes(1);
    expect(mockCreateDeepFilterNetAudioWorklet).toHaveBeenCalledWith(
      expect.any(MockAudioContext),
      expect.objectContaining({
        speechAttenuationDb: 25,
        pauseAttenuationDb: 25,
        postGain: true,
        bypassUntilReady: false,
      }),
    );
  });

  it('REQ-2: requests getUserMedia with echoCancellation=true and browser noiseSuppression/autoGainControl disabled', async () => {
    const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn() };
    const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn() };
    const stream = {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    const getUserMedia = vi.fn(async () => stream);
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => [
          { deviceId: 'mic-1', kind: 'audioinput', label: 'Mic 1', groupId: '1' },
        ]),
      },
    });

    render(
      <MemoryRouter initialEntries={['/room/test-room']}>
        <JoinPage
          roomId="test-room"
          dependencies={{
            createNoiseCanceller: () => ({
              init: vi.fn(async (s) => s),
              replaceInputStream: vi.fn((s) => s),
              getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
              getOutputStream: () => stream,
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
          }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    });
    expect(getUserMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
        },
      }),
    );
  });

  it('REQ-3: produces mic audio with opusDtx=false and opusFec=true for continuous speech onsets', async () => {
    const produce = vi.fn(async () => ({
      id: 'prod-1',
      kind: 'audio',
      paused: false,
      closed: false,
      pause: vi.fn(),
      resume: vi.fn(),
      close: vi.fn(),
    }));
    const mockTransport = { id: 't-1', closed: false, on: vi.fn(), produce, close: vi.fn() };
    const mockDevice = {
      rtpCapabilities: { codecs: [] },
      load: vi.fn(async () => undefined),
      createSendTransport: vi.fn(() => mockTransport),
      createRecvTransport: vi.fn(() => ({ id: 't-recv', closed: false, on: vi.fn(), close: vi.fn() })),
    };
    const signaling = {
      createTransport: vi.fn(async (dir: 'send' | 'recv') => ({
        id: `t-${dir}`,
        iceParameters: {},
        iceCandidates: [],
        dtlsParameters: {},
      })),
      connectTransport: vi.fn(async () => undefined),
      createProducer: vi.fn(async () => ({ producerId: 'prod-1' })),
    };

    const client = new MediasoupClient(signaling as never, {
      deviceFactory: () => mockDevice as never,
    });
    await client.init({ codecs: [] });

    const micTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;
    await client.startMedia(micTrack, null);

    expect(produce).toHaveBeenCalledWith(
      expect.objectContaining({
        track: micTrack,
        codecOptions: { opusDtx: false, opusFec: true },
      }),
    );
  });
});
