import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../src/App';
import { JoinPage } from '../src/pages/JoinPage';
import { THEME_STORAGE_KEY, ThemeProvider } from '../src/theme/ThemeContext';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMockStream() {
  const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
  const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
  return {
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [videoTrack],
    getTracks: () => [audioTrack, videoTrack],
  } as unknown as MediaStream;
}

describe('REQ-1: Light/Dark mode toggle with Light mode default', () => {
  beforeEach(() => {
    const stream = makeMockStream();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => stream),
        enumerateDevices: vi.fn(async () => [
          { deviceId: 'mic-1', kind: 'audioinput', label: 'Studio Mic', groupId: '1' },
          { deviceId: 'cam-1', kind: 'videoinput', label: 'HD Webcam', groupId: '2' },
        ]),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('REQ-1: index.html does not hardcode dark mode and index.css enables Tailwind class dark variant', async () => {
    const htmlRaw = await fs.readFile(path.join(frontendRoot, 'index.html'), 'utf8');
    expect(htmlRaw).not.toMatch(/<html[^>]*class=["'][^"']*\bdark\b/i);
    expect(htmlRaw).not.toContain('bg-[#0B0F17]');

    const cssRaw = await fs.readFile(path.join(frontendRoot, 'src', 'styles', 'index.css'), 'utf8');
    expect(cssRaw).toContain('@custom-variant dark (&:where(.dark, .dark *));');
  });

  it('REQ-1: defaults to light mode when localStorage is empty or invalid and toggles smoothly with persistence', async () => {
    const user = userEvent.setup();

    localStorage.setItem(THEME_STORAGE_KEY, 'system');

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');

    const toggleToDark = screen.getByRole('button', { name: /switch to dark mode/i });
    await user.click(toggleToDark);

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    const toggleToLight = screen.getByRole('button', { name: /switch to light mode/i });
    await user.click(toggleToLight);

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });

  it('REQ-1: restores dark mode from localStorage on mount', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('button', { name: /switch to light mode/i })).toBeInTheDocument();
  });

  it('REQ-1: provides theme toggle on /join pre-join lobby and in active call view', async () => {
    const user = userEvent.setup();

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/room/test-room']}>
          <JoinPage
            roomId="test-room"
            dependencies={{
              createNoiseCanceller: () => ({
                init: vi.fn(async (s) => s),
                replaceInputStream: vi.fn((s) => s),
                resume: vi.fn(async () => undefined),
                getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
                getOutputStream: () => makeMockStream(),
                dispose: vi.fn(async () => undefined),
              }),
              createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
              createSignalingClient: () =>
                ({
                  connectAndJoin: vi.fn(async () => ({
                    peerId: 'peer-1',
                    rtpCapabilities: { codecs: [] },
                    peers: [],
                    existingProducers: [],
                    aiState: 'absent' as const,
                  })),
                  on: vi.fn(),
                  off: vi.fn(),
                  leave: vi.fn(async () => undefined),
                  disconnect: vi.fn(),
                  inviteAi: vi.fn(),
                  removeAi: vi.fn(),
                  sendVideoFrame: vi.fn(),
                }) as never,
              createMediasoupClient: () =>
                ({
                  init: vi.fn(async () => undefined),
                  startMedia: vi.fn(async () => undefined),
                  dispose: vi.fn(async () => undefined),
                }) as never,
            }}
          />
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(screen.getByTestId('prejoin-lobby')).toBeInTheDocument();
    const lobbyToggle = screen.getByRole('button', { name: /switch to dark mode/i });
    await user.click(lobbyToggle);
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    await user.type(screen.getByLabelText(/display name/i), 'Anshul');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });

    const activeCallToggle = screen.getByRole('button', { name: /switch to light mode/i });
    await user.click(activeCallToggle);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('REQ-1: degrades gracefully to light mode when localStorage throws', async () => {
    const user = userEvent.setup();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>,
    );

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');

    const toggle = screen.getByRole('button', { name: /switch to dark mode/i });
    await user.click(toggle);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
