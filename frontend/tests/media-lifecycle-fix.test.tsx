import { EventEmitter } from 'node:events';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParticipantTile } from '../src/components/ParticipantTile';
import { JoinPage } from '../src/pages/JoinPage';
import { MediasoupClient } from '../src/webrtc/MediasoupClient';

describe('Media Lifecycle Fix (Camera & Voice Persistence)', () => {
  it('REQ-1: re-attaches videoStream to video element srcObject when isCameraOff toggles true -> false', () => {
    const stream = {
      id: 'local-cam-stream',
      getTracks: () => [],
      getVideoTracks: () => [],
      getAudioTracks: () => [],
    } as unknown as MediaStream;

    const { container, rerender } = render(
      <ParticipantTile
        peerId="local"
        displayName="Anshul"
        isLocal={true}
        isCameraOff={false}
        videoStream={stream}
      />,
    );

    const initialVideo = container.querySelector('video');
    expect(initialVideo).not.toBeNull();
    expect(initialVideo?.srcObject).toBe(stream);

    // Camera off: <video> unmounts
    rerender(
      <ParticipantTile
        peerId="local"
        displayName="Anshul"
        isLocal={true}
        isCameraOff={true}
        videoStream={stream}
      />,
    );
    expect(container.querySelector('video')).toBeNull();

    // Camera back on with same MediaStream reference: new <video> must have srcObject attached
    rerender(
      <ParticipantTile
        peerId="local"
        displayName="Anshul"
        isLocal={true}
        isCameraOff={false}
        videoStream={stream}
      />,
    );

    const remountedVideo = container.querySelector('video');
    expect(remountedVideo).not.toBeNull();
    expect(remountedVideo?.srcObject).toBe(stream);
  });

  it('REQ-2: MediasoupClient passes stopTracks: false to produce() so dispose() does not stop caller tracks', async () => {
    const sendEmitter = new EventEmitter();
    const recvEmitter = new EventEmitter();

    let prodSeq = 0;
    const produceCalls: Array<Record<string, unknown>> = [];

    const sendTransport = Object.assign(sendEmitter, {
      id: 't-send',
      closed: false,
      produce: vi.fn(async (opts: Record<string, unknown>) => {
        produceCalls.push(opts);
        const track = opts.track as MediaStreamTrack;
        // Simulate mediasoup-client default: stopTracks defaults to true if omitted
        const stopTracks = opts.stopTracks !== undefined ? Boolean(opts.stopTracks) : true;
        return {
          id: `prod-${++prodSeq}`,
          kind: track.kind,
          paused: false,
          closed: false,
          appData: opts.appData,
          pause: vi.fn(),
          resume: vi.fn(),
          replaceTrack: vi.fn(async () => undefined),
          close: vi.fn(function (this: { closed: boolean }) {
            this.closed = true;
            if (stopTracks) {
              track.stop();
            }
          }),
        };
      }),
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
    });

    const recvTransport = Object.assign(recvEmitter, {
      id: 't-recv',
      closed: false,
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
    });

    const mockDevice = {
      rtpCapabilities: { codecs: [] },
      load: vi.fn(async () => undefined),
      createSendTransport: vi.fn(() => sendTransport),
      createRecvTransport: vi.fn(() => recvTransport),
    };

    const signaling = {
      createTransport: vi.fn(async (direction: 'send' | 'recv') => ({
        id: direction === 'send' ? 't-send' : 't-recv',
        iceParameters: {},
        iceCandidates: [],
        dtlsParameters: {},
      })),
      connectTransport: vi.fn(async () => undefined),
      createProducer: vi.fn(async () => ({ producerId: 'srv-p' })),
      pauseProducer: vi.fn(async () => undefined),
      resumeProducer: vi.fn(async () => undefined),
      closeProducer: vi.fn(async () => undefined),
    };

    const client = new MediasoupClient(signaling as never, {
      deviceFactory: () => mockDevice as never,
    });
    await client.init({ codecs: [] });

    const audioTrack = { id: 'mic-1', kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack;
    const videoTrack = { id: 'cam-1', kind: 'video', stop: vi.fn() } as unknown as MediaStreamTrack;
    const screenTrack = { id: 'scr-1', kind: 'video', stop: vi.fn() } as unknown as MediaStreamTrack;

    await client.startMedia(audioTrack, videoTrack);
    await client.startScreenShare(screenTrack);

    expect(produceCalls).toHaveLength(3);
    for (const call of produceCalls) {
      expect(call.stopTracks).toBe(false);
    }

    await client.dispose();
    expect(audioTrack.stop).not.toHaveBeenCalled();
    expect(videoTrack.stop).not.toHaveBeenCalled();
    expect(screenTrack.stop).not.toHaveBeenCalled();
  });

  describe('REQ-3: JoinPage lobby preview and rejoin continuity', () => {
    const origMediaDevices = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');

    afterEach(() => {
      vi.restoreAllMocks();
      if (origMediaDevices) {
        Object.defineProperty(globalThis.navigator, 'mediaDevices', origMediaDevices);
      }
    });

    it('REQ-1 & REQ-3: keeps camera & voice tracks live across camera toggle, leave call, and rejoin', async () => {
      const user = userEvent.setup();
      const audioTrack = {
        id: 'mic-live',
        kind: 'audio',
        enabled: true,
        readyState: 'live',
        stop: vi.fn(function (this: { readyState: string }) {
          this.readyState = 'ended';
        }),
      } as unknown as MediaStreamTrack;
      const videoTrack = {
        id: 'cam-live',
        kind: 'video',
        enabled: true,
        readyState: 'live',
        stop: vi.fn(function (this: { readyState: string }) {
          this.readyState = 'ended';
        }),
      } as unknown as MediaStreamTrack;

      const localStream = {
        id: 'local-stream-1',
        getAudioTracks: () => [audioTrack],
        getVideoTracks: () => [videoTrack],
        getTracks: () => [audioTrack, videoTrack],
      } as unknown as MediaStream;

      Object.defineProperty(globalThis.navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: vi.fn(async () => localStream),
          enumerateDevices: vi.fn(async () => [
            { deviceId: 'mic-1', kind: 'audioinput', label: 'Mic', groupId: '1' },
            { deviceId: 'cam-1', kind: 'videoinput', label: 'Cam', groupId: '2' },
          ]),
        },
      });

      const sendTransport = Object.assign(new EventEmitter(), {
        id: 't-send',
        closed: false,
        produce: vi.fn(async (opts: Record<string, unknown>) => {
          const track = opts.track as MediaStreamTrack;
          const stopTracks = opts.stopTracks !== undefined ? Boolean(opts.stopTracks) : true;
          return {
            id: `prod-${track.id}`,
            kind: track.kind,
            paused: false,
            closed: false,
            appData: opts.appData,
            pause: vi.fn(),
            resume: vi.fn(),
            replaceTrack: vi.fn(async () => undefined),
            close: vi.fn(function (this: { closed: boolean }) {
              this.closed = true;
              if (stopTracks) track.stop();
            }),
          };
        }),
        close: vi.fn(),
      });

      const recvTransport = Object.assign(new EventEmitter(), {
        id: 't-recv',
        closed: false,
        close: vi.fn(),
      });

      const mockDevice = {
        rtpCapabilities: { codecs: [] },
        load: vi.fn(async () => undefined),
        createSendTransport: vi.fn(() => sendTransport),
        createRecvTransport: vi.fn(() => recvTransport),
      };

      const startMediaCalls: Array<{ audio: MediaStreamTrack | null; video: MediaStreamTrack | null }> = [];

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
                getOutputStream: () => localStream,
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
                  createTransport: vi.fn(async (dir: 'send' | 'recv') => ({
                    id: dir === 'send' ? 't-send' : 't-recv',
                    iceParameters: {},
                    iceCandidates: [],
                    dtlsParameters: {},
                  })),
                  connectTransport: vi.fn(async () => undefined),
                  createProducer: vi.fn(async () => ({ producerId: 'srv-p' })),
                  pauseProducer: vi.fn(async () => undefined),
                  resumeProducer: vi.fn(async () => undefined),
                  closeProducer: vi.fn(async () => undefined),
                  sendVideoFrame: vi.fn(),
                  leave: vi.fn(async () => undefined),
                  disconnect: vi.fn(),
                }) as never,
              createMediasoupClient: (signaling, opts) => {
                const realClient = new MediasoupClient(signaling as never, {
                  ...opts,
                  deviceFactory: () => mockDevice as never,
                });
                const origStartMedia = realClient.startMedia.bind(realClient);
                realClient.startMedia = async (a, v) => {
                  startMediaCalls.push({ audio: a, video: v });
                  return origStartMedia(a, v);
                };
                return realClient;
              },
            }}
          />
        </MemoryRouter>,
      );

      // Enter name & join call
      await user.type(screen.getByLabelText(/display name/i), 'Anshul');
      await user.click(screen.getByRole('button', { name: /enter call/i }));

      await waitFor(() => {
        expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
      });

      // Toggle camera off, then back on -> local tile video must re-attach srcObject
      await user.click(screen.getByRole('button', { name: /disable camera/i }));
      expect(screen.getByTestId('participant-tile-local-1').querySelector('video')).toBeNull();

      await user.click(screen.getByRole('button', { name: /enable camera/i }));
      const tileVideo = screen.getByTestId('participant-tile-local-1').querySelector('video');
      expect(tileVideo).not.toBeNull();
      expect(tileVideo?.srcObject).toBe(localStream);

      // Leave call -> return to lobby, tracks must still be live and preview video attached
      await user.click(screen.getByRole('button', { name: /leave call/i }));
      await waitFor(() => {
        expect(screen.getByTestId('prejoin-lobby')).toBeInTheDocument();
      });

      expect(audioTrack.readyState).toBe('live');
      expect(videoTrack.readyState).toBe('live');
      expect((screen.getByTestId('preview-video') as HTMLVideoElement).srcObject).toBe(localStream);

      // Rejoin call -> startMedia receives live audio & video tracks
      await user.click(screen.getByRole('button', { name: /enter call/i }));
      await waitFor(() => {
        expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
      });

      expect(startMediaCalls).toHaveLength(2);
      expect(startMediaCalls[1].audio?.readyState).toBe('live');
      expect(startMediaCalls[1].video?.readyState).toBe('live');
    });
  });
});
