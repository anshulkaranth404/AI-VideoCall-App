import { describe, expect, it, vi } from 'vitest';
import { NoiseCanceller, type NoiseCancellerDependencies } from '../src/audio/NoiseCanceller';

describe('REQ-11: Client-side NoiseCanceller always-on contract & passthrough fallback', () => {
  it('REQ-4 / REQ-11: NoiseCanceller keeps denoising always active without bypass toggling, supports resume(), and falls back cleanly', async () => {
    const mockRawTrack = { id: 'raw-track', kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack;
    const mockProcessedTrack = { id: 'proc-track', kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack;
    const rawStream = { getAudioTracks: () => [mockRawTrack] } as unknown as MediaStream;
    const processedStream = { getAudioTracks: () => [mockProcessedTrack] } as unknown as MediaStream;

    const postMessage = vi.fn();
    const resumeMock = vi.fn(async () => undefined);
    const closeCtx = vi.fn(async () => undefined);

    const activeDeps: NoiseCancellerDependencies = {
      createAudioGraph: vi.fn(async () => ({
        outputStream: processedStream,
        setBypass: (bypass: boolean) => postMessage({ type: 'bypass', bypass }),
        replaceInput: vi.fn(),
        resume: resumeMock,
        dispose: closeCtx,
      })),
    };

    const canceller = new NoiseCanceller(activeDeps);
    expect('setEnabled' in canceller).toBe(false);

    const out = await canceller.init(rawStream);
    expect(canceller.getStatus()).toEqual({ mode: 'active', enabled: true, fallbackReason: null });
    expect(out).toBe(processedStream);
    expect(postMessage).toHaveBeenCalledWith({ type: 'bypass', bypass: false });
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'bypass', bypass: true });

    await canceller.resume();
    expect(resumeMock).toHaveBeenCalledTimes(1);

    await canceller.dispose();
    expect(closeCtx).toHaveBeenCalled();

    // Passthrough fallback when AudioWorklet initialization throws
    const failingCanceller = new NoiseCanceller({
      createAudioGraph: async () => {
        throw new Error('AudioWorklet unsupported');
      },
    });
    const fallbackOut = await failingCanceller.init(rawStream);
    expect(fallbackOut).toBe(rawStream);
    expect(failingCanceller.getStatus()).toEqual({
      mode: 'passthrough-fallback',
      enabled: false,
      fallbackReason: 'AudioWorklet unsupported',
    });
  });
});
