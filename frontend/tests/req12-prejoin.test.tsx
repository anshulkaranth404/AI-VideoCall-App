import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinPage } from '../src/pages/JoinPage';
import type { NoiseCancellerStatus } from '../src/audio/NoiseCanceller';

function makeMockStream() {
  const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
  const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
  return {
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [videoTrack],
    getTracks: () => [audioTrack, videoTrack],
  } as unknown as MediaStream;
}

describe('REQ-12: Pre-join lobby on /join & in-place transition to active call', () => {
  beforeEach(() => {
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

  it('REQ-4 / REQ-12: renders preview, mic meter, device selectors, always-on noise cancellation indicator without toggle, and validates name', async () => {
    const user = userEvent.setup();
    const initMock = vi.fn(async (s: MediaStream) => s);
    const mockStatus: NoiseCancellerStatus = {
      mode: 'passthrough-fallback',
      enabled: false,
      fallbackReason: 'Missing gtcrn.onnx',
    };

    render(
      <MemoryRouter initialEntries={['/room/test-room']}>
        <JoinPage
          roomId="test-room"
          dependencies={{
            createNoiseCanceller: () => ({
              init: initMock,
              replaceInputStream: vi.fn((s) => s),
              getStatus: () => mockStatus,
              getOutputStream: () => makeMockStream(),
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({
              start: vi.fn(),
              stop: vi.fn(),
            }),
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('prejoin-lobby')).toBeInTheDocument();
    expect(screen.getByTestId('preview-video')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /microphone/i })).toBeInTheDocument();
    expect(await screen.findByText('Studio Mic')).toBeInTheDocument();
    expect(screen.getByText('HD Webcam')).toBeInTheDocument();

    expect(initMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /gtcrn|noise/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('noise-cancellation-status')).not.toBeInTheDocument();
    expect(screen.queryByText(/background noise cancellation/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/always on/i)).not.toBeInTheDocument();

    const enterBtn = screen.getByRole('button', { name: /enter call/i });
    expect(enterBtn).toBeDisabled();

    const nameInput = screen.getByLabelText(/display name/i);
    await user.type(nameInput, '   ');
    expect(enterBtn).toBeDisabled();

    await user.clear(nameInput);
    await user.type(nameInput, 'a'.repeat(41));
    expect(enterBtn).toBeDisabled();

    await user.clear(nameInput);
    await user.type(nameInput, 'Anshul');
    expect(enterBtn).toBeEnabled();
  });

  it('REQ-12: joins room and transitions in-place to active call view on Enter Call', async () => {
    const user = userEvent.setup();
    const connectAndJoin = vi.fn(async () => ({
      peerId: 'peer-1',
      rtpCapabilities: { codecs: [] },
      peers: [],
      existingProducers: [],
      aiState: 'absent' as const,
    }));
    const resumeMock = vi.fn(async () => undefined);
    const startMedia = vi.fn(async () => undefined);

    render(
      <MemoryRouter initialEntries={['/room/test-room']}>
        <JoinPage
          roomId="test-room"
          dependencies={{
            createNoiseCanceller: () => ({
              init: vi.fn(async (s) => s),
              replaceInputStream: vi.fn((s) => s),
              resume: resumeMock,
              getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
              getOutputStream: () => makeMockStream(),
              dispose: vi.fn(async () => undefined),
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () =>
              ({
                connectAndJoin,
                on: vi.fn(),
                off: vi.fn(),
                leave: vi.fn(async () => undefined),
                disconnect: vi.fn(),
                inviteAi: vi.fn(),
                removeAi: vi.fn(),
                sendVideoFrame: vi.fn(),
              }) as never,
            createMediasoupClient: () =>
              ({
                init: vi.fn(async () => undefined),
                startMedia,
                dispose: vi.fn(async () => undefined),
              }) as never,
          }}
        />
      </MemoryRouter>,
    );

    const nameInput = screen.getByLabelText(/display name/i);
    await user.type(nameInput, 'Anshul');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(resumeMock).toHaveBeenCalledTimes(1);
      expect(connectAndJoin).toHaveBeenCalledWith('Anshul', expect.any(String), 'test-room');
      expect(startMedia).toHaveBeenCalled();
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('prejoin-lobby')).not.toBeInTheDocument();
  });
});
