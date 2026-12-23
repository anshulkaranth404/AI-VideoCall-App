import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../src/App';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('REQ-9: Frontend app shell, routing & COOP/COEP Vite config', () => {
  it('REQ-9: vite.config.ts sets COOP/COEP headers for WASM SIMD and backend proxies', async () => {
    const viteRaw = await fs.readFile(path.join(frontendRoot, 'vite.config.ts'), 'utf8');
    expect(viteRaw).toContain("'Cross-Origin-Opener-Policy': 'same-origin'");
    expect(viteRaw).toContain("'Cross-Origin-Embedder-Policy': 'require-corp'");
    expect(viteRaw).toContain("'/socket.io'");
    expect(viteRaw).toContain("'/health'");
  });

  it('REQ-9: routes / to LandingPage, /room/:roomId to JoinPage, removes /join, and unknown paths fallback to /', () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('landing-page')).toBeInTheDocument();
    unmount();

    const roomRender = render(
      <MemoryRouter initialEntries={['/room/test-room']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('join-page')).toBeInTheDocument();
    roomRender.unmount();

    const legacyJoinRender = render(
      <MemoryRouter initialEntries={['/join']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('landing-page')).toBeInTheDocument();
    legacyJoinRender.unmount();

    render(
      <MemoryRouter initialEntries={['/unknown-route']}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('landing-page')).toBeInTheDocument();
  });
});
