import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ControlDock } from '../src/components/ControlDock';
import { VideoGrid } from '../src/components/VideoGrid';

describe('REQ-11 & REQ-12: In-Call Multi-Agent Picker & VideoGrid Agent Tiles', () => {
  it('renders ControlDock Agent Picker popover with invite/remove and 3-agent cap', async () => {
    const user = userEvent.setup();
    const onInviteAgent = vi.fn();
    const onRemoveAgent = vi.fn();

    const availableAgents = [
      { agentId: 'a1', scope: 'personal' as const, name: 'Lydia', voice: 'Aoede' as const },
      { agentId: 'a2', scope: 'personal' as const, name: 'Audit Agent', voice: 'Charon' as const },
      { agentId: 'a3', scope: 'personal' as const, name: 'Coach', voice: 'Kore' as const },
      { agentId: 'a4', scope: 'personal' as const, name: 'Observer', voice: 'Puck' as const },
    ];

    const { rerender } = render(
      <ControlDock
        micMuted={false}
        camOff={false}
        screenSharing={false}
        aiState="listening"
        availableAgents={availableAgents}
        activeAgents={[
          { agentId: 'a1', peerId: 'ai-agent:a1', name: 'Lydia', voice: 'Aoede', state: 'listening' },
        ]}
        maxSimultaneousAgents={3}
        onInviteAgent={onInviteAgent}
        onRemoveAgent={onRemoveAgent}
        onToggleMic={vi.fn()}
        onToggleCam={vi.fn()}
        onToggleScreenShare={vi.fn()}
        onToggleAiAgent={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    const pickerTrigger = screen.getByRole('button', { name: /agents/i });
    expect(pickerTrigger).toHaveTextContent('1/3');
    await user.click(pickerTrigger);

    const popover = screen.getByRole('dialog', { name: /select ai agents/i });
    const lydiaRow = within(popover).getByText('Lydia').closest('li')!;
    await user.click(within(lydiaRow).getByRole('button', { name: /remove/i }));
    expect(onRemoveAgent).toHaveBeenCalledWith('a1');

    const auditRow = within(popover).getByText('Audit Agent').closest('li')!;
    await user.click(within(auditRow).getByRole('button', { name: /invite/i }));
    expect(onInviteAgent).toHaveBeenCalledWith('a2');

    // Rerender with 3 active agents -> Invite button on 4th agent is disabled
    rerender(
      <ControlDock
        micMuted={false}
        camOff={false}
        screenSharing={false}
        aiState="listening"
        availableAgents={availableAgents}
        activeAgents={[
          { agentId: 'a1', peerId: 'ai-agent:a1', name: 'Lydia', voice: 'Aoede', state: 'listening' },
          { agentId: 'a2', peerId: 'ai-agent:a2', name: 'Audit Agent', voice: 'Charon', state: 'listening' },
          { agentId: 'a3', peerId: 'ai-agent:a3', name: 'Coach', voice: 'Kore', state: 'listening' },
        ]}
        maxSimultaneousAgents={3}
        onInviteAgent={onInviteAgent}
        onRemoveAgent={onRemoveAgent}
        onToggleMic={vi.fn()}
        onToggleCam={vi.fn()}
        onToggleScreenShare={vi.fn()}
        onToggleAiAgent={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /agents/i })).toHaveTextContent('3/3');
    const observerRow = screen.getByText('Observer').closest('li')!;
    expect(within(observerRow).getByRole('button', { name: /invite/i })).toBeDisabled();
  });

  it('renders multiple AiAgentTiles with custom Name/Designation and per-agent Standby/Remove controls', async () => {
    const user = userEvent.setup();
    const onToggleAgentStandby = vi.fn();
    const onRemoveAgent = vi.fn();

    render(
      <VideoGrid
        participants={[{ peerId: 'p1', displayName: 'Alice', isLocal: true }]}
        activeSpeakerId={null}
        aiState="listening"
        aiAgents={[
          { agentId: 'a1', peerId: 'ai-agent:a1', name: 'Lydia', voice: 'Aoede', state: 'listening' },
          { agentId: 'a2', peerId: 'ai-agent:a2', name: 'Audit Agent', voice: 'Charon', state: 'standby' },
        ]}
        canControlAi={true}
        onToggleAgentStandby={onToggleAgentStandby}
        onRemoveAgent={onRemoveAgent}
      />,
    );

    const tiles = screen.getAllByTestId('ai-agent-tile');
    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toHaveTextContent('Lydia');
    expect(tiles[1]).toHaveTextContent('Audit Agent');

    await user.click(within(tiles[0]).getByTestId('ai-standby-toggle'));
    expect(onToggleAgentStandby).toHaveBeenCalledWith('a1', true);

    await user.click(within(tiles[1]).getByTestId('ai-standby-toggle'));
    expect(onToggleAgentStandby).toHaveBeenCalledWith('a2', false);

    await user.click(within(tiles[0]).getByRole('button', { name: /remove lydia/i }));
    expect(onRemoveAgent).toHaveBeenCalledWith('a1');
  });

  it('preserves legacy single-agent VideoGrid and ControlDock behavior when multi-agent props are omitted', () => {
    render(
      <>
        <VideoGrid
          participants={[{ peerId: 'p1', displayName: 'Alice', isLocal: true }]}
          activeSpeakerId={null}
          aiState="listening"
        />
        <ControlDock
          micMuted={false}
          camOff={false}
          screenSharing={false}
          aiState="absent"
          onToggleMic={vi.fn()}
          onToggleCam={vi.fn()}
          onToggleScreenShare={vi.fn()}
          onToggleAiAgent={vi.fn()}
          onLeave={vi.fn()}
        />
      </>,
    );

    expect(screen.getByTestId('ai-agent-tile')).toHaveTextContent('AI Assistant');
    expect(screen.getByRole('button', { name: 'Add AI Agent' })).toBeInTheDocument();
  });
});
