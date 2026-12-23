import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JoinPage } from '../src/pages/JoinPage';
import { VideoGrid } from '../src/components/VideoGrid';
import { MediasoupClient, type MediasoupClientOptions } from '../src/webrtc/MediasoupClient';
import type { SignalingClient } from '../src/webrtc/signaling';

function makeTrack(kind: 'audio' | 'video', id: string): MediaStreamTrack {
  return {
    id,
    kind,
    enabled: true,
    stop: vi.fn(),
    readyState: 'live',
  } as unknown as MediaStreamTrack;
}

describe('Multi-User Interview Handling (Frontend)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('REQ-1: MediasoupClient.startMedia passes paused=true to createProducer when initialMuted is set', async () => {
    const createProducer = vi.fn(async () => ({ producerId: `prod-${createProducer.mock.calls.length + 1}` }));
    const signaling = {
      createTransport: vi.fn(async (direction: 'send' | 'recv') => ({
        id: `tr-${direction}`,
        iceParameters: {},
        iceCandidates: [],
        dtlsParameters: {},
      })),
      connectTransport: vi.fn(async () => undefined),
      createProducer,
    } as unknown as SignalingClient;

    const producedLocalProducers: Array<{ paused: boolean; pause: ReturnType<typeof vi.fn> }> = [];
    const fakeDevice = {
      load: vi.fn(async () => undefined),
      rtpCapabilities: { codecs: [] },
      createSendTransport: vi.fn(() => {
        const listeners: Record<string, (...args: unknown[]) => void> = {};
        return {
          id: 'tr-send',
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            listeners[ev] = fn;
          },
          produce: vi.fn(async (opts: { kind: 'audio' | 'video'; appData: { source: 'mic' | 'webcam' } }) => {
            let prodId = '';
            await new Promise<void>((resolve, reject) => {
              listeners.produce(
                { kind: opts.kind, rtpParameters: {}, appData: opts.appData },
                ({ id }: { id: string }) => {
                  prodId = id;
                  resolve();
                },
                reject,
              );
            });
            const localProd = {
              id: prodId,
              paused: false,
              pause: vi.fn(() => {
                localProd.paused = true;
              }),
              resume: vi.fn(() => {
                localProd.paused = false;
              }),
            };
            producedLocalProducers.push(localProd);
            return localProd;
          }),
        };
      }),
      createRecvTransport: vi.fn(() => ({
        id: 'tr-recv',
        on: vi.fn(),
      })),
    };

    const client = new MediasoupClient(signaling, {
      deviceFactory: () => fakeDevice as never,
    });
    await client.init({ codecs: [] });

    await client.startMedia(makeTrack('audio', 'a1'), makeTrack('video', 'v1'), {
      micMuted: true,
      camMuted: true,
    });

    expect(createProducer).toHaveBeenCalledTimes(2);
    expect(createProducer).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ appData: { source: 'mic' }, paused: true }),
    );
    expect(createProducer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ appData: { source: 'webcam' }, paused: true }),
    );
    expect(producedLocalProducers[0].paused).toBe(true);
    expect(producedLocalProducers[1].paused).toBe(true);
  });

  it('REQ-2: surfaces blocked remote participant audio autoplay and retries playback on Enable call audio click', async () => {
    const user = userEvent.setup();
    const audioTrack = makeTrack('audio', 'local-a');
    const videoTrack = makeTrack('video', 'local-v');
    const fakeStream = {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    const origMediaStream = globalThis.MediaStream;
    globalThis.MediaStream = class {
      constructor(public tracks: MediaStreamTrack[] = []) {}
      getTracks() { return this.tracks; }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
    } as unknown as typeof MediaStream;

    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => fakeStream),
        enumerateDevices: vi.fn(async () => []),
      },
    });

    let allowPlay = false;
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => {
      if (!allowPlay) {
        return Promise.reject(new Error('NotAllowedError'));
      }
      return Promise.resolve();
    });

    let capturedOptions: MediasoupClientOptions | null = null;
    try {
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
                getOutputStream: () => fakeStream,
                dispose: vi.fn(async () => undefined),
              }),
              createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
              createSignalingClient: () =>
                ({
                  connectAndJoin: vi.fn(async () => ({
                    peerId: 'local-1',
                    rtpCapabilities: { codecs: [] },
                    peers: [{ peerId: 'peer-2', displayName: 'Bob' }],
                    existingProducers: [
                      {
                        producerId: 'prod-bob-mic',
                        peerId: 'peer-2',
                        kind: 'audio',
                        appData: { source: 'mic' },
                        paused: false,
                      },
                    ],
                    aiState: 'absent' as const,
                  })),
                  on: vi.fn(),
                  off: vi.fn(),
                  leave: vi.fn(async () => undefined),
                  disconnect: vi.fn(),
                }) as never,
              createMediasoupClient: (_sig, opts) => {
                capturedOptions = opts;
                return {
                  init: vi.fn(async () => undefined),
                  startMedia: vi.fn(async () => undefined),
                  consumeProducer: vi.fn(async () => {
                    opts.onRemoteTrack?.({
                      consumerId: 'cons-1',
                      producerId: 'prod-bob-mic',
                      peerId: 'peer-2',
                      kind: 'audio',
                      source: 'mic',
                      track: makeTrack('audio', 'bob-a'),
                    });
                  }),
                  dispose: vi.fn(async () => undefined),
                } as never;
              },
            }}
          />
        </MemoryRouter>,
      );

      await user.type(screen.getByLabelText(/display name/i), 'Alice');
      await user.click(screen.getByRole('button', { name: /enter call/i }));

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /enable call audio/i })).toBeInTheDocument();
      });
      expect(capturedOptions).not.toBeNull();

      allowPlay = true;
      await user.click(screen.getByRole('button', { name: /enable call audio/i }));

      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /enable call audio/i })).not.toBeInTheDocument();
      });
      expect(playSpy).toHaveBeenCalled();
    } finally {
      globalThis.MediaStream = origMediaStream;
    }
  });

  it('REQ-3: VideoGrid renders presenter switcher when multiple screen shares are active', async () => {
    const user = userEvent.setup();
    render(
      <VideoGrid
        participants={[
          { peerId: 'p1', displayName: 'Alice', isLocal: true },
          { peerId: 'p2', displayName: 'Bob', isLocal: false },
        ]}
        activeSpeakerId={null}
        aiState="absent"
        screenShares={[
          { peerId: 'p1', displayName: 'Alice', stream: null },
          { peerId: 'p2', displayName: 'Bob', stream: null },
        ]}
      />,
    );

    expect(screen.getByText('Alice is presenting')).toBeInTheDocument();
    const bobBtn = screen.getByRole('button', { name: /switch screen share to bob/i });
    await user.click(bobBtn);
    expect(screen.getByText('Bob is presenting')).toBeInTheDocument();
  });

  it('REQ-4: disambiguates duplicate display names across participants in JoinPage', async () => {
    const user = userEvent.setup();
    const audioTrack = makeTrack('audio', 'local-a');
    const videoTrack = makeTrack('video', 'local-v');
    const fakeStream = {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => fakeStream),
        enumerateDevices: vi.fn(async () => []),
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
              resume: vi.fn(async () => undefined),
              getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
              getOutputStream: () => fakeStream,
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () =>
              ({
                connectAndJoin: vi.fn(async () => ({
                  peerId: 'local-1',
                  rtpCapabilities: { codecs: [] },
                  peers: [{ peerId: 'peer-2', displayName: 'Alex' }],
                  existingProducers: [],
                  aiState: 'absent' as const,
                })),
                on: vi.fn(),
                off: vi.fn(),
                leave: vi.fn(async () => undefined),
                disconnect: vi.fn(),
              }) as never,
            createMediasoupClient: () =>
              ({
                init: vi.fn(async () => undefined),
                startMedia: vi.fn(async () => undefined),
                dispose: vi.fn(async () => undefined),
              }) as never,
          }}
        />
      </MemoryRouter>,
    );

    await user.type(screen.getByLabelText(/display name/i), 'Alex');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('participant-tile-peer-2')).toHaveTextContent('Alex (2)');
    });
    expect(screen.getByTestId('participant-tile-local-1')).toHaveTextContent('Alex (You)');
  });

  it('REQ-6: session:artifact increments workspaceBadgeCount when workspace is closed instead of force-opening it', async () => {
    const user = userEvent.setup();
    const audioTrack = makeTrack('audio', 'local-a');
    const videoTrack = makeTrack('video', 'local-v');
    const fakeStream = {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => fakeStream),
        enumerateDevices: vi.fn(async () => []),
      },
    });

    const handlers: Record<string, (payload: unknown) => void> = {};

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
              getOutputStream: () => fakeStream,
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
                  aiState: 'absent' as const,
                })),
                on: vi.fn((ev: string, fn: (payload: unknown) => void) => {
                  handlers[ev] = fn;
                }),
                off: vi.fn(),
                leave: vi.fn(async () => undefined),
                disconnect: vi.fn(),
              }) as never,
            createMediasoupClient: () =>
              ({
                init: vi.fn(async () => undefined),
                startMedia: vi.fn(async () => undefined),
                dispose: vi.fn(async () => undefined),
              }) as never,
          }}
        />
      </MemoryRouter>,
    );

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toBeInTheDocument();
    });

    handlers['session:artifact']?.({
      artifact: {
        id: 'art-1',
        kind: 'note',
        title: 'Summary',
        sourceTool: 'present_artifact',
        createdAt: Date.now(),
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
    });
    expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();
  });

  it('REQ-7 & REQ-8: JoinPage displays room status in pre-join lobby and passes persistent clientId on join', async () => {
    const user = userEvent.setup();
    const audioTrack = makeTrack('audio', 'local-a');
    const videoTrack = makeTrack('video', 'local-v');
    const fakeStream = {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => fakeStream),
        enumerateDevices: vi.fn(async () => []),
      },
    });

    const fetchRoomStatus = vi.fn(async () => ({
      participantCount: 2,
      participants: [
        { peerId: 'p1', displayName: 'Bob' },
        { peerId: 'p2', displayName: 'Carol' },
      ],
      aiState: 'listening' as const,
      maxParticipants: 8,
    }));
    const connectAndJoin = vi.fn(async () => ({
      peerId: 'local-1',
      rtpCapabilities: { codecs: [] },
      peers: [],
      existingProducers: [],
      aiState: 'listening' as const,
    }));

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
              getOutputStream: () => fakeStream,
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () =>
              ({
                fetchRoomStatus,
                connectAndJoin,
                on: vi.fn(),
                off: vi.fn(),
                leave: vi.fn(async () => undefined),
                disconnect: vi.fn(),
              }) as never,
            createMediasoupClient: () =>
              ({
                init: vi.fn(async () => undefined),
                startMedia: vi.fn(async () => undefined),
                dispose: vi.fn(async () => undefined),
              }) as never,
          }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('lobby-room-status')).toHaveTextContent('2 participants in call');
    });
    expect(screen.getByTestId('lobby-room-status')).toHaveTextContent('AI active');

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(connectAndJoin).toHaveBeenCalledWith('Alice', expect.any(String), 'test-room');
    });
  });

  it('REQ-10: VideoGrid paginates when totalTiles exceeds 6', async () => {
    const user = userEvent.setup();
    const participants = Array.from({ length: 8 }, (_, idx) => ({
      peerId: `p-${idx + 1}`,
      displayName: `User ${idx + 1}`,
      isLocal: idx === 0,
    }));

    render(<VideoGrid participants={participants} activeSpeakerId="p-7" aiState="absent" />);

    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 1 of 2');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(6);

    await user.click(screen.getByRole('button', { name: /next page/i }));

    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 2 of 2');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(2);
  });
});
