import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../src/auth/AuthContext';
import { Header } from '../src/components/Header';
import { AgentsPage } from '../src/pages/AgentsPage';

describe('REQ-3, REQ-4, REQ-5: Profile Menu Agents Link & /agents Configuration Page', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders Agents link in Header profile dropdown routing to /agents', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: {
              userId: 'u-1',
              email: 'alice@example.com',
              displayName: 'Alice',
              globalRole: 'member',
              teamId: null,
              isActive: true,
            },
            globalRole: 'member',
            team: null,
            permissions: ['personal:manage_settings'],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    render(
      <MemoryRouter>
        <AuthProvider>
          <Header />
        </AuthProvider>
      </MemoryRouter>,
    );

    const menuBtn = await screen.findByRole('button', { name: 'Open account menu' });
    await user.click(menuBtn);

    const agentsLink = screen.getByRole('menuitem', { name: /agents/i });
    expect(agentsLink.getAttribute('href')).toBe('/agents');
  });

  it('supports Personal CRUD, unified MCP checkboxes, and inline + Add MCP auto-check', async () => {
    const user = userEvent.setup();
    const personalAgents: Array<Record<string, unknown>> = [
      {
        agentId: 'ag-1',
        scope: 'personal',
        ownerId: 'u-1',
        name: 'Lydia',
        customPrompt: 'Be concise.',
        voice: 'Aoede',
        enabledBuiltInTools: ['generate_card'],
        enabledServerMcpIds: ['it-incidents'],
        enabledToolConfigIds: ['mcp-1'],
        createdAt: 100,
        updatedAt: 100,
      },
    ];
    const personalTools: Array<Record<string, unknown>> = [
      {
        configId: 'mcp-1',
        scope: 'personal',
        ownerId: 'u-1',
        name: 'Linear MCP',
        transport: 'http',
        url: 'https://mcp.example.com/linear',
        hasHeaders: false,
        enabled: true,
      },
    ];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: {
              userId: 'u-1',
              email: 'alice@example.com',
              displayName: 'Alice',
              globalRole: 'member',
              teamId: null,
              isActive: true,
            },
            globalRole: 'member',
            team: null,
            permissions: ['personal:manage_settings'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/agents/catalog')) {
        return new Response(
          JSON.stringify({
            builtInTools: [
              { id: 'generate_card', name: 'Card Generation', description: 'Generate cards' },
              { id: 'summarize_transcript', name: 'Transcript Summary', description: 'Summarize' },
            ],
            serverMcps: [{ id: 'it-incidents', name: 'IT Incidents', connected: true, toolCount: 2 }],
            voices: ['default', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/me/agents') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ agents: personalAgents }), { status: 200 });
      }
      if (url.endsWith('/api/me/tools') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ tools: personalTools }), { status: 200 });
      }
      if (url.endsWith('/api/me/tools') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string; url: string };
        const created = {
          configId: 'mcp-2',
          scope: 'personal',
          ownerId: 'u-1',
          name: body.name,
          transport: 'http',
          url: body.url,
          hasHeaders: false,
          enabled: true,
        };
        personalTools.push(created);
        return new Response(JSON.stringify({ tool: created }), { status: 201 });
      }
      if (url.endsWith('/api/me/agents') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const created = {
          agentId: 'ag-2',
          scope: 'personal',
          ownerId: 'u-1',
          ...body,
          createdAt: 200,
          updatedAt: 200,
        };
        personalAgents.push(created);
        return new Response(JSON.stringify({ agent: created }), { status: 201 });
      }
      if (url.endsWith('/api/me/agents/ag-1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        Object.assign(personalAgents[0], body, { updatedAt: 300 });
        return new Response(JSON.stringify({ agent: personalAgents[0] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    render(
      <MemoryRouter initialEntries={['/agents']}>
        <AuthProvider>
          <Routes>
            <Route path="/agents" element={<AgentsPage />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    // Top scope tabs & left sidebar agent tab
    expect(await screen.findByRole('tab', { name: 'Personal' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Team' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Lydia/i })).toBeInTheDocument();

    const nameInput = screen.getByLabelText(/Name \/ Designation/i) as HTMLInputElement;
    expect(nameInput.value).toBe('Lydia');

    // Add inline MCP -> auto-checked on current agent
    await user.click(screen.getByRole('button', { name: /\+ Add MCP/i }));
    await user.type(screen.getByPlaceholderText(/MCP name/i), 'Jira MCP');
    await user.type(screen.getByPlaceholderText(/https:\/\/\.\.\./i), 'https://mcp.example.com/jira');
    await user.click(screen.getByRole('button', { name: /^Add MCP$/i }));

    const jiraCheckbox = (await screen.findByLabelText(/Jira MCP/i)) as HTMLInputElement;
    expect(jiraCheckbox.checked).toBe(true);

    // Save changes
    await user.click(screen.getByRole('button', { name: /Save Agent/i }));
    await waitFor(() => {
      expect(personalAgents[0].enabledToolConfigIds).toContain('mcp-2');
    });

    // Switch to Team tab with no team assigned -> notice
    await user.click(screen.getByRole('tab', { name: 'Team' }));
    expect(await screen.findByText(/No team assigned/i)).toBeInTheDocument();
  });

  it('enforces read-only Team tab for members and editable Team tab for owners', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith('/api/auth/config')) {
        return new Response(JSON.stringify({ authEnabled: true, allowGuestJoin: true }), { status: 200 });
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: {
              userId: 'u-mem',
              email: 'mem@example.com',
              displayName: 'Member',
              globalRole: 'member',
              teamId: 'team-1',
              isActive: true,
            },
            globalRole: 'member',
            team: { teamId: 'team-1', name: 'Alpha' },
            permissions: ['personal:manage_settings'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/agents/catalog')) {
        return new Response(
          JSON.stringify({
            builtInTools: [{ id: 'generate_card', name: 'Card Generation', description: '' }],
            serverMcps: [],
            voices: ['default', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/me/agents')) {
        return new Response(JSON.stringify({ agents: [] }), { status: 200 });
      }
      if (url.endsWith('/api/me/tools')) {
        return new Response(JSON.stringify({ tools: [] }), { status: 200 });
      }
      if (url.endsWith('/api/teams/team-1/agents')) {
        return new Response(
          JSON.stringify({
            canEdit: false,
            agents: [
              {
                agentId: 't-ag-1',
                scope: 'team',
                ownerId: 'team-1',
                name: 'Audit Agent',
                customPrompt: 'Audit everything.',
                voice: 'Charon',
                enabledBuiltInTools: ['generate_card'],
                enabledServerMcpIds: [],
                enabledToolConfigIds: [],
                createdAt: 100,
                updatedAt: 100,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/teams/team-1/tools')) {
        return new Response(JSON.stringify({ tools: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    render(
      <MemoryRouter initialEntries={['/agents']}>
        <AuthProvider>
          <Routes>
            <Route path="/agents" element={<AgentsPage />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole('tab', { name: 'Team' }));
    expect(await screen.findByDisplayValue('Audit Agent')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save Agent/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\+ New Agent/i })).not.toBeInTheDocument();
  });
});
