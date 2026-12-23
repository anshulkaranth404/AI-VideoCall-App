import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiAgentTile } from '../src/components/AiAgentTile';
import { CallWorkspacePanel } from '../src/components/CallWorkspacePanel';
import { ControlDock } from '../src/components/ControlDock';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { JoinPage } from '../src/pages/JoinPage';
import { formatSessionMarkdown } from '../src/utils/sessionMarkdown';
import type { CallArtifact, CallSession, SignalingClient, SignalingEvents } from '../src/webrtc/signaling';

function makeMockStream(): MediaStream {
  const track = {
    id: 'track-1',
    kind: 'audio',
    enabled: true,
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
  return {
    getTracks: () => [track],
    getAudioTracks: () => [track],
    getVideoTracks: () => [],
  } as unknown as MediaStream;
}

describe('MOD REQ-10: CallWorkspacePanel, AiAgentTile tool pill, ControlDock workspace toggle & JoinPage sync', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => makeMockStream()),
        enumerateDevices: vi.fn(async () => []),
      },
    });
  });

  it('REQ-10: formatSessionMarkdown renders session metadata and pinned artifacts', () => {
    const session: CallSession = {
      sessionId: 'sess-12345678',
      roomId: 'default',
      status: 'ended',
      startedAt: 1700000000000,
      endedAt: 1700000600000,
      participants: ['Alice'],
      artifacts: [
        {
          id: 'art-1',
          kind: 'Incident',
          title: 'INC-1042: Checkout Latency Spike',
          subtitle: 'payments-api',
          summary: 'Connection pool saturated in us-east-1.',
          fields: [{ label: 'Severity', value: 'SEV-1' }],
          sourceTool: 'it_incidents__get_incident',
          createdAt: 1700000100000,
        },
      ],
      transcript: [],
    };

    const md = formatSessionMarkdown(session);
    expect(md).toContain('# Call Session (sess-12345678)');
    expect(md).toContain('INC-1042: Checkout Latency Spike (Incident)');
    expect(md).toContain('**Severity:** SEV-1');
  });

  it('REQ-10: AiAgentTile displays subtle tool indicator only while running and ControlDock renders workspace badge', () => {
    const { rerender } = render(
      <AiAgentTile
        aiState="thinking"
        toolStatus={{
          callId: 'c1',
          toolName: 'it_incidents__get_incident',
          displayName: 'Checking IT incidents',
          status: 'running',
        }}
      />,
    );
    expect(screen.getByTestId('ai-tool-status')).toHaveTextContent('Checking IT incidents');

    rerender(
      <AiAgentTile
        aiState="listening"
        toolStatus={{
          callId: 'c1',
          toolName: 'it_incidents__get_incident',
          displayName: 'Checking IT incidents',
          status: 'completed',
        }}
      />,
    );
    expect(screen.queryByTestId('ai-tool-status')).not.toBeInTheDocument();

    render(
      <ControlDock
        micMuted={false}
        camOff={false}
        screenSharing={false}
        aiState="listening"
        onToggleMic={vi.fn()}
        onToggleCam={vi.fn()}
        onToggleScreenShare={vi.fn()}
        onToggleAiAgent={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /workspace/i })).not.toBeInTheDocument();
  });

  it('REQ-10: CallWorkspacePanel displays Artifacts and triggers dismiss and close actions', async () => {
    const user = userEvent.setup();
    const onDismissArtifact = vi.fn();
    const onClose = vi.fn();

    const artifacts: CallArtifact[] = [
      {
        id: 'art-99',
        kind: 'Runbook',
        title: 'Rollback Procedure',
        summary: 'Revert deployment v2.4.1',
        badges: [{ label: 'Urgent', tone: 'danger' }],
        sourceTool: 'present_artifact',
        createdAt: 1700000020000,
      },
    ];

    render(
      <CallWorkspacePanel
        open={true}
        sessionId="sess-1"
        participants={['Alice']}
        artifacts={artifacts}
        onClose={onClose}
        onDismissArtifact={onDismissArtifact}
      />,
    );

    expect(screen.getByText('Rollback Procedure')).toBeInTheDocument();
    expect(screen.getByText('Urgent')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Workspace \(1\)/i })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Artifacts/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /dismiss rollback procedure/i }));
    expect(onDismissArtifact).toHaveBeenCalledWith('art-99');

    await user.click(screen.getByRole('button', { name: /close workspace panel/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('REQ-5 & REQ-6: MarkdownContent renders rich Markdown safely and CallWorkspacePanel renders generate_card cards cleanly', () => {
    const md = [
      '## Action Plan',
      '',
      'Review **critical** steps and [Runbook](https://example.com/runbook) or [Bad](javascript:alert(1)).',
      '',
      '- [x] Restart workers',
      '- [ ] Verify `health`',
      '',
      '| Service | Status |',
      '| --- | --- |',
      '| API | OK |',
    ].join('\n');

    render(<MarkdownContent markdown={md} />);
    expect(screen.getByText('Action Plan').tagName).toBe('H4');
    expect(screen.getByText('critical').tagName).toBe('STRONG');
    const safeLink = screen.getByRole('link', { name: 'Runbook' });
    expect(safeLink).toHaveAttribute('href', 'https://example.com/runbook');
    expect(screen.queryByRole('link', { name: 'Bad' })).not.toBeInTheDocument();
    expect(screen.getByText('Bad')).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();

    const card: CallArtifact = {
      id: 'card-1',
      kind: 'card',
      title: 'Incident Summary',
      sourceTool: 'generate_card',
      bodyMarkdown: '### Root Cause\n- Connection pool exhausted',
      createdAt: 1700000030000,
    };

    render(
      <CallWorkspacePanel
        open={true}
        sessionId="sess-2"
        participants={['Alice']}
        artifacts={[card]}
        onClose={vi.fn()}
        onDismissArtifact={vi.fn()}
      />,
    );

    expect(screen.getByText('Incident Summary')).toBeInTheDocument();
    expect(screen.getByText('Root Cause')).toBeInTheDocument();
    expect(screen.getByText('Connection pool exhausted')).toBeInTheDocument();
    expect(screen.queryByText(/^card$/i)).not.toBeInTheDocument();
  });

  it('REQ-10: JoinPage auto-opens Artifacts workspace when session:artifact arrives', async () => {
    const user = userEvent.setup();
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const emitEvent = <K extends keyof SignalingEvents>(
      event: K,
      payload: Parameters<SignalingEvents[K]>[0],
    ) => {
      listeners.get(event)?.forEach((fn) => fn(payload));
    };

    const mockSignaling = {
      connectAndJoin: vi.fn(async () => ({
        peerId: 'peer-1',
        rtpCapabilities: { codecs: [] },
        peers: [],
        existingProducers: [],
        aiState: 'absent',
        bargeInEnabled: false,
        sessionId: 'sess-join-1',
        artifacts: [],
      })),
      on: vi.fn((event: string, handler: (payload: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(handler);
        return () => listeners.get(event)?.delete(handler);
      }),
      dismissArtifact: vi.fn(async (artifactId: string) => ({ artifactId })),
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
              getOutputStream: makeMockStream,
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

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });

    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-live-1',
          kind: 'Record',
          title: 'REC-204: Live Synced Card',
          sourceTool: 'kb__get_record',
          createdAt: Date.now(),
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
    });
    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    await waitFor(() => {
      expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument();
    });
    expect(screen.getByText('REC-204: Live Synced Card')).toBeInTheDocument();
  });
});
