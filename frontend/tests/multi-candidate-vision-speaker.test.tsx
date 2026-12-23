import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinPage } from '../src/pages/JoinPage';
import type { MediasoupClientOptions } from '../src/webrtc/MediasoupClient';
import type { ProducerInfo } from '../src/webrtc/signaling';

function makeTrackStream(tag: string) {
  const audioTrack = {
    id: `${tag}-mic`,
    kind: 'audio',
    enabled: true,
    stop: vi.fn(),
    readyState: 'live',
  } as unknown as MediaStreamTrack;
  const videoTrack = {
    id: `${tag}-cam`,
    kind: 'video',
    enabled: true,
    stop: vi.fn(),
    readyState: 'live',
  } as unknown as MediaStreamTrack;

  return {
    audioTrack,
    videoTrack,
    stream: {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream,
  };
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

describe('REQ-4: Pre-join camera/mic-off sync, device-switch preservation & remote pause/resume sync', () => {
  const origMediaStream = globalThis.MediaStream;
  let streamSeq = 0;
  let capturedStreams: Array<ReturnType<typeof makeTrackStream>> = [];

  beforeEach(() => {
    streamSeq = 0;
    capturedStreams = [];
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => {
          const entry = makeTrackStream(`stream-${++streamSeq}`);
          capturedStreams.push(entry);
          return entry.stream;
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: 'mic-1', kind: 'audioinput', label: 'Studio Mic', groupId: '1' },
          { deviceId: 'cam-1', kind: 'videoinput', label: 'Front Cam', groupId: '2' },
          { deviceId: 'cam-2', kind: 'videoinput', label: 'External Cam', groupId: '2' },
        ]),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.MediaStream = origMediaStream;
  });

  it('REQ-4: preserves disabled camera/mic across device switches and pauses producers immediately on Enter Call', async () => {
    const user = userEvent.setup();
    const callOrder: string[] = [];
    const setCamMuted = vi.fn(async (muted: boolean) => {
      callOrder.push(`setCamMuted:${muted}`);
    });
    const setMicMuted = vi.fn(async (muted: boolean) => {
      callOrder.push(`setMicMuted:${muted}`);
    });
    const startMedia = vi.fn(async () => {
      callOrder.push('startMedia');
    });
    const sendVideoFrame = vi.fn();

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
              getOutputStream: () => capturedStreams[0]?.stream ?? null,
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () =>
              ({
                connectAndJoin: vi.fn(async () => ({
                  peerId: 'local-1',
                  rtpCapabilities: { codecs: [] },
                  peers: [],
                  existingProducers: [],
                  aiState: 'listening' as const,
                })),
                on: vi.fn(),
                off: vi.fn(),
                leave: vi.fn(async () => undefined),
                disconnect: vi.fn(),
                inviteAi: vi.fn(),
                removeAi: vi.fn(),
                sendVideoFrame,
              }) as never,
            createMediasoupClient: () =>
              ({
                init: vi.fn(async () => undefined),
                startMedia,
                setCamMuted,
                setMicMuted,
                replaceAudioTrack: vi.fn(async () => undefined),
                replaceVideoTrack: vi.fn(async () => undefined),
                dispose: vi.fn(async () => undefined),
              }) as never,
          }}
        />
      </MemoryRouter>,
    );

    expect(await screen.findByText('External Cam')).toBeInTheDocument();

    // Disable both mic and camera in pre-join lobby
    await user.click(screen.getByRole('button', { name: /mute microphone/i }));
    await user.click(screen.getByRole('button', { name: /disable camera/i }));
    expect(capturedStreams[0].audioTrack.enabled).toBe(false);
    expect(capturedStreams[0].videoTrack.enabled).toBe(false);

    // Switch camera device while camera is disabled -> newly acquired stream MUST remain disabled
    await user.selectOptions(screen.getByRole('combobox', { name: /camera/i }), 'cam-2');
    await waitFor(() => {
      expect(capturedStreams.length).toBeGreaterThanOrEqual(2);
    });
    expect(capturedStreams[1].videoTrack.enabled).toBe(false);
    expect(capturedStreams[1].audioTrack.enabled).toBe(false);

    // Join call -> startMedia followed immediately by setCamMuted(true) and setMicMuted(true)
    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });

    expect(setCamMuted).toHaveBeenCalledWith(true);
    expect(setMicMuted).toHaveBeenCalledWith(true);
    expect(callOrder.indexOf('setCamMuted:true')).toBeGreaterThan(callOrder.indexOf('startMedia'));
    expect(callOrder.indexOf('setMicMuted:true')).toBeGreaterThan(callOrder.indexOf('startMedia'));
    expect(sendVideoFrame).not.toHaveBeenCalled();
  });

  it('REQ-4: respects existingProducers[].paused and syncs remote camera/mic UI on producer:paused and producer:resumed', async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(payload: unknown) => void>>();
    let msOptions: MediasoupClientOptions | undefined;

    const existingProducers: Array<ProducerInfo & { paused?: boolean }> = [
      {
        producerId: 'rem-cam-1',
        peerId: 'peer-bob',
        kind: 'video',
        appData: { source: 'webcam' },
        paused: true,
      },
      {
        producerId: 'rem-mic-1',
        peerId: 'peer-bob',
        kind: 'audio',
        appData: { source: 'mic' },
        paused: false,
      },
    ];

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
              getOutputStream: () => capturedStreams[0]?.stream ?? null,
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () =>
              ({
                connectAndJoin: vi.fn(async () => ({
                  peerId: 'peer-alice',
                  rtpCapabilities: { codecs: [] },
                  peers: [{ peerId: 'peer-bob', displayName: 'Bob' }],
                  existingProducers,
                  aiState: 'absent' as const,
                })),
                on: vi.fn((event: string, cb: (payload: unknown) => void) => {
                  const list = handlers.get(event) ?? [];
                  list.push(cb);
                  handlers.set(event, list);
                }),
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
                  msOptions?.onRemoteTrack?.({
                    consumerId: `cons-${info.producerId}`,
                    producerId: info.producerId,
                    peerId: info.peerId,
                    kind: info.kind,
                    source: info.appData.source,
                    track: {
                      id: `track-${info.producerId}`,
                      kind: info.kind,
                      stop: vi.fn(),
                    } as unknown as MediaStreamTrack,
                  });
                }),
                dispose: vi.fn(async () => undefined),
              };
            },
          }}
        />
      </MemoryRouter>,
    );

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('participant-tile-peer-bob')).toBeInTheDocument();
    });

    const bobTile = screen.getByTestId('participant-tile-peer-bob');
    // Bob's webcam started paused -> MUST show avatar (no <video>) and unmuted audio
    expect(bobTile.querySelector('video')).toBeNull();
    expect(bobTile.querySelector('svg.lucide-mic-off')).toBeNull();

    // Emit producer:resumed for Bob's webcam -> <video> renders!
    for (const cb of handlers.get('producer:resumed') ?? []) {
      cb({ producerId: 'rem-cam-1', peerId: 'peer-bob' });
    }
    await waitFor(() => {
      expect(bobTile.querySelector('video')).not.toBeNull();
    });

    // Emit producer:paused for Bob's webcam and mic -> <video> disappears, MicOff renders!
    for (const cb of handlers.get('producer:paused') ?? []) {
      cb({ producerId: 'rem-cam-1', peerId: 'peer-bob' });
      cb({ producerId: 'rem-mic-1', peerId: 'peer-bob' });
    }
    await waitFor(() => {
      expect(bobTile.querySelector('video')).toBeNull();
      expect(bobTile.querySelector('svg.lucide-mic-off')).not.toBeNull();
    });
  });
});
