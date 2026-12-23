import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AiAgentTile } from '../src/components/AiAgentTile';
import { ParticipantTile } from '../src/components/ParticipantTile';
import { VideoGrid, type CallParticipant } from '../src/components/VideoGrid';

function makeParticipants(count: number): CallParticipant[] {
  return Array.from({ length: count }, (_, idx) => ({
    peerId: `p-${idx + 1}`,
    displayName: `Candidate ${idx + 1}`,
    isLocal: idx === 0,
  }));
}

describe('In-Call Multi-Candidate UI & AI Tile Layout', () => {
  it('REQ-1 & REQ-2: VideoGrid bounds tiles to viewport height with balanced row/col tracks for 1-6 tiles including AI', () => {
    const { container, rerender } = render(
      <VideoGrid participants={makeParticipants(2)} activeSpeakerId={null} aiState="listening" />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).not.toContain('justify-center');

    // 3 tiles (2 candidates + 1 AI): balanced single row on lg (lg:grid-cols-3 lg:grid-rows-1)
    const grid3 = screen.getByTestId('participant-grid');
    expect(grid3.className).toContain('flex-1');
    expect(grid3.className).toContain('min-h-0');
    expect(grid3.className).toContain('lg:grid-cols-3');
    expect(grid3.className).toContain('lg:grid-rows-1');

    const aiTile = screen.getByTestId('ai-agent-tile');
    expect(aiTile.className).toContain('h-full');
    expect(aiTile.className).toContain('min-h-0');
    expect(aiTile.className).not.toContain('aspect-video');

    const pTile = screen.getByTestId('participant-tile-p-1');
    expect(pTile.className).toContain('h-full');
    expect(pTile.className).toContain('min-h-0');
    expect(pTile.className).not.toContain('aspect-video');

    // 4 tiles (3 candidates + 1 AI): 2x2
    rerender(
      <VideoGrid participants={makeParticipants(3)} activeSpeakerId={null} aiState="listening" />,
    );
    const grid4 = screen.getByTestId('participant-grid');
    expect(grid4.className).toContain('grid-cols-2');
    expect(grid4.className).toContain('grid-rows-2');

    // 6 tiles (5 candidates + 1 AI): 3x2 on lg
    rerender(
      <VideoGrid participants={makeParticipants(5)} activeSpeakerId={null} aiState="listening" />,
    );
    const grid6 = screen.getByTestId('participant-grid');
    expect(grid6.className).toContain('lg:grid-cols-3');
    expect(grid6.className).toContain('lg:grid-rows-2');
  });

  it('REQ-3: VideoGrid renders screen-share-stage as flex-1 min-h-0 and switches participants + AI to a compact horizontal filmstrip', () => {
    render(
      <VideoGrid
        participants={makeParticipants(4)}
        activeSpeakerId="p-2"
        aiState="listening"
        screenShare={{ peerId: 'p-2', displayName: 'Candidate 2', stream: null }}
      />,
    );

    const stage = screen.getByTestId('screen-share-stage');
    expect(stage.className).toContain('flex-1');
    expect(stage.className).toContain('min-h-0');

    const strip = screen.getByTestId('participant-grid');
    expect(strip.className).toContain('shrink-0');
    expect(strip.className).toContain('overflow-x-auto');
    expect(strip.className).not.toContain('grid-rows-2');

    const aiTile = screen.getByTestId('ai-agent-tile');
    expect(aiTile.className).toContain('shrink-0');
    expect(aiTile.className).toContain('aspect-video');

    const pTile = screen.getByTestId('participant-tile-p-1');
    expect(pTile.className).toContain('shrink-0');
    expect(pTile.className).toContain('aspect-video');
  });

  it('REQ-4: AiAgentTile exposes data-active-speaker parity and compact padding without internal clipping', () => {
    const { rerender } = render(
      <AiAgentTile aiState="listening" bargeInEnabled={true} compact={true} />,
    );

    const tile = screen.getByTestId('ai-agent-tile');
    expect(tile).toHaveAttribute('data-active-speaker', 'false');
    expect(tile.className).toContain('p-2.5');
    expect(tile.className).not.toContain('p-5');

    rerender(<AiAgentTile aiState="speaking" bargeInEnabled={true} compact={false} />);
    const speakingTile = screen.getByTestId('ai-agent-tile');
    expect(speakingTile).toHaveAttribute('data-active-speaker', 'true');
    expect(speakingTile.className).toContain('border-emerald-500/80');
    expect(speakingTile.className).toContain('p-3');
  });

  it('REQ-5: paginates multi-candidate pages at 6 tiles per page (AI as a regular candidate) and scales ParticipantTile in compact mode', async () => {
    const user = userEvent.setup();
    render(
      <VideoGrid participants={makeParticipants(7)} activeSpeakerId={null} aiState="listening" />,
    );

    const pagination = screen.getByTestId('grid-pagination');
    expect(pagination.className).toContain('shrink-0');
    expect(pagination).toHaveTextContent('Page 1 of 2');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(5);
    expect(screen.getByTestId('ai-agent-tile')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 2 of 2');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(2);
    expect(screen.queryByTestId('ai-agent-tile')).not.toBeInTheDocument();

    const { container } = render(
      <ParticipantTile peerId="c-1" displayName="Elena Vance" isCameraOff={true} compact={true} />,
    );
    const avatar = container.querySelector('.h-10.w-10');
    expect(avatar).not.toBeNull();
  });
});
