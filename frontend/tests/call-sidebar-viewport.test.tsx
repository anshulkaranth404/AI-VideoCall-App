import { act, render, screen, waitFor } from '@testing-library/react';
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
      sessionId: 'sess-ui-1',
      artifacts: [],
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

  return { emitEvent };
}

describe('Right-side Artifacts Sidebar & Viewport-Locked Call Layout', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => makeMockStream()),
        enumerateDevices: vi.fn(async () => []),
      },
    });
  });

  it('REQ-1 & REQ-4: active call view is viewport-locked (h-screen overflow-hidden) with in-flow ControlDock', async () => {
    const user = userEvent.setup();
    setupCallRender();

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    const callView = await waitFor(() => screen.getByTestId('active-call-view'));
    expect(callView.className).toContain('h-screen');
    expect(callView.className).toContain('overflow-hidden');
    expect(callView.className).not.toContain('min-h-screen');

    const dock = screen.getByRole('navigation', { name: /call controls/i });
    expect(dock.className).not.toContain('fixed');
    expect(dock.className).toContain('shrink-0');
    expect(screen.queryByRole('button', { name: /workspace/i })).not.toBeInTheDocument();
  });

  it('REQ-2 & REQ-3: collapsed panel sits right of video feed, opens inline sidebar on click, and isolates scrolling to artifacts list', async () => {
    const user = userEvent.setup();
    const { emitEvent } = setupCallRender();

    await user.type(screen.getByLabelText(/display name/i), 'Alice');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    const stage = await waitFor(() => screen.getByTestId('call-stage'));
    expect(stage.className).toContain('flex');
    expect(stage.className).toContain('min-h-0');
    expect(stage.className).toContain('overflow-hidden');

    const collapsedPanel = screen.getByTestId('workspace-collapsed-panel');
    expect(stage.contains(collapsedPanel)).toBe(true);
    expect(collapsedPanel).not.toHaveTextContent(/artifacts/i);
    expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();

    await user.click(collapsedPanel);

    const sidebar = await waitFor(() => screen.getByTestId('call-workspace-panel'));
    expect(stage.contains(sidebar)).toBe(true);
    expect(sidebar.className).not.toContain('fixed');
    expect(sidebar.className).toContain('min-h-0');
    expect(sidebar).not.toHaveTextContent(/\bArtifacts\b/);
    expect(screen.queryByTestId('workspace-collapsed-panel')).not.toBeInTheDocument();

    const scrollRegion = screen.getByTestId('workspace-artifacts-scroll');
    expect(scrollRegion.className).toContain('overflow-y-auto');
    expect(scrollRegion.className).toContain('min-h-0');

    await user.click(screen.getByRole('button', { name: /close workspace panel/i }));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toBeInTheDocument();
    });

    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-1',
          kind: 'Record',
          title: 'INC-1035',
          sourceTool: 'it_incidents__get_incident',
          createdAt: Date.now(),
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
    });
    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    await waitFor(() => {
      expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument();
    });
  });
});
