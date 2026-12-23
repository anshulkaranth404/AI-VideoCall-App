import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AiAgentTile } from '../src/components/AiAgentTile';
import { ControlDock } from '../src/components/ControlDock';
import { VideoGrid, type CallParticipant } from '../src/components/VideoGrid';

describe('REQ-14: Active call UI (VideoGrid, AiAgentTile, ControlDock)', () => {
  it('REQ-14: AiAgentTile is hidden when absent, hides state pills and event text, and shows flat vs moving equalizer bars', () => {
    const { container, rerender } = render(<AiAgentTile aiState="absent" />);
    expect(container.firstChild).toBeNull();

    rerender(<AiAgentTile aiState="listening" />);
    expect(screen.getByText(/AI Assistant/i)).toBeInTheDocument();
    expect(screen.queryByText('Listening')).not.toBeInTheDocument();
    expect(screen.queryByText(/Audio \+ 1 fps Vision/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Silero VAD monitoring/i)).not.toBeInTheDocument();

    const listeningEq = screen.getByTestId('ai-equalizer');
    expect(listeningEq.querySelectorAll('.animate-eq-bar')).toHaveLength(0);
    expect(listeningEq.querySelectorAll('span')).toHaveLength(5);

    rerender(<AiAgentTile aiState="thinking" />);
    expect(screen.queryByText('Thinking')).not.toBeInTheDocument();
    expect(screen.queryByText('Generating response...')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-equalizer').querySelectorAll('.animate-eq-bar')).toHaveLength(0);

    rerender(<AiAgentTile aiState="speaking" />);
    expect(screen.queryByText('Speaking')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-equalizer').querySelectorAll('.animate-eq-bar')).toHaveLength(5);
  });

  it('REQ-1: AiAgentTile renders an always-visible clickable barge-in toggle pill without No Barge-In lock', async () => {
    const user = userEvent.setup();
    const onToggleBargeIn = vi.fn();

    const { rerender } = render(
      <AiAgentTile aiState="speaking" bargeInEnabled={false} onToggleBargeIn={onToggleBargeIn} />,
    );

    const toggleBtn = screen.getByTestId('ai-barge-in-toggle');
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    expect(toggleBtn.className).not.toContain('opacity-0');
    expect(toggleBtn.className).not.toContain('group-hover:opacity-100');
    expect(screen.queryByTestId('ai-turn-lock')).not.toBeInTheDocument();

    await user.click(toggleBtn);
    expect(onToggleBargeIn).toHaveBeenCalledTimes(1);

    rerender(
      <AiAgentTile aiState="speaking" bargeInEnabled={true} onToggleBargeIn={onToggleBargeIn} />,
    );
    expect(screen.getByTestId('ai-barge-in-toggle')).toHaveAttribute('aria-pressed', 'true');
  });

  it('REQ-14: VideoGrid renders participants, highlights active speaker, and stages active screen share', () => {
    const participants: CallParticipant[] = [
      { peerId: 'local', displayName: 'Anshul', isLocal: true, isMuted: false, isCameraOff: false },
      { peerId: 'p2', displayName: 'Elena', isLocal: false, isMuted: true, isCameraOff: true },
    ];

    render(
      <VideoGrid
        participants={participants}
        activeSpeakerId="p2"
        aiState="listening"
        screenShare={{ peerId: 'p2', displayName: 'Elena', stream: null }}
      />,
    );

    expect(screen.getByTestId('screen-share-stage')).toBeInTheDocument();
    expect(screen.getByText(/Elena.*presenting/i)).toBeInTheDocument();
    expect(screen.getByTestId('participant-tile-p2')).toHaveAttribute('data-active-speaker', 'true');
    expect(screen.getByText(/AI Assistant/i)).toBeInTheDocument();
  });

  it('REQ-2: VideoGrid forwards bargeInEnabled and onToggleBargeIn to AiAgentTile', async () => {
    const user = userEvent.setup();
    const onToggleBargeIn = vi.fn();

    render(
      <VideoGrid
        participants={[{ peerId: 'local', displayName: 'Anshul', isLocal: true }]}
        activeSpeakerId={null}
        aiState="listening"
        bargeInEnabled={true}
        onToggleBargeIn={onToggleBargeIn}
      />,
    );

    const toggleBtn = screen.getByTestId('ai-barge-in-toggle');
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    await user.click(toggleBtn);
    expect(onToggleBargeIn).toHaveBeenCalledTimes(1);
  });

  it('REQ-4 / REQ-14: ControlDock triggers Mic, Camera, Screen Share, Add/Remove AI Agent, and Leave callbacks without GTCRN toggle', async () => {
    const user = userEvent.setup();
    const handlers = {
      onToggleMic: vi.fn(),
      onToggleCam: vi.fn(),
      onToggleScreenShare: vi.fn(),
      onToggleAiAgent: vi.fn(),
      onLeave: vi.fn(),
    };

    const { rerender } = render(
      <ControlDock
        micMuted={false}
        camOff={false}
        screenSharing={false}
        aiState="absent"
        {...handlers}
      />,
    );

    expect(screen.queryByRole('button', { name: /gtcrn|noise/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /mute microphone/i }));
    await user.click(screen.getByRole('button', { name: /disable camera/i }));
    await user.click(screen.getByRole('button', { name: /share screen/i }));
    await user.click(screen.getByRole('button', { name: /add ai agent/i }));
    await user.click(screen.getByRole('button', { name: /leave call/i }));

    expect(handlers.onToggleMic).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleCam).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleScreenShare).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleAiAgent).toHaveBeenCalledTimes(1);
    expect(handlers.onLeave).toHaveBeenCalledTimes(1);

    rerender(
      <ControlDock
        micMuted={true}
        camOff={true}
        screenSharing={true}
        aiState="connecting"
        {...handlers}
      />,
    );
    expect(screen.getByRole('button', { name: /connecting ai/i })).toBeDisabled();

    rerender(
      <ControlDock
        micMuted={true}
        camOff={true}
        screenSharing={true}
        aiState="listening"
        {...handlers}
      />,
    );
    expect(screen.getByRole('button', { name: /remove ai agent/i })).toBeEnabled();
  });
});
