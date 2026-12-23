import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiAgentTile } from '../src/components/AiAgentTile';
import { ControlDock } from '../src/components/ControlDock';
import { ParticipantTile } from '../src/components/ParticipantTile';
import { VideoGrid } from '../src/components/VideoGrid';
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

describe('REQ-6: Professional GPU-composited animations & prefers-reduced-motion support', () => {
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

  it('REQ-6: index.css defines keyframe animations, animation classes, and prefers-reduced-motion fallback', async () => {
    const cssRaw = await fs.readFile(path.join(frontendRoot, 'src', 'styles', 'index.css'), 'utf8');
    expect(cssRaw).toContain('@keyframes fade-up');
    expect(cssRaw).toContain('@keyframes dock-in');
    expect(cssRaw).toContain('@keyframes tile-in');
    expect(cssRaw).toContain('@keyframes eq-bar');
    expect(cssRaw).toContain('@keyframes ambient-float');
    expect(cssRaw).toContain('.animate-fade-up');
    expect(cssRaw).toContain('.animate-dock-in');
    expect(cssRaw).toContain('.animate-tile-in');
    expect(cssRaw).toContain('.animate-eq-bar');
    expect(cssRaw).toContain('.animate-ambient-float');
    expect(cssRaw).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it('REQ-6: LandingPage applies ambient float glow and staggered fade-up entrance animations', () => {
    const { container } = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <LandingPage />
        </MemoryRouter>
      </ThemeProvider>,
    );

    const ambient = container.querySelector('[aria-hidden="true"].animate-ambient-float');
    expect(ambient).not.toBeNull();

    const fadeUps = container.querySelectorAll('.animate-fade-up');
    expect(fadeUps.length).toBeGreaterThanOrEqual(4);
  });

  it('REQ-6: JoinPage lobby applies fade-up entrance animations to preview and lobby form', () => {
    const { container } = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/room/test-room']}>
          <JoinPage
            roomId="test-room"
            dependencies={{
              createNoiseCanceller: () => ({
                init: vi.fn(async (s) => s),
                replaceInputStream: vi.fn((s) => s),
                getStatus: () => ({ mode: 'active', enabled: true, fallbackReason: null }),
                getOutputStream: () => makeMockStream(),
                dispose: vi.fn(async () => undefined),
              }),
              createMicMeter: () => ({ start: vi.fn(), stop: vi.fn() }),
              createSoundEffects: () => ({ play: vi.fn(), dispose: vi.fn() }),
            }}
          />
        </MemoryRouter>
      </ThemeProvider>,
    );

    const lobby = screen.getByTestId('prejoin-lobby');
    expect(lobby.querySelectorAll('.animate-fade-up').length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('form.animate-fade-up')).not.toBeNull();
  });

  it('REQ-6: Call UI components apply dock-in, tile-in, and speaking equalizer animations', () => {
    const { container } = render(
      <div>
        <VideoGrid
          participants={[{ peerId: 'p1', displayName: 'Anshul', isLocal: true }]}
          activeSpeakerId="p1"
          aiState="speaking"
          screenShare={{ peerId: 'p1', displayName: 'Anshul', stream: null }}
        />
        <ParticipantTile peerId="p2" displayName="Elena" />
        <AiAgentTile aiState="speaking" />
        <ControlDock
          micMuted={false}
          camOff={false}
          screenSharing={false}
          aiState="speaking"
          onToggleMic={vi.fn()}
          onToggleCam={vi.fn()}
          onToggleScreenShare={vi.fn()}
          onToggleAiAgent={vi.fn()}
          onLeave={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByTestId('screen-share-stage').className).toContain('animate-tile-in');
    expect(screen.getByTestId('participant-tile-p2').className).toContain('animate-tile-in');

    const aiTiles = screen.getAllByTestId('ai-agent-tile');
    expect(aiTiles[0].className).toContain('animate-tile-in');
    expect(aiTiles[0].querySelectorAll('.animate-eq-bar').length).toBeGreaterThanOrEqual(5);

    expect(container.querySelector('.animate-dock-in')).not.toBeNull();
  });
});
