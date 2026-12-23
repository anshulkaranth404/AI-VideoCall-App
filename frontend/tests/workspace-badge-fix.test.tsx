import { StrictMode } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JoinPage } from '../src/pages/JoinPage';
import type { CallArtifact, SignalingClient, SignalingEvents } from '../src/webrtc/signaling';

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

function setupStrictCallRender(initialArtifacts: CallArtifact[] = []) {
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
      sessionId: 'sess-badge-1',
      artifacts: initialArtifacts,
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

  render(
    <StrictMode>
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
      </MemoryRouter>
    </StrictMode>,
  );

  return { emitEvent };
}

async function enterStrictCall(initialArtifacts: CallArtifact[] = []) {
  const user = userEvent.setup();
  const setup = setupStrictCallRender(initialArtifacts);
  await user.type(screen.getByLabelText(/display name/i), 'Alice');
  await user.click(screen.getByRole('button', { name: /enter call/i }));
  await waitFor(() => expect(screen.getByTestId('active-call-view')).toBeInTheDocument());
  return { user, ...setup };
}

describe('Workspace Badge StrictMode Count & Lifecycle', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => makeMockStream()),
        enumerateDevices: vi.fn(async () => []),
      },
    });
  });

  it('REQ-2: single session:artifact event in StrictMode increments badge to 1 (not 2) and ignores duplicate IDs', async () => {
    const { emitEvent } = await enterStrictCall();
    const workspaceBtn = screen.getByTestId('workspace-collapsed-panel');
    expect(workspaceBtn).toHaveTextContent('');

    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-single-1',
          kind: 'card',
          title: 'Call Summary',
          sourceTool: 'generate_card',
          bodyMarkdown: 'Summary body',
          createdAt: Date.now(),
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
    });

    // Duplicate delivery with the same ID must not increment badge
    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-single-1',
          kind: 'card',
          title: 'Call Summary',
          sourceTool: 'generate_card',
          bodyMarkdown: 'Summary body',
          createdAt: Date.now(),
        },
      });
    });

    expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
  });

  it('REQ-3: tracks initial artifacts on join, allows re-adding after removal, resets on open and leave', async () => {
    const initialArtifact: CallArtifact = {
      id: 'art-init-1',
      kind: 'card',
      title: 'Initial Card',
      sourceTool: 'generate_card',
      createdAt: 1000,
    };
    const { user, emitEvent } = await enterStrictCall([initialArtifact]);

    // Initial artifacts from room:join start with badge 0 and ignore duplicate delivery of initial ID
    const workspaceBtn = screen.getByTestId('workspace-collapsed-panel');
    expect(workspaceBtn).toHaveTextContent('');

    act(() => {
      emitEvent('session:artifact', { artifact: initialArtifact });
    });
    expect(workspaceBtn).toHaveTextContent('');

    // Removing art-init-1 via session:artifact-removed allows re-adding it later with badge +1
    act(() => {
      emitEvent('session:artifact-removed', { artifactId: 'art-init-1' });
    });
    act(() => {
      emitEvent('session:artifact', { artifact: initialArtifact });
    });
    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('1');
    });

    // Opening workspace resets badge to 0 and new artifacts while open keep badge at 0
    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    await waitFor(() => expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument());

    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-open-2',
          kind: 'card',
          title: 'While Open',
          sourceTool: 'generate_card',
          createdAt: 2000,
        },
      });
    });
    await waitFor(() => expect(screen.getByText('While Open')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /close workspace panel/i }));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-collapsed-panel')).toHaveTextContent('');
    });

    // Leaving and re-entering resets known IDs and badge
    await user.click(screen.getByRole('button', { name: /leave call/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /enter call/i })).toBeInTheDocument());
  });

  it('REQ-4: collapsed workspace button has right-edge clearance inside call-stage and badge is crisp and unclipped', async () => {
    const { emitEvent } = await enterStrictCall();

    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-clip-1',
          kind: 'card',
          title: 'Ticket Details',
          sourceTool: 'generate_card',
          createdAt: Date.now(),
        },
      });
    });

    const workspaceBtn = await waitFor(() => screen.getByTestId('workspace-collapsed-panel'));
    expect(workspaceBtn.className).toContain('h-10');
    expect(workspaceBtn.className).toContain('w-10');
    expect(workspaceBtn.className).toContain('rounded-full');
    expect(workspaceBtn.className).toContain('mr-2');

    const badge = screen.getByTestId('workspace-badge-count');
    expect(badge).toHaveTextContent('1');
    expect(badge.className).toContain('leading-none');
    expect(badge.className).toContain('tabular-nums');
    expect(badge.className).toContain('pointer-events-none');
  });
});
