import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App';
import { JoinPage } from '../src/pages/JoinPage';
import { LandingPage } from '../src/pages/LandingPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { ThemeProvider } from '../src/theme/ThemeContext';
import type { CallSession, CallSessionSummary } from '../src/webrtc/signaling';
import { extractRoomId, isValidRoomId } from '../src/utils/roomId';

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{loc.pathname}</div>;
}

function makeMockStream() {
  const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
  const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
  return {
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [videoTrack],
    getTracks: () => [audioTrack, videoTrack],
  } as unknown as MediaStream;
}

describe('REQ-10 & REQ-11: Frontend multi-room routing, creation, invite copy, and session filter', () => {
  beforeEach(() => {
    const stream = makeMockStream();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => stream),
        enumerateDevices: vi.fn(async () => []),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('REQ-10: extractRoomId parses raw room codes and full /room/:roomId URLs, rejecting invalid inputs', () => {
    expect(isValidRoomId('abc-defg-hij')).toBe(true);
    expect(isValidRoomId('bad!')).toBe(false);
    expect(extractRoomId('  ABC-Defg-Hij ')).toBe('abc-defg-hij');
    expect(extractRoomId('https://meet.example.com/room/abc-defg-hij?foo=1')).toBe('abc-defg-hij');
    expect(extractRoomId('/room/team-sync')).toBe('team-sync');
    expect(extractRoomId('not valid!')).toBeNull();
  });

  it('REQ-10: removes /join route (redirects to /) and routes /room/:roomId to JoinPage', () => {
    const joinFallback = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/join']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );
    expect(screen.getByTestId('landing-page')).toBeInTheDocument();
    joinFallback.unmount();

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/room/abc-defg-hij']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );
    expect(screen.getByTestId('join-page')).toBeInTheDocument();
  });

  it('REQ-10: LandingPage supports New Meeting (POST /api/rooms) and Join with code or link', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/rooms') && init?.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ roomId: 'kmp-wxyz-qrs' }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const { unmount } = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<LandingPage />} />
            <Route path="/room/:roomId" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );

    await user.click(screen.getAllByRole('button', { name: /new meeting/i })[0]);
    expect(await screen.findByTestId('location-probe')).toHaveTextContent('/room/kmp-wxyz-qrs');
    unmount();

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<LandingPage />} />
            <Route path="/room/:roomId" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );

    const codeInput = screen.getByLabelText(/room code or link/i);
    await user.type(codeInput, 'x!');
    await user.click(screen.getByRole('button', { name: /^join$/i }));
    expect(screen.getByRole('alert')).toBeInTheDocument();

    await user.clear(codeInput);
    await user.type(codeInput, 'https://aether.example.com/room/abc-defg-hij');
    await user.click(screen.getByRole('button', { name: /^join$/i }));
    expect(await screen.findByTestId('location-probe')).toHaveTextContent('/room/abc-defg-hij');
  });

  it('REQ-11: JoinPage passes roomId to fetchRoomStatus and connectAndJoin, shows Copy Invite Link in lobby & call, and rejects invalid roomId', async () => {
    const user = userEvent.setup();
    const fetchRoomStatus = vi.fn(async (roomId: string) => ({
      roomId,
      exists: false,
      participantCount: 0,
      participants: [],
      aiState: 'absent' as const,
      maxParticipants: 8,
    }));
    const connectAndJoin = vi.fn(async () => ({
      roomId: 'abc-defg-hij',
      peerId: 'p1',
      rtpCapabilities: { codecs: [] },
      peers: [],
      existingProducers: [],
      aiState: 'absent' as const,
    }));
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const badRender = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/room/bad!room']}>
          <Routes>
            <Route path="/room/:roomId" element={<JoinPage />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );
    expect(screen.getByTestId('invalid-room-state')).toBeInTheDocument();
    badRender.unmount();

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/room/abc-defg-hij']}>
          <Routes>
            <Route
              path="/room/:roomId"
              element={
                <JoinPage
                  dependencies={{
                    createNoiseCanceller: () => ({
                      init: async (s) => s,
                      replaceInputStream: (s) => s,
                      getStatus: () => ({ mode: 'idle', enabled: true, fallbackReason: null }),
                      getOutputStream: () => makeMockStream(),
                      dispose: async () => undefined,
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
              }
            />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(fetchRoomStatus).toHaveBeenCalledWith('abc-defg-hij');
    });
    expect(screen.getByText('abc-defg-hij')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /copy invite link/i }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/room/abc-defg-hij'));

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(connectAndJoin).toHaveBeenCalledWith('Alice', expect.any(String), 'abc-defg-hij');
    });
    expect(await screen.findByTestId('active-call-view')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy invite link/i })).toBeInTheDocument();
  });

  it('REQ-11: SessionsPage displays roomId badges, filters by roomId, and does not link to /join', async () => {
    const user = userEvent.setup();
    const s1: CallSessionSummary = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      roomId: 'room-alpha',
      status: 'ended',
      startedAt: 1700000000000,
      endedAt: 1700000100000,
      participants: ['Alice'],
      artifactCount: 0,
      transcriptCount: 0,
    };
    const s2: CallSessionSummary = {
      sessionId: '22222222-2222-4222-8222-222222222222',
      roomId: 'room-beta',
      status: 'ended',
      startedAt: 1700000200000,
      endedAt: 1700000300000,
      participants: ['Bob'],
      artifactCount: 0,
      transcriptCount: 0,
    };
    const detail1: CallSession = { ...s1, artifacts: [], transcript: [] };
    const detail2: CallSession = { ...s2, artifacts: [], transcript: [] };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/sessions') return { ok: true, json: async () => ({ sessions: [s1, s2] }) };
        if (url.endsWith(s1.sessionId)) return { ok: true, json: async () => ({ session: detail1 }) };
        if (url.endsWith(s2.sessionId)) return { ok: true, json: async () => ({ session: detail2 }) };
        return { ok: false, status: 404, json: async () => ({}) };
      }),
    );

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/sessions']}>
          <SessionsPage />
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /join meeting/i })).toBeNull();

    const filterSelect = screen.getByLabelText(/filter by room/i);
    await user.selectOptions(filterSelect, 'room-beta');

    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
  });
});
