import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AiAgentTile } from '../src/components/AiAgentTile';
import { ControlDock } from '../src/components/ControlDock';
import { VideoGrid } from '../src/components/VideoGrid';
import { JoinPage } from '../src/pages/JoinPage';
import { SignalingClient } from '../src/webrtc/signaling';

describe('REQ-1: AiAgentTile Standby Button & Visual State', () => {
  it('REQ-1: renders standby toggle button, calls onToggleStandby on click, and shows standby visual state', async () => {
    const user = userEvent.setup();
    const onToggleStandby = vi.fn();

    const { rerender } = render(
      <AiAgentTile aiState="listening" onToggleStandby={onToggleStandby} />,
    );

    const standbyBtn = screen.getByTestId('ai-standby-toggle');
    expect(standbyBtn).toHaveAttribute('aria-pressed', 'false');
    expect(standbyBtn).toBeEnabled();

    await user.click(standbyBtn);
    expect(onToggleStandby).toHaveBeenCalledTimes(1);

    rerender(<AiAgentTile aiState="connecting" onToggleStandby={onToggleStandby} />);
    expect(screen.getByTestId('ai-standby-toggle')).toBeDisabled();

    rerender(<AiAgentTile aiState="standby" onToggleStandby={onToggleStandby} />);
    expect(screen.getByTestId('ai-agent-tile')).toBeInTheDocument();
    expect(screen.getByTestId('ai-standby-toggle')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('ai-standby-badge')).toHaveTextContent(/standby/i);
    expect(screen.getByTestId('ai-equalizer').querySelectorAll('.animate-eq-bar')).toHaveLength(0);
  });

  it('REQ-2: VideoGrid forwards onToggleStandby, ControlDock treats standby as AI present, and SignalingClient exposes setAiStandby', async () => {
    const user = userEvent.setup();
    const onToggleStandby = vi.fn();
    const onToggleAiAgent = vi.fn();

    render(
      <>
        <VideoGrid
          participants={[{ peerId: 'local', displayName: 'Anshul', isLocal: true }]}
          activeSpeakerId={null}
          aiState="standby"
          onToggleStandby={onToggleStandby}
        />
        <ControlDock
          micMuted={false}
          camOff={false}
          screenSharing={false}
          aiState="standby"
          onToggleMic={vi.fn()}
          onToggleCam={vi.fn()}
          onToggleScreenShare={vi.fn()}
          onToggleAiAgent={onToggleAiAgent}
          onLeave={vi.fn()}
        />
      </>,
    );

    await user.click(screen.getByTestId('ai-standby-toggle'));
    expect(onToggleStandby).toHaveBeenCalledTimes(1);

    const removeBtn = screen.getByRole('button', { name: /remove ai agent/i });
    expect(removeBtn).toBeEnabled();
    await user.click(removeBtn);
    expect(onToggleAiAgent).toHaveBeenCalledTimes(1);

    const client = new SignalingClient('http://localhost:3001');
    const requestSpy = vi
      .spyOn(client as unknown as { request: (ev: string, p: unknown) => Promise<unknown> }, 'request')
      .mockResolvedValue({ aiState: 'standby' });
    const res = await client.setAiStandby(true);
    expect(requestSpy).toHaveBeenCalledWith('ai:set-standby', { standby: true });
    expect(res).toEqual({ aiState: 'standby' });
  });

  it('REQ-3: JoinPage shows confirmation modal on dismiss AI agent action before calling removeAi', async () => {
    const user = userEvent.setup();
    const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
    const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
    const stream = {
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => stream),
        enumerateDevices: vi.fn(async () => [
          { deviceId: 'mic-1', kind: 'audioinput', label: 'Mic', groupId: '1' },
          { deviceId: 'cam-1', kind: 'videoinput', label: 'Cam', groupId: '2' },
        ]),
      },
    });

    const removeAi = vi.fn(async () => ({ aiState: 'absent' as const }));
    const setAiStandby = vi.fn(async (standby: boolean) => ({
      aiState: standby ? ('standby' as const) : ('listening' as const),
    }));

    const mockSignaling = {
      connectAndJoin: vi.fn(async () => ({
        peerId: 'peer-1',
        rtpCapabilities: { codecs: [] },
        peers: [],
        existingProducers: [],
        aiState: 'listening' as const,
        sessionId: 'sess-1',
        transcript: [],
        insights: null,
        artifacts: [],
      })),
      on: vi.fn(),
      off: vi.fn(),
      removeAi,
      setAiStandby,
      leave: vi.fn(async () => undefined),
      disconnect: vi.fn(),
    } as unknown as SignalingClient;

    render(
      <MemoryRouter initialEntries={['/room/test-room']}>
        <JoinPage
          roomId="test-room"
          dependencies={{
            createNoiseCanceller: () => ({
              init: async (s) => s,
              replaceInputStream: (s) => s,
              getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
              getOutputStream: () => stream,
              dispose: async () => undefined,
            }),
            createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
            createSignalingClient: () => mockSignaling,
            createMediasoupClient: () => ({
              init: async () => undefined,
              startMedia: async () => undefined,
              dispose: async () => undefined,
            }),
          }}
        />
      </MemoryRouter>,
    );

    const nameInput = await screen.findByLabelText(/display name/i);
    await user.type(nameInput, 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => expect(screen.getByTestId('ai-agent-tile')).toBeInTheDocument());

    // Standby toggle via JoinPage
    await user.click(screen.getByTestId('ai-standby-toggle'));
    expect(setAiStandby).toHaveBeenCalledWith(true);
    await waitFor(() => expect(screen.getByTestId('ai-standby-badge')).toBeInTheDocument());

    // Click Remove AI Agent -> opens confirmation modal, does NOT call removeAi yet
    await user.click(screen.getByRole('button', { name: /remove ai agent/i }));
    const modal = screen.getByTestId('dismiss-ai-modal');
    expect(modal).toBeInTheDocument();
    expect(modal).toHaveTextContent(/are you sure/i);
    expect(removeAi).not.toHaveBeenCalled();

    // Cancel -> closes modal without calling removeAi
    await user.click(screen.getByTestId('dismiss-ai-cancel'));
    expect(screen.queryByTestId('dismiss-ai-modal')).not.toBeInTheDocument();
    expect(removeAi).not.toHaveBeenCalled();

    // Click Remove AI Agent -> Confirm -> calls removeAi
    await user.click(screen.getByRole('button', { name: /remove ai agent/i }));
    await user.click(screen.getByTestId('dismiss-ai-confirm'));
    await waitFor(() => expect(removeAi).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('dismiss-ai-modal')).not.toBeInTheDocument();
  });
});
