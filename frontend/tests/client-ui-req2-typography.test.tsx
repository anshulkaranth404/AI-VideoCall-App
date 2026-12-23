import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinPage } from '../src/pages/JoinPage';
import { LandingPage } from '../src/pages/LandingPage';
import { ThemeProvider } from '../src/theme/ThemeContext';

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

describe('REQ-2: Distinct editorial typography on LandingPage and clean professional typography on JoinPage', () => {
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

  it('REQ-2: index.html loads Fraunces, DM Sans, Plus Jakarta Sans, and Inter and index.css defines font utilities', async () => {
    const htmlRaw = await fs.readFile(path.join(frontendRoot, 'index.html'), 'utf8');
    expect(htmlRaw).toContain('Fraunces');
    expect(htmlRaw).toContain('DM+Sans');
    expect(htmlRaw).toContain('Plus+Jakarta+Sans');
    expect(htmlRaw).toContain('Inter');

    const cssRaw = await fs.readFile(path.join(frontendRoot, 'src', 'styles', 'index.css'), 'utf8');
    expect(cssRaw).toMatch(/\.font-landing-display[\s\S]*?Fraunces/);
    expect(cssRaw).toMatch(/\.font-landing-body[\s\S]*?DM Sans/);
    expect(cssRaw).toMatch(/\.font-ui-display[\s\S]*?Plus Jakarta Sans/);
    expect(cssRaw).toMatch(/\.font-ui-body[\s\S]*?Inter/);
  });

  it('REQ-2: LandingPage uses editorial Fraunces + DM Sans typography', () => {
    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <LandingPage />
        </MemoryRouter>
      </ThemeProvider>,
    );

    const landingRoot = screen.getByTestId('landing-page');
    expect(landingRoot).toHaveAttribute('data-typography', 'editorial');
    expect(landingRoot.className).toContain('font-landing-body');

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.className).toContain('font-landing-display');
  });

  it('REQ-2: JoinPage pre-join lobby and active call use clean professional Plus Jakarta Sans + Inter typography', async () => {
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

    const joinRoot = screen.getByTestId('join-page');
    expect(joinRoot).toHaveAttribute('data-typography', 'professional');
    expect(joinRoot.className).toContain('font-ui-body');

    const lobbyHeading = screen.getByRole('heading', { level: 1 });
    expect(lobbyHeading.className).toContain('font-ui-display');

    await user.type(screen.getByLabelText(/display name/i), 'Anshul');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });

    const activeCallRoot = screen.getByTestId('active-call-view');
    expect(activeCallRoot).toHaveAttribute('data-typography', 'professional');
    expect(activeCallRoot.className).toContain('font-ui-body');
  });
});
