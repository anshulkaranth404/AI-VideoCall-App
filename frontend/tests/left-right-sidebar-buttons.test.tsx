import fs from 'node:fs';
import path from 'node:path';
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
      sessionId: 'sess-lr-1',
      artifacts: [],
      transcript: [
        {
          id: 't-1',
          speaker: 'Alice',
          role: 'user',
          text: 'Hello there',
          timestamp: 1700000001000,
          final: true,
        },
      ],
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

async function enterCall() {
  const user = userEvent.setup();
  const setup = setupCallRender();
  await user.type(screen.getByLabelText(/display name/i), 'Alice');
  await user.click(screen.getByRole('button', { name: /enter call/i }));
  await waitFor(() => expect(screen.getByTestId('active-call-view')).toBeInTheDocument());
  return { user, ...setup };
}

describe('Left Transcript & Right Workspace Circular Buttons and Sidebars', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => makeMockStream()),
        enumerateDevices: vi.fn(async () => []),
      },
    });
  });

  it('REQ-1 & REQ-2: renders small circular Transcript button left of videos and small circular Workspace button right of videos', async () => {
    await enterCall();

    const stage = screen.getByTestId('call-stage');
    const transcriptBtn = screen.getByTestId('transcript-toggle-button');
    const workspaceBtn = screen.getByTestId('workspace-collapsed-panel');
    const videoGrid = stage.querySelector('[data-testid="video-grid"]') ?? stage.children[1];

    expect(transcriptBtn.className).toContain('rounded-full');
    expect(transcriptBtn.className).toContain('h-10');
    expect(transcriptBtn.className).toContain('w-10');

    expect(workspaceBtn.className).toContain('rounded-full');
    expect(workspaceBtn.className).toContain('h-10');
    expect(workspaceBtn.className).toContain('w-10');
    expect(workspaceBtn.className).not.toContain('h-full');

    // DOM / flex order: transcriptBtn before video container, workspaceBtn after video container
    const children = Array.from(stage.children);
    const leftIdx = children.findIndex((el) => el.contains(transcriptBtn));
    const videoIdx = children.findIndex((el) => el.contains(videoGrid));
    const rightIdx = children.findIndex((el) => el.contains(workspaceBtn));

    expect(leftIdx).toBeGreaterThanOrEqual(0);
    expect(videoIdx).toBeGreaterThan(leftIdx);
    expect(rightIdx).toBeGreaterThan(videoIdx);
  });

  it('REQ-3: clicking the left Transcript button opens CallTranscriptPanel on the left of videos and closes back to circular button', async () => {
    const { user } = await enterCall();

    const stage = screen.getByTestId('call-stage');
    expect(screen.queryByTestId('call-transcript-panel')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('transcript-toggle-button'));

    const transcriptPanel = await waitFor(() => screen.getByTestId('call-transcript-panel'));
    expect(stage.contains(transcriptPanel)).toBe(true);
    expect(screen.queryByTestId('transcript-toggle-button')).not.toBeInTheDocument();

    const children = Array.from(stage.children);
    const panelIdx = children.indexOf(transcriptPanel);
    expect(panelIdx).toBe(0);

    const scrollRegion = screen.getByTestId('transcript-scroll');
    expect(scrollRegion.className).toContain('overflow-y-auto');
    expect(scrollRegion.className).toContain('min-h-0');
    expect(screen.getByText('Hello there')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close transcript panel/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('call-transcript-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('transcript-toggle-button')).toBeInTheDocument();
    });
  });

  it('REQ-4 & REQ-5 (Mutex REQ-1 & REQ-2): right Workspace button opens CallWorkspacePanel on the right without Transcript tab, and opening one sidebar closes the other', async () => {
    const { user, emitEvent } = await enterCall();

    act(() => {
      emitEvent('session:artifact', {
        artifact: {
          id: 'art-1',
          kind: 'Record',
          title: 'INC-2001',
          sourceTool: 'it_incidents__get_incident',
          createdAt: Date.now(),
        },
      });
    });

    const workspaceBtn = await waitFor(() => screen.getByTestId('workspace-collapsed-panel'));
    expect(workspaceBtn).toHaveTextContent('1');

    // Open left (Transcript) first
    await user.click(screen.getByTestId('transcript-toggle-button'));
    const transcriptPanel = await waitFor(() => screen.getByTestId('call-transcript-panel'));
    const stage = screen.getByTestId('call-stage');
    expect(Array.from(stage.children)[0]).toBe(transcriptPanel);

    // Clicking right (Workspace) closes left (Transcript) and opens right (Workspace)
    await user.click(workspaceBtn);
    const workspacePanel = await waitFor(() => screen.getByTestId('call-workspace-panel'));
    const childrenAfterWorkspace = Array.from(stage.children);
    expect(childrenAfterWorkspace[childrenAfterWorkspace.length - 1]).toBe(workspacePanel);
    expect(screen.queryByTestId('call-transcript-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('transcript-toggle-button')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /transcript/i })).not.toBeInTheDocument();
    expect(screen.getByText('INC-2001')).toBeInTheDocument();

    const callView = screen.getByTestId('active-call-view');
    expect(callView.className).toContain('h-screen');
    expect(callView.className).toContain('overflow-hidden');

    // Clicking left (Transcript) while right (Workspace) is open closes right and clears badge
    await user.click(screen.getByTestId('transcript-toggle-button'));
    await waitFor(() => expect(screen.getByTestId('call-transcript-panel')).toBeInTheDocument());
    expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('workspace-collapsed-panel')).not.toHaveTextContent('1');
  });

  it('REQ-6: leaving the call resets activeSidebar and workspaceBadgeCount', async () => {
    const { user } = await enterCall();

    await user.click(screen.getByTestId('transcript-toggle-button'));
    expect(screen.getByTestId('call-transcript-panel')).toBeInTheDocument();
    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    await waitFor(() => expect(screen.getByTestId('call-workspace-panel')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /leave call/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /enter call/i })).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /enter call/i }));
    await waitFor(() => expect(screen.getByTestId('active-call-view')).toBeInTheDocument());

    expect(screen.queryByTestId('call-transcript-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('call-workspace-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('transcript-toggle-button')).toBeInTheDocument();
    expect(screen.getByTestId('workspace-collapsed-panel')).toBeInTheDocument();
  });

  it('Mutex REQ-3, REQ-4 & REQ-5: left and right sidebars apply bubble-origin expansion animations and respect prefers-reduced-motion', async () => {
    const { user } = await enterCall();

    await user.click(screen.getByTestId('transcript-toggle-button'));
    const transcriptPanel = await waitFor(() => screen.getByTestId('call-transcript-panel'));
    expect(transcriptPanel.className).toContain('animate-panel-expand-left');

    await user.click(screen.getByTestId('workspace-collapsed-panel'));
    const workspacePanel = await waitFor(() => screen.getByTestId('call-workspace-panel'));
    expect(workspacePanel.className).toContain('animate-panel-expand-right');

    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/index.css'), 'utf8');
    expect(css).toContain('@keyframes panel-expand-from-bubble');
    expect(css).toContain('.animate-panel-expand-left');
    expect(css).toContain('transform-origin: left center');
    expect(css).toContain('.animate-panel-expand-right');
    expect(css).toContain('transform-origin: right center');
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*animate-panel-expand-left[\s\S]*animate-panel-expand-right/);
  });
});
