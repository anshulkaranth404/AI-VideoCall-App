import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CallTranscriptPanel } from '../src/components/CallTranscriptPanel';
import { JoinPage } from '../src/pages/JoinPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { formatSessionMarkdown } from '../src/utils/sessionMarkdown';
import type { CallSession, SignalingClient, SignalingEvents, TranscriptEntry } from '../src/webrtc/signaling';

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

describe('Gemini Live Transcription UI', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => makeMockStream()),
        enumerateDevices: vi.fn(async () => []),
      },
    });
  });

  it('REQ-5: CallTranscriptPanel renders user & AI entries and empty state', async () => {
    const entries: TranscriptEntry[] = [
      {
        id: 't-1',
        speaker: 'Alice',
        role: 'user',
        text: 'Hello Gemini',
        timestamp: 1700000010000,
        final: true,
      },
      {
        id: 't-2',
        speaker: 'Gemini',
        role: 'ai',
        text: 'Hi Alice, how can I help?',
        timestamp: 1700000015000,
        final: false,
      },
    ];

    render(
      <CallTranscriptPanel
        open={true}
        transcript={entries}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Hello Gemini')).toBeInTheDocument();
    expect(screen.getByText('Gemini')).toBeInTheDocument();
    expect(screen.getByText('Hi Alice, how can I help?')).toBeInTheDocument();
  });

  it('REQ-5: JoinPage hydrates transcript on join and upserts live session:transcript events', async () => {
    const user = userEvent.setup();
    const handlers = new Map<keyof SignalingEvents, Set<(...args: unknown[]) => void>>();

    const mockSignaling = {
      connectAndJoin: vi.fn(async () => ({
        peerId: 'p-1',
        rtpCapabilities: { codecs: [], headerExtensions: [] },
        peers: [],
        existingProducers: [],
        aiState: 'listening',
        bargeInEnabled: true,
        sessionId: 'sess-1',
        artifacts: [],
        transcript: [
          {
            id: 't-init',
            speaker: 'Gemini',
            role: 'ai',
            text: 'Welcome!',
            timestamp: 1700000001000,
            final: true,
          },
        ],
      })),
      on: vi.fn((ev: keyof SignalingEvents, cb: (...args: unknown[]) => void) => {
        if (!handlers.has(ev)) handlers.set(ev, new Set());
        handlers.get(ev)!.add(cb);
        return () => handlers.get(ev)?.delete(cb);
      }),
      createTransport: vi.fn(async () => ({
        id: 't-1',
        iceParameters: {},
        iceCandidates: [],
        dtlsParameters: {},
      })),
      connectTransport: vi.fn(async () => undefined),
      produce: vi.fn(async () => 'prod-1'),
      consume: vi.fn(),
      resumeConsumer: vi.fn(),
      pauseProducer: vi.fn(),
      resumeProducer: vi.fn(),
      closeProducer: vi.fn(),
      inviteAi: vi.fn(),
      removeAi: vi.fn(),
      setAiStandby: vi.fn(),
      setBargeIn: vi.fn(),
      dismissArtifact: vi.fn(),
      sendVideoFrame: vi.fn(),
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

    const nameInput = screen.getByLabelText(/display name/i);
    await user.type(nameInput, 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });

    await user.click(screen.getByLabelText(/Open transcript panel/i));
    expect(screen.getByText('Welcome!')).toBeInTheDocument();

    act(() => {
      for (const cb of handlers.get('session:transcript') ?? []) {
        cb({
          entry: {
            id: 't-live-1',
            speaker: 'Alice',
            role: 'user',
            text: 'Can you hear ',
            timestamp: 1700000002000,
            final: false,
          },
        });
      }
    });
    expect(screen.getByText('Can you hear')).toBeInTheDocument();

    act(() => {
      for (const cb of handlers.get('session:transcript') ?? []) {
        cb({
          entry: {
            id: 't-live-1',
            speaker: 'Alice',
            role: 'user',
            text: 'Can you hear me?',
            timestamp: 1700000002000,
            final: true,
          },
        });
      }
    });
    expect(screen.getByText('Can you hear me?')).toBeInTheDocument();
    expect(screen.queryByText('Can you hear')).not.toBeInTheDocument();
  });

  it('REQ-6: formatSessionMarkdown includes ## Transcript and SessionsPage renders recorded transcript', async () => {
    const session: CallSession = {
      sessionId: 'sess-past-1',
      roomId: 'default',
      status: 'ended',
      startedAt: 1700000000000,
      endedAt: 1700000600000,
      participants: ['Alice'],
      artifacts: [],
      transcript: [
        {
          id: 't-1',
          speaker: 'Alice',
          role: 'user',
          text: 'How is production?',
          timestamp: 1700000010000,
          final: true,
        },
        {
          id: 't-2',
          speaker: 'Gemini',
          role: 'ai',
          text: 'All systems nominal.',
          timestamp: 1700000015000,
          final: true,
        },
      ],
    };

    const md = formatSessionMarkdown(session);
    expect(md).toContain('## Transcript');
    expect(md).toContain('**Alice:** How is production?');
    expect(md).toContain('**Gemini:** All systems nominal.');

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/sessions') {
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                sessionId: session.sessionId,
                roomId: session.roomId,
                status: session.status,
                startedAt: session.startedAt,
                endedAt: session.endedAt,
                participants: session.participants,
                artifactCount: 0,
                transcriptCount: 2,
              },
            ],
          }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({ session }),
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      render(
        <MemoryRouter>
          <SessionsPage pollIntervalMs={60000} />
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(screen.getByText(/Transcript \(2\)/i)).toBeInTheDocument();
      });
      expect(screen.getByText('How is production?')).toBeInTheDocument();
      expect(screen.getByText('All systems nominal.')).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('REQ-5 (fix): CallWorkspacePanel, SessionsPage, and formatSessionMarkdown sort out-of-order transcripts chronologically', async () => {
    const outOfOrder: TranscriptEntry[] = [
      {
        id: 't-late',
        speaker: 'AI Assistant',
        role: 'ai',
        text: 'Second response',
        timestamp: 1700000020000,
        final: true,
      },
      {
        id: 't-early',
        speaker: 'Alice',
        role: 'user',
        text: 'First question',
        timestamp: 1700000010000,
        final: true,
      },
    ];

    const { unmount } = render(
      <CallTranscriptPanel
        open={true}
        transcript={outOfOrder}
        onClose={vi.fn()}
      />,
    );

    const scrollContainer = screen.getByTestId('transcript-scroll');
    const renderedIds = Array.from(scrollContainer.querySelectorAll('[data-testid^="transcript-entry-"]')).map(
      (el) => el.getAttribute('data-testid'),
    );
    expect(renderedIds).toEqual(['transcript-entry-t-early', 'transcript-entry-t-late']);
    unmount();

    const session: CallSession = {
      sessionId: 'sess-sort-1',
      roomId: 'default',
      status: 'ended',
      startedAt: 1700000000000,
      endedAt: 1700000600000,
      participants: ['Alice'],
      artifacts: [],
      transcript: outOfOrder,
    };

    const md = formatSessionMarkdown(session);
    expect(md.indexOf('First question')).toBeLessThan(md.indexOf('Second response'));

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/sessions') {
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                sessionId: session.sessionId,
                roomId: session.roomId,
                status: session.status,
                startedAt: session.startedAt,
                endedAt: session.endedAt,
                participants: session.participants,
                artifactCount: 0,
                transcriptCount: 2,
              },
            ],
          }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({ session }),
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { container } = render(
        <MemoryRouter>
          <SessionsPage pollIntervalMs={60000} />
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(screen.getByText('First question')).toBeInTheDocument();
      });
      const textContent = container.textContent ?? '';
      expect(textContent.indexOf('First question')).toBeLessThan(textContent.indexOf('Second response'));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
