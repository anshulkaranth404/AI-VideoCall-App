import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { VideoGrid, type CallParticipant } from '../src/components/VideoGrid';

function makeParticipants(count: number): CallParticipant[] {
  return Array.from({ length: count }, (_, idx) => ({
    peerId: `p-${idx + 1}`,
    displayName: `Candidate ${idx + 1}`,
    isLocal: idx === 0,
  }));
}

describe('AI Candidate Grid (AI-CANDIDATE-GRID-SPEC)', () => {
  it('REQ-1: places AiAgentTile second (right after local participant) when aiState is active', () => {
    render(
      <VideoGrid participants={makeParticipants(3)} activeSpeakerId={null} aiState="listening" />,
    );

    const grid = screen.getByTestId('participant-grid');
    const tileTestIds = Array.from(grid.children).map((el) => el.getAttribute('data-testid'));

    expect(tileTestIds).toEqual([
      'participant-tile-p-1',
      'ai-agent-tile',
      'participant-tile-p-2',
      'participant-tile-p-3',
    ]);
  });

  it('REQ-2: paginates 20 human participants + active AI as 21 unified tiles across 4 pages (6, 6, 6, 3)', async () => {
    const user = userEvent.setup();
    render(
      <VideoGrid participants={makeParticipants(20)} activeSpeakerId={null} aiState="listening" />,
    );

    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 1 of 4');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(5);
    expect(screen.getByTestId('ai-agent-tile')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 2 of 4');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(6);
    expect(screen.queryByTestId('ai-agent-tile')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 3 of 4');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(6);
    expect(screen.queryByTestId('ai-agent-tile')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 4 of 4');
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(3);
    expect(screen.queryByTestId('ai-agent-tile')).not.toBeInTheDocument();
  });

  it('REQ-3: screen-share filmstrip preserves unified AI ordering and 6-tile pagination', async () => {
    const user = userEvent.setup();
    render(
      <VideoGrid
        participants={makeParticipants(7)}
        activeSpeakerId="p-2"
        aiState="listening"
        screenShare={{ peerId: 'p-2', displayName: 'Candidate 2', stream: null }}
      />,
    );

    const strip = screen.getByTestId('participant-grid');
    expect(strip.className).toContain('overflow-x-auto');
    expect(Array.from(strip.children).map((el) => el.getAttribute('data-testid'))).toEqual([
      'participant-tile-p-1',
      'ai-agent-tile',
      'participant-tile-p-2',
      'participant-tile-p-3',
      'participant-tile-p-4',
      'participant-tile-p-5',
    ]);

    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 2 of 2');
    expect(Array.from(strip.children).map((el) => el.getAttribute('data-testid'))).toEqual([
      'participant-tile-p-6',
      'participant-tile-p-7',
    ]);
  });

  it('handles edge cases: 0 humans + active AI, and clamps page when AI is toggled off', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <VideoGrid participants={[]} activeSpeakerId={null} aiState="listening" />,
    );

    expect(screen.queryByTestId('grid-pagination')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-tile')).toBeInTheDocument();
    expect(screen.queryAllByTestId(/^participant-tile-/)).toHaveLength(0);

    // 6 humans + AI = 2 pages; navigate to Page 2, then toggle AI off -> clamps to Page 1 of 1
    rerender(
      <VideoGrid participants={makeParticipants(6)} activeSpeakerId={null} aiState="listening" />,
    );
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 1 of 2');
    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(screen.getByTestId('grid-pagination')).toHaveTextContent('Page 2 of 2');

    rerender(
      <VideoGrid participants={makeParticipants(6)} activeSpeakerId={null} aiState="absent" />,
    );
    expect(screen.queryByTestId('grid-pagination')).not.toBeInTheDocument();
    expect(screen.getAllByTestId(/^participant-tile-/)).toHaveLength(6);
  });
});
