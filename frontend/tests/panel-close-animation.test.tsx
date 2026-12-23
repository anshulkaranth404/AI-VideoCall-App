import fs from 'node:fs';
import path from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinPage } from '../src/pages/JoinPage';
import type { SignalingClient, SignalingEvents } from '../src/webrtc/signaling';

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

function setupCallRender() {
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
      sessionId: 'sess-close-anim-1',
      artifacts: [],
      transcript: [],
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

  const rendered = render(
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

  return { emitEvent, ...rendered };
}

async function enterCall() {
  const user = userEvent.setup();
  const setup = setupCallRender();
  await user.type(screen.getByLabelText(/display name/i), 'Alice');
  await user.click(screen.getByRole('button', { name: /enter call/i }));
  await waitFor(() => expect(screen.getByTestId('active-call-view')).toBeInTheDocument());
  return { user, ...setup };
}

describe('Reverse Bubble-Collapse Panel Close Animations', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => makeMockStream()),
        enumerateDevices: vi.fn(async () => []),
      },
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('REQ-1: index.css defines panel-collapse-to-bubble, collapse classes for left/right, and disables them in prefers-reduced-motion', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/index.css'), 'utf8');
    expect(css).toContain('@keyframes panel-collapse-to-bubble');
    expect(css).toContain('.animate-panel-collapse-left');
    expect(css).toContain('.animate-panel-collapse-right');
    expect(css).toMatch(/\.animate-panel-collapse-left\s*\{[^}]*transform-origin:\s*left center/);
    expect(css).toMatch(/\.animate-panel-collapse-right\s*\{[^}]*transform-origin:\s*right center/);
    expect(css).toMatch(
      /prefers-reduced-motion:\s*reduce[\s\S]*animate-panel-collapse-left[\s\S]*animate-panel-collapse-right/,
    );
  });

  it('REQ-2: closing left CallTranscriptPanel plays animate-panel-collapse-left until animationend before restoring toggle button', async () => {
    const { user } = await enterCall();

    await user.click(screen.getByTestId('transcript-toggle-button'));
    const panel = await waitFor(() => screen.getByTestId('call-transcript-panel'));
    expect(panel.className).toContain('animate-panel-expand-left');

    await user.click(screen.getByRole('button', { name: /close transcript panel/i }));

    // Remains mounted with collapse class during animation
    const closingPanel = screen.getByTestId('call-transcript-panel');
    expect(closingPanel.className).toContain('animate-panel-collapse-left');
    expect(closingPanel.className).not.toContain('animate-panel-expand-left');
    expect(screen.queryByTestId('transcript-toggle-button')).not.toBeInTheDocument();

    // animationend finishes close immediately
    fireEvent.animationEnd(closingPanel);
    await waitFor(() => {
      expect(screen.queryByTestId('call-transcript-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('transcript-toggle-button')).toBeInTheDocument();
    });
  });

  it('REQ-3: closing right CallWorkspacePanel plays animate-panel-collapse-right until animationend before restoring toggle button', async () => {
    const { user } = await enterCall();

    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    const panel = await waitFor(() => screen.getByTestId('call-workspace-panel'));
    expect(panel.className).toContain('animate-panel-expand-right');

    await user.click(screen.getByRole('button', { name: /close workspace panel/i }));

    const closingPanel = screen.getByTestId('call-workspace-panel');
    expect(closingPanel.className).toContain('animate-panel-collapse-right');
    expect(closingPanel.className).not.toContain('animate-panel-expand-right');
    expect(screen.queryByTestId('workspace-collapsed-panel')).not.toBeInTheDocument();

    fireEvent.animationEnd(closingPanel);
    await waitFor(() => {
      expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('workspace-collapsed-panel')).toBeInTheDocument();
    });
  });

  it('REQ-4: mutual-exclusion switch collapses active sidebar before opening opposite sidebar, and switches immediately under prefers-reduced-motion', async () => {
    const { user } = await enterCall();

    await user.click(screen.getByTestId('transcript-toggle-button'));
    await waitFor(() => expect(screen.getByTestId('call-transcript-panel')).toBeInTheDocument());

    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    const closingTranscript = screen.getByTestId('call-transcript-panel');
    expect(closingTranscript.className).toContain('animate-panel-collapse-left');
    expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();

    fireEvent.animationEnd(closingTranscript);
    await waitFor(() => {
      expect(screen.queryByTestId('call-transcript-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument();
    });

    // Enable prefers-reduced-motion: switch happens immediately without collapse animation wait
    vi.mocked(window.matchMedia).mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    await user.click(screen.getByTestId('transcript-toggle-button'));
    expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('call-transcript-panel').className).toContain(
      'animate-panel-expand-left',
    );
  });

  it('REQ-5 & Edge Cases: counts artifact arriving while Workspace is closing and cleans up fallback timer on leave/unmount', async () => {
    const { user, emitEvent, unmount } = await enterCall();

    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    await waitFor(() => expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /close workspace panel/i }));
    expect(screen.getByTestId('call-workspace-panel').className).toContain(
      'animate-panel-collapse-right',
    );

    // Unseen artifact arrives while workspace is collapsing -> badge counts it
    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-while-closing',
          kind: 'card',
          title: 'Arrived While Closing',
          sourceTool: 'generate_card',
          createdAt: Date.now(),
        },
      });
    });

    // Fallback timer (340ms) finishes close automatically even without animationend event
    await waitFor(
      () => {
        expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();
        expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
      },
      { timeout: 1000 },
    );

    // Open again, start closing, then unmount cleanly without errors
    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    await waitFor(() => expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /close workspace panel/i }));
    unmount();
  });
});
