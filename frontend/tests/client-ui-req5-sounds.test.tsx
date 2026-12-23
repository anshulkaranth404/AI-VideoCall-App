import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SOUND_SIGNATURES,
  SoundEffectsPlayer,
  type SoundEffectType,
} from '../src/audio/SoundEffects';
import { JoinPage } from '../src/pages/JoinPage';
import { ThemeProvider } from '../src/theme/ThemeContext';

function makeMockStream() {
  const audioTrack = { id: 'mic-1', kind: 'audio', enabled: true, stop: vi.fn(), readyState: 'live' };
  const videoTrack = { id: 'cam-1', kind: 'video', enabled: true, stop: vi.fn(), readyState: 'live' };
  return {
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [videoTrack],
    getTracks: () => [audioTrack, videoTrack],
  } as unknown as MediaStream;
}

describe('REQ-5: Unique client-side Web Audio sound effects', () => {
  const origAudioContext = globalThis.AudioContext;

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
    globalThis.AudioContext = origAudioContext;
  });

  it('REQ-5: defines 8 distinct acoustic signatures for every call/media action', () => {
    const requiredTypes: SoundEffectType[] = [
      'join',
      'leave',
      'mute',
      'unmute',
      'videoOff',
      'videoOn',
      'screenShareStart',
      'screenShareStop',
    ];

    const serialized = new Set<string>();
    for (const type of requiredTypes) {
      const steps = SOUND_SIGNATURES[type];
      expect(steps).toBeDefined();
      expect(steps.length).toBeGreaterThanOrEqual(1);
      for (const step of steps) {
        expect(step.frequency).toBeGreaterThan(0);
        expect(step.durationMs).toBeGreaterThan(0);
        expect(step.gain).toBeGreaterThan(0);
      }
      serialized.add(JSON.stringify(steps));
    }

    expect(serialized.size).toBe(requiredTypes.length);
  });

  it('REQ-5: SoundEffectsPlayer synthesizes tones locally to destination, resumes if suspended, and disposes cleanly', () => {
    const createdOscillators: Array<{
      type: OscillatorType;
      frequency: { setValueAtTime: ReturnType<typeof vi.fn> };
      connect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    const createdGains: Array<{
      gain: {
        setValueAtTime: ReturnType<typeof vi.fn>;
        linearRampToValueAtTime: ReturnType<typeof vi.fn>;
        exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
      };
      connect: ReturnType<typeof vi.fn>;
    }> = [];

    const destination = { id: 'speakers' };
    const createMediaStreamDestination = vi.fn();
    const resumeMock = vi.fn(async () => undefined);
    const closeMock = vi.fn(async () => undefined);

    const mockCtx = {
      state: 'suspended',
      currentTime: 10,
      destination,
      createMediaStreamDestination,
      resume: resumeMock,
      close: closeMock,
      createOscillator: vi.fn(() => {
        const osc = {
          type: 'sine' as OscillatorType,
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
        createdOscillators.push(osc);
        return osc;
      }),
      createGain: vi.fn(() => {
        const gainNode = {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
        createdGains.push(gainNode);
        return gainNode;
      }),
    } as unknown as AudioContext;

    const player = new SoundEffectsPlayer(() => mockCtx);
    player.play('join');

    expect(resumeMock).toHaveBeenCalledTimes(1);
    expect(createMediaStreamDestination).not.toHaveBeenCalled();

    const expectedSteps = SOUND_SIGNATURES.join;
    expect(createdOscillators).toHaveLength(expectedSteps.length);
    expect(createdGains).toHaveLength(expectedSteps.length);

    expectedSteps.forEach((step, idx) => {
      const osc = createdOscillators[idx];
      const gain = createdGains[idx];
      expect(osc.type).toBe(step.waveform);
      expect(osc.frequency.setValueAtTime).toHaveBeenCalledWith(step.frequency, expect.any(Number));
      expect(osc.connect).toHaveBeenCalledWith(gain);
      expect(gain.connect).toHaveBeenCalledWith(destination);
      expect(osc.start).toHaveBeenCalledTimes(1);
      expect(osc.stop).toHaveBeenCalledTimes(1);
    });

    player.dispose();
    expect(closeMock).toHaveBeenCalledTimes(1);

    // Safe no-op when AudioContext is unavailable
    // @ts-expect-error testing unavailable AudioContext fallback
    globalThis.AudioContext = undefined;
    const safePlayer = new SoundEffectsPlayer();
    expect(() => safePlayer.play('mute')).not.toThrow();
    expect(() => safePlayer.dispose()).not.toThrow();
  });

  it('REQ-5: JoinPage plays unique sounds on lobby toggles, join, peer join/leave, call toggles, screen share start/stop/onended, and leave', async () => {
    const user = userEvent.setup();
    const played: SoundEffectType[] = [];
    const playSpy = vi.fn((effect: SoundEffectType) => {
      played.push(effect);
    });
    const disposeSpy = vi.fn();

    const listeners = new Map<string, (...args: unknown[]) => void>();
    let allowDisplayMedia = false;
    const screenTrack: MediaStreamTrack = {
      id: 'screen-track-1',
      kind: 'video',
      enabled: true,
      readyState: 'live',
      stop: vi.fn(),
      onended: null,
    } as unknown as MediaStreamTrack;
    const displayStream = {
      getVideoTracks: () => [screenTrack],
      getTracks: () => [screenTrack],
    } as unknown as MediaStream;

    Object.defineProperty(globalThis.navigator.mediaDevices, 'getDisplayMedia', {
      configurable: true,
      value: vi.fn(async () => {
        if (!allowDisplayMedia) {
          throw new DOMException('Cancelled', 'AbortError');
        }
        return displayStream;
      }),
    });

    const { unmount } = render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/room/test-room']}>
          <JoinPage
            roomId="test-room"
            dependencies={{
              createSoundEffects: () => ({
                play: playSpy,
                dispose: disposeSpy,
              }),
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
                    peerId: 'local-1',
                    rtpCapabilities: { codecs: [] },
                    peers: [],
                    existingProducers: [],
                    aiState: 'absent' as const,
                  })),
                  on: vi.fn((ev: string, fn: (...args: unknown[]) => void) => {
                    listeners.set(ev, fn);
                  }),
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
                  setMicMuted: vi.fn(async () => undefined),
                  setCamMuted: vi.fn(async () => undefined),
                  startScreenShare: vi.fn(async () => undefined),
                  stopScreenShare: vi.fn(async () => undefined),
                  dispose: vi.fn(async () => undefined),
                }) as never,
            }}
          />
        </MemoryRouter>
      </ThemeProvider>,
    );

    // 1. Lobby preview mic & cam toggles
    await user.click(screen.getByRole('button', { name: /mute microphone/i }));
    await user.click(screen.getByRole('button', { name: /unmute microphone/i }));
    await user.click(screen.getByRole('button', { name: /disable camera/i }));
    await user.click(screen.getByRole('button', { name: /enable camera/i }));
    expect(played).toEqual(['mute', 'unmute', 'videoOff', 'videoOn']);

    // 2. Enter call -> 'join'
    played.length = 0;
    await user.type(screen.getByLabelText(/display name/i), 'Anshul');
    await user.click(screen.getByRole('button', { name: /enter call/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-call-view')).toBeInTheDocument();
    });
    expect(played).toEqual(['join']);

    // 3. Remote peer join/leave
    played.length = 0;
    act(() => {
      listeners.get('peer:joined')?.({ peerId: 'p2', displayName: 'Elena' });
      listeners.get('peer:left')?.({ peerId: 'p2' });
    });
    expect(played).toEqual(['join', 'leave']);

    // 4. Active call mic & cam toggles
    played.length = 0;
    await user.click(screen.getByRole('button', { name: /mute microphone/i }));
    await user.click(screen.getByRole('button', { name: /unmute microphone/i }));
    await user.click(screen.getByRole('button', { name: /disable camera/i }));
    await user.click(screen.getByRole('button', { name: /enable camera/i }));
    expect(played).toEqual(['mute', 'unmute', 'videoOff', 'videoOn']);

    // 5. Cancelled screen share prompt should NOT play sound
    played.length = 0;
    await user.click(screen.getByRole('button', { name: /share screen/i }));
    expect(played).toEqual([]);

    // 6. Start and stop screen share via dock button (plays stop once)
    allowDisplayMedia = true;
    await user.click(screen.getByRole('button', { name: /share screen/i }));
    expect(played).toEqual(['screenShareStart']);

    played.length = 0;
    await user.click(screen.getByRole('button', { name: /stop sharing screen/i }));
    expect(played).toEqual(['screenShareStop']);

    // 7. Start screen share and stop via browser native track.onended
    played.length = 0;
    await user.click(screen.getByRole('button', { name: /share screen/i }));
    expect(played).toEqual(['screenShareStart']);
    played.length = 0;
    act(() => {
      screenTrack.onended?.(new Event('ended'));
    });
    expect(played).toEqual(['screenShareStop']);

    // 8. Leave call -> 'leave'
    played.length = 0;
    await user.click(screen.getByRole('button', { name: /leave call/i }));
    await waitFor(() => {
      expect(screen.getByTestId('prejoin-lobby')).toBeInTheDocument();
    });
    expect(played).toEqual(['leave']);

    // 9. Unmount disposes player
    unmount();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});
