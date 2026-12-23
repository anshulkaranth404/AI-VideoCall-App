import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../src/auth/AuthContext';
import { CallWorkspacePanel } from '../src/components/CallWorkspacePanel';
import { ControlDock } from '../src/components/ControlDock';
import { Header } from '../src/components/Header';
import { AdminPage } from '../src/pages/AdminPage';
import { JoinPage } from '../src/pages/JoinPage';
import { LandingPage } from '../src/pages/LandingPage';
import { PersonalSettingsPage } from '../src/pages/PersonalSettingsPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { TeamSettingsPage } from '../src/pages/TeamSettingsPage';

function makeMockStream() {
  const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
  const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
  return {
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [videoTrack],
    getTracks: () => [audioTrack, videoTrack],
  } as unknown as MediaStream;
}

describe('REQ-14: Frontend Auth, Admin, Team, Personal, Pre-Call Tool Selector & In-Call RBAC UX', () => {
  const originalFetch = globalThis.fetch;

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
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders email/password Sign In & Sign Up modal in Header when logged out, handles errors & non-email signup, and renders UserAvatar + account dropdown when signed in', async () => {
    const user = userEvent.setup();
    let signedIn = false;
    let signedInUser = {
      userId: 'u-test',
      email: 'testuser1',
      displayName: 'Test User 1',
      globalRole: 'member',
      teamId: null,
      isActive: true,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(
          JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/auth/login') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { email: string; password: string };
        if (body.password !== 'correct-pass') {
          return new Response(
            JSON.stringify({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } }),
            { status: 401 },
          );
        }
        signedIn = true;
        signedInUser = {
          userId: 'u-admin',
          email: body.email,
          displayName: 'Anshul Karanth',
          globalRole: 'admin',
          teamId: null,
          isActive: true,
        };
        return new Response(
          JSON.stringify({
            user: signedInUser,
            globalRole: 'admin',
            team: null,
            permissions: ['admin:manage_users', 'admin:manage_teams'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/auth/signup') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { email: string; password: string; displayName?: string };
        signedIn = true;
        signedInUser = {
          userId: 'u-new',
          email: body.email,
          displayName: body.displayName || body.email,
          globalRole: 'member',
          teamId: null,
          isActive: true,
        };
        return new Response(
          JSON.stringify({
            user: signedInUser,
            globalRole: 'member',
            team: null,
            permissions: ['personal:manage_tools'],
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/api/auth/me')) {
        if (!signedIn) {
          return new Response(
            JSON.stringify({ user: null, globalRole: 'guest', team: null, permissions: [] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            user: signedInUser,
            globalRole: signedInUser.globalRole,
            team: null,
            permissions:
              signedInUser.globalRole === 'admin'
                ? ['admin:manage_users', 'admin:manage_teams']
                : ['personal:manage_tools'],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const { unmount } = render(
      <MemoryRouter>
        <AuthProvider>
          <Header />
        </AuthProvider>
      </MemoryRouter>,
    );

    const signInBtn = await screen.findByRole('button', { name: /^Sign In$/i });
    const signUpBtn = screen.getByRole('button', { name: /^Sign Up$/i });
    expect(signUpBtn).toBeInTheDocument();

    await user.click(signInBtn);
    const dialog = await screen.findByRole('dialog');
    expect(screen.queryByRole('button', { name: /Continue with Google/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue with GitHub/i })).not.toBeInTheDocument();

    const emailInput = within(dialog).getByLabelText(/Email/i);
    expect(emailInput).toHaveAttribute('type', 'text');
    const passwordInput = within(dialog).getByLabelText(/Password/i);
    await user.type(emailInput, 'anshul.karanth@stl.tech');
    await user.type(passwordInput, 'wrong-pass');
    await user.click(within(dialog).getByRole('button', { name: /^Sign In$/i }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Invalid email or password');

    // Correct password signs admin in and closes modal
    await user.clear(passwordInput);
    await user.type(passwordInput, 'correct-pass');
    await user.click(within(dialog).getByRole('button', { name: /^Sign In$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('Anshul Karanth')).toBeInTheDocument();
    unmount();

    // Sign Up tab registers non-email identifier without HTML5 email validation
    signedIn = false;
    const signupMount = render(
      <MemoryRouter>
        <AuthProvider>
          <Header />
        </AuthProvider>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: /^Sign Up$/i }));
    const signupDialog = await screen.findByRole('dialog');
    expect(within(signupDialog).getByText(/Create your Aether Call account/i)).toBeInTheDocument();
    await user.type(within(signupDialog).getByLabelText(/Email/i), 'testuser1');
    await user.type(within(signupDialog).getByLabelText(/Display Name/i), 'Tester One');
    await user.type(within(signupDialog).getByLabelText(/Password/i), 'secret123');
    await user.click(within(signupDialog).getByRole('button', { name: /Create Account/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('Tester One')).toBeInTheDocument();
    signupMount.unmount();

    // Signed in with avatarUrl -> renders image avatar and dropdown menu
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(
          JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: {
              userId: 'u-owner',
              email: 'owner@acme.io',
              displayName: 'Olivia Owner',
              avatarUrl: 'https://example.com/olivia.png',
              globalRole: 'owner',
              teamId: 'team-1',
              isActive: true,
            },
            globalRole: 'owner',
            team: { teamId: 'team-1', name: 'Acme Eng' },
            permissions: ['team:manage_members', 'team:manage_tools', 'personal:manage_tools'],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const ownerMount = render(
      <MemoryRouter>
        <AuthProvider>
          <Header />
        </AuthProvider>
      </MemoryRouter>,
    );

    const avatarImg = await screen.findByRole('img', { name: /Olivia Owner/i });
    expect(avatarImg).toHaveAttribute('src', 'https://example.com/olivia.png');

    await user.click(screen.getByRole('button', { name: /Open account menu/i }));
    const menu = await screen.findByRole('menu');
    expect(menu).toBeInTheDocument();
    expect(screen.getByText('owner@acme.io')).toBeInTheDocument();
    expect(screen.getByText(/Acme Eng/i)).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Team/i })).toHaveAttribute('href', '/team');
    expect(screen.getByRole('menuitem', { name: /Settings/i })).toHaveAttribute('href', '/settings');
    expect(screen.getByRole('menuitem', { name: /Sign Out/i })).toBeInTheDocument();
    ownerMount.unmount();

    // Signed in without avatarUrl -> renders initials fallback
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(
          JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: {
              userId: 'u-admin',
              email: 'anshul.karanth@stl.tech',
              displayName: 'Anshul Karanth',
              globalRole: 'admin',
              teamId: null,
              isActive: true,
            },
            globalRole: 'admin',
            team: null,
            permissions: ['admin:manage_users', 'admin:manage_teams'],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthProvider>
          <Header />
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText('AK')).toBeInTheDocument();
  });

  it('opens AuthModal from SessionsPage when /api/sessions returns 401', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(
          JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({ user: null, globalRole: 'guest', team: null, permissions: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/sessions')) {
        return new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED' } }), { status: 401 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthProvider>
          <SessionsPage />
        </AuthProvider>
      </MemoryRouter>,
    );

    const signInPromptBtn = await screen.findByRole('button', { name: /Sign in to view sessions/i });
    await user.click(signInPromptBtn);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('allows admin to manage users and teams on AdminPage', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { userId: 'u-admin', email: 'root@acme.io', displayName: 'Root', globalRole: 'admin', teamId: null, isActive: true },
            globalRole: 'admin',
            team: null,
            permissions: ['admin:manage_users', 'admin:manage_teams'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/admin/users')) {
        return new Response(
          JSON.stringify({
            users: [{ userId: 'u-1', email: 'bob@acme.io', displayName: 'Bob', globalRole: 'member', teamId: null, isActive: true }],
            total: 1,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/admin/teams') && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ teams: [], total: 0 }), { status: 200 });
      }
      if (url.endsWith('/api/admin/teams') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ team: { teamId: 't-new', name: 'Core', ownerUserId: 'u-1' } }),
          { status: 201 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthProvider>
          <AdminPage />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('bob@acme.io')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/New team name/i), 'Core');
    await user.click(screen.getByRole('button', { name: /Create Team/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/teams',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('allows team owner to CRUD team members (name, number, email, teamName) and team MCP tools on TeamSettingsPage', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { userId: 'u-owner', email: 'owner@acme.io', displayName: 'Owner', globalRole: 'owner', teamId: 'team-1', isActive: true },
            globalRole: 'owner',
            team: { teamId: 'team-1', name: 'Acme Eng' },
            permissions: ['team:manage_members', 'team:manage_tools', 'team:manage_settings'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/teams/team-1')) {
        return new Response(
          JSON.stringify({
            team: {
              teamId: 'team-1',
              name: 'Acme Eng',
              ownerUserId: 'u-owner',
              settings: {
                enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
                aiBargeInEnabled: false,
                aiStandbyOnJoin: false,
                allowParticipantScreenShare: true,
                allowParticipantAiControl: true,
                defaultJoinRole: 'participant',
                locked: false,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/teams/team-1/members') && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ members: [], total: 0 }), { status: 200 });
      }
      if (url.endsWith('/api/teams/team-1/members') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            member: {
              memberId: 'm-1',
              teamId: 'team-1',
              teamName: 'Acme Eng',
              name: 'Dev User',
              number: '555-0199',
              email: 'dev@acme.io',
              userId: null,
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/api/teams/team-1/tools')) {
        return new Response(JSON.stringify({ tools: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthProvider>
          <TeamSettingsPage />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Acme Eng/i)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Member name/i), 'Dev User');
    await user.type(screen.getByPlaceholderText(/Phone number/i), '555-0199');
    await user.type(screen.getByPlaceholderText(/Member email/i), 'dev@acme.io');
    await user.click(screen.getByRole('button', { name: /Add Member/i }));

    expect(await screen.findByText('dev@acme.io')).toBeInTheDocument();
    expect(screen.getByText('555-0199')).toBeInTheDocument();
  });

  it('allows any authenticated user to manage Personal Settings & Personal MCP tools on PersonalSettingsPage', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { userId: 'u-mem', email: 'mem@acme.io', displayName: 'Member', globalRole: 'member', teamId: 'team-1', isActive: true },
            globalRole: 'member',
            team: { teamId: 'team-1', name: 'Acme Eng' },
            permissions: ['personal:manage_tools', 'personal:manage_settings'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/me/settings')) {
        return new Response(
          JSON.stringify({
            settings: {
              enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
              aiBargeInEnabled: false,
              aiStandbyOnJoin: false,
              allowParticipantScreenShare: true,
              allowParticipantAiControl: true,
              defaultJoinRole: 'participant',
              locked: false,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/me/tools') && (!init || !init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ tools: [] }), { status: 200 });
      }
      if (url.endsWith('/api/me/tools') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            tool: {
              configId: 'pt-1',
              scope: 'personal',
              ownerId: 'u-mem',
              name: 'My Notion',
              transport: 'http',
              url: 'https://mcp.example.com/notion',
              hasHeaders: false,
              enabled: true,
            },
          }),
          { status: 201 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthProvider>
          <PersonalSettingsPage />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Personal Settings/i)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Tool name/i), 'My Notion');
    await user.type(screen.getByPlaceholderText(/https:\/\/\.\.\./i), 'https://mcp.example.com/notion');
    await user.click(screen.getByRole('button', { name: /Add Personal MCP/i }));

    expect(await screen.findByText('My Notion')).toBeInTheDocument();
  });

  it('shows personal pre-call tool selector on JoinPage for personal meeting creators without exposing team tools', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { userId: 'u-mem', email: 'mem@acme.io', displayName: 'Member', globalRole: 'member', teamId: 'team-1', isActive: true },
            globalRole: 'member',
            team: { teamId: 'team-1', name: 'Acme Eng' },
            permissions: ['personal:manage_tools'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/rooms/abc-defg-hij/status')) {
        return new Response(
          JSON.stringify({
            roomId: 'abc-defg-hij',
            exists: false,
            participantCount: 0,
            participants: [],
            aiState: 'absent',
            maxParticipants: 8,
            meetingType: 'personal',
            teamId: null,
            ownerUserId: 'u-mem',
            locked: false,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/me/tools')) {
        return new Response(
          JSON.stringify({
            tools: [
              {
                configId: 'pt-1',
                scope: 'personal',
                ownerId: 'u-mem',
                name: 'My Personal Search',
                transport: 'http',
                url: 'https://mcp.example.com/search',
                hasHeaders: false,
                enabled: true,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/rooms/abc-defg-hij/precall-tools') && init?.method === 'PATCH') {
        return new Response(JSON.stringify({ selectedToolConfigIds: ['pt-1'] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/room/abc-defg-hij']}>
        <AuthProvider>
          <JoinPage
            roomId="abc-defg-hij"
            dependencies={{
              createNoiseCanceller: () => ({
                init: async (s) => s,
                replaceInputStream: (s) => s,
                getStatus: () => ({ mode: 'idle', enabled: true, fallbackReason: null }),
                getOutputStream: () => null,
                dispose: async () => undefined,
              }),
              createMicMeter: () => ({
                start: async () => undefined,
                stop: () => undefined,
              }),
            }}
          />
        </AuthProvider>
      </MemoryRouter>,
    );

    const toolCheckbox = await screen.findByLabelText(/My Personal Search/i);
    await user.click(toolCheckbox);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/rooms/abc-defg-hij/precall-tools',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ selectedToolConfigIds: ['pt-1'] }),
        }),
      );
    });
  });

  it('gates ControlDock and CallWorkspacePanel controls based on room permissions', () => {
    const { rerender } = render(
      <ControlDock
        micMuted={true}
        camOff={true}
        screenSharing={false}
        aiState="absent"
        canPublishAudio={false}
        canPublishVideo={false}
        canPublishScreen={false}
        canControlAi={false}
        onToggleMic={vi.fn()}
        onToggleCam={vi.fn()}
        onToggleScreenShare={vi.fn()}
        onToggleAiAgent={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /Unmute microphone/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Enable camera/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Share screen/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Add AI Agent/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /End meeting for all/i })).not.toBeInTheDocument();

    rerender(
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
        onEndMeeting={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /End meeting for all/i })).toBeInTheDocument();

    render(
      <CallWorkspacePanel
        open={true}
        artifacts={[
          {
            id: 'art-1',
            kind: 'card',
            title: 'Summary',
            sourceTool: 'generate_card',
            createdAt: 100,
          },
        ]}
        canDismissArtifacts={false}
        onClose={vi.fn()}
        onDismissArtifact={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Dismiss/i })).not.toBeInTheDocument();
  });

  it('hides Past Sessions links on LandingPage and JoinPage when auth is enabled and user is logged out, and shows them when signed in', async () => {
    const stubJoinDeps = {
      createNoiseCanceller: () => ({
        init: async (s: MediaStream) => s,
        replaceInputStream: (s: MediaStream) => s,
        getStatus: () => ({ mode: 'idle' as const, enabled: true, fallbackReason: null }),
        getOutputStream: () => null,
        dispose: async () => undefined,
      }),
      createMicMeter: () => ({
        start: async () => undefined,
        stop: () => undefined,
      }),
    };

    const unauthFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401 });
      }
      if (url.endsWith('/api/rooms/abc-defg-hij/status')) {
        return new Response(
          JSON.stringify({
            roomId: 'abc-defg-hij',
            exists: false,
            participantCount: 0,
            participants: [],
            aiState: 'absent',
            maxParticipants: 8,
            meetingType: 'personal',
            teamId: null,
            ownerUserId: null,
            locked: false,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    globalThis.fetch = unauthFetchMock as unknown as typeof fetch;

    const landingUnauth = render(
      <MemoryRouter initialEntries={['/']}>
        <AuthProvider>
          <LandingPage />
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Sign in/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('link', { name: /Past Sessions/i })).not.toBeInTheDocument();
    landingUnauth.unmount();

    const joinUnauth = render(
      <MemoryRouter initialEntries={['/room/abc-defg-hij']}>
        <AuthProvider>
          <JoinPage roomId="abc-defg-hij" dependencies={stubJoinDeps} />
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Sign in/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('link', { name: /Past Sessions/i })).not.toBeInTheDocument();
    joinUnauth.unmount();

    const authFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true, authMode: 'local' }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { userId: 'u-mem', email: 'mem@acme.io', displayName: 'Member', globalRole: 'member', teamId: 'team-1', isActive: true },
            globalRole: 'member',
            team: { teamId: 'team-1', name: 'Acme Eng' },
            permissions: ['personal:manage_tools'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/rooms/abc-defg-hij/status')) {
        return new Response(
          JSON.stringify({
            roomId: 'abc-defg-hij',
            exists: false,
            participantCount: 0,
            participants: [],
            aiState: 'absent',
            maxParticipants: 8,
            meetingType: 'personal',
            teamId: null,
            ownerUserId: 'u-mem',
            locked: false,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    globalThis.fetch = authFetchMock as unknown as typeof fetch;

    const landingAuth = render(
      <MemoryRouter initialEntries={['/']}>
        <AuthProvider>
          <LandingPage />
        </AuthProvider>
      </MemoryRouter>,
    );

    const landingPastSessions = await screen.findByRole('link', { name: /Past Sessions/i });
    expect(landingPastSessions).toHaveAttribute('href', '/sessions');
    landingAuth.unmount();

    const joinAuth = render(
      <MemoryRouter initialEntries={['/room/abc-defg-hij']}>
        <AuthProvider>
          <JoinPage roomId="abc-defg-hij" dependencies={stubJoinDeps} />
        </AuthProvider>
      </MemoryRouter>,
    );

    const joinPastSessions = await screen.findByRole('link', { name: /Past Sessions/i });
    expect(joinPastSessions).toHaveAttribute('href', '/sessions');
    joinAuth.unmount();
  });
});
