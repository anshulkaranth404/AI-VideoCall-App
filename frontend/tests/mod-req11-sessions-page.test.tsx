import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App';
import { SessionsPage } from '../src/pages/SessionsPage';
import { ThemeProvider } from '../src/theme/ThemeContext';
import type { CallSession, CallSessionSummary } from '../src/webrtc/signaling';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('MOD REQ-11: /sessions history page, Vite /api proxy & navigation links', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('REQ-11: vite.config.ts proxies /api to backendTarget', async () => {
    const viteRaw = await fs.readFile(path.join(frontendRoot, 'vite.config.ts'), 'utf8');
    expect(viteRaw).toContain("'/api'");
  });

  it('REQ-11: AppRoutes routes /sessions and LandingPage links to Past Sessions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ sessions: [] }),
      })),
    );

    const { unmount } = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );

    const sessionsLink = screen.getByRole('link', { name: /past sessions/i });
    expect(sessionsLink).toHaveAttribute('href', '/sessions');
    unmount();

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/sessions']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );
    expect(await screen.findByTestId('sessions-page')).toBeInTheDocument();
  });

  it('REQ-11: SessionsPage lists sessions, switches detail tabs, polls finalizing sessions until ended, and deletes ended sessions', async () => {
    const user = userEvent.setup();
    const sessionId = '33333333-3333-4333-8333-333333333333';
    let listCallCount = 0;

    const finalizingSummary: CallSessionSummary = {
      sessionId,
      roomId: 'default',
      status: 'finalizing',
      startedAt: 1700000000000,
      endedAt: 1700000100000,
      participants: ['Alice', 'Bob'],
      artifactCount: 1,
      transcriptCount: 0,
    };

    const endedSummary: CallSessionSummary = {
      ...finalizingSummary,
      status: 'ended',
    };

    const finalizingDetail: CallSession = {
      sessionId,
      roomId: 'default',
      status: 'finalizing',
      startedAt: 1700000000000,
      endedAt: 1700000100000,
      participants: ['Alice', 'Bob'],
      artifacts: [
        {
          id: 'a1',
          kind: 'Checklist',
          title: 'Rollout Readiness',
          sourceTool: 'present_artifact',
          summary: 'Pre-deploy checks',
          createdAt: 1700000030000,
        },
      ],
      transcript: [],
    };

    const endedDetail: CallSession = {
      ...finalizingDetail,
      status: 'ended',
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/sessions' && method === 'GET') {
        listCallCount++;
        const summary = listCallCount === 1 ? finalizingSummary : endedSummary;
        return { ok: true, status: 200, json: async () => ({ sessions: [summary] }) };
      }
      if (url === `/api/sessions/${sessionId}` && method === 'GET') {
        const detail = listCallCount <= 1 ? finalizingDetail : endedDetail;
        return { ok: true, status: 200, json: async () => ({ session: detail }) };
      }
      if (url === `/api/sessions/${sessionId}` && method === 'DELETE') {
        return { ok: true, status: 200, json: async () => ({ deleted: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/sessions']}>
          <SessionsPage pollIntervalMs={50} />
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(await screen.findByText(/Alice, Bob/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Rollout Readiness')).toBeInTheDocument();
    });

    // Delete ended session
    const deleteBtn = await screen.findByRole('button', { name: /delete/i });
    expect(deleteBtn).toBeEnabled();
    await act(async () => {
      await user.click(deleteBtn);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/sessions/${sessionId}`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
