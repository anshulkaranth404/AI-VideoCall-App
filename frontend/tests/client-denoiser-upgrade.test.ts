import { describe, expect, it, vi } from 'vitest';
import { NoiseCanceller, type AudioGraphHandle } from '../src/audio/NoiseCanceller';

function makeMockStream(id: string): MediaStream {
  const track = { id: `${id}-track`, kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack;
  return { getAudioTracks: () => [track] } as unknown as MediaStream;
}

function makeMockGraph(outputStream: MediaStream): AudioGraphHandle & {
  setBypass: ReturnType<typeof vi.fn>;
  replaceInput: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  return {
    outputStream,
    setBypass: vi.fn(),
    replaceInput: vi.fn(),
    resume: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  };
}

describe('Client Denoiser Upgrade (DeepFilterNet3 + RNNoise Fallback)', () => {
  it('REQ-1: initializes primary DeepFilterNet3 graph without loading RNNoise fallback', async () => {
    const rawStream = makeMockStream('raw');
    const dfStream = makeMockStream('df3');
    const rnnoiseStream = makeMockStream('rnnoise');

    const primaryGraph = makeMockGraph(dfStream);
    const createPrimaryGraph = vi.fn(async () => primaryGraph);
    const createFallbackGraph = vi.fn(async () => makeMockGraph(rnnoiseStream));

    const canceller = new NoiseCanceller({
      createPrimaryGraph,
      createFallbackGraph,
    });

    expect('setEnabled' in canceller).toBe(false);
    expect(canceller.getEngine()).toBe('none');

    const out = await canceller.init(rawStream);

    expect(out).toBe(dfStream);
    expect(createPrimaryGraph).toHaveBeenCalledTimes(1);
    expect(createFallbackGraph).not.toHaveBeenCalled();
    expect(primaryGraph.setBypass).toHaveBeenCalledWith(false);
    expect(canceller.getStatus()).toEqual({
      mode: 'active',
      enabled: true,
      fallbackReason: null,
    });
    expect(canceller.getEngine()).toBe('deepfilternet3');
    expect(canceller.getOutputStream()).toBe(dfStream);
  });

  it('REQ-2: lazily falls back to RNNoise when primary DeepFilterNet3 initialization fails', async () => {
    const rawStream = makeMockStream('raw');
    const rnnoiseStream = makeMockStream('rnnoise');
    const fallbackGraph = makeMockGraph(rnnoiseStream);

    const createPrimaryGraph = vi.fn(async () => {
      throw new Error('DeepFilterNet3 WASM load failed');
    });
    const createFallbackGraph = vi.fn(async () => fallbackGraph);

    const canceller = new NoiseCanceller({
      createPrimaryGraph,
      createFallbackGraph,
    });

    const out = await canceller.init(rawStream);

    expect(out).toBe(rnnoiseStream);
    expect(createPrimaryGraph).toHaveBeenCalledTimes(1);
    expect(createFallbackGraph).toHaveBeenCalledTimes(1);
    expect(fallbackGraph.setBypass).toHaveBeenCalledWith(false);
    expect(canceller.getStatus()).toEqual({
      mode: 'active',
      enabled: true,
      fallbackReason: null,
    });
    expect(canceller.getEngine()).toBe('rnnoise');
    expect(canceller.getOutputStream()).toBe(rnnoiseStream);
  });

  it('REQ-4: falls back to passthrough when both DeepFilterNet3 and RNNoise fail to initialize', async () => {
    const rawStream = makeMockStream('raw');

    const createPrimaryGraph = vi.fn(async () => {
      throw new Error('DeepFilterNet3 failed');
    });
    const createFallbackGraph = vi.fn(async () => {
      throw new Error('RNNoise failed');
    });

    const canceller = new NoiseCanceller({
      createPrimaryGraph,
      createFallbackGraph,
    });

    const out = await canceller.init(rawStream);

    expect(out).toBe(rawStream);
    expect(canceller.getStatus()).toEqual({
      mode: 'passthrough-fallback',
      enabled: false,
      fallbackReason: 'RNNoise failed',
    });
    expect(canceller.getEngine()).toBe('passthrough');
    expect(canceller.getOutputStream()).toBe(rawStream);
  });

  it('REQ-3: escalates primary runtime error to RNNoise fallback, and RNNoise runtime error to passthrough', async () => {
    const rawStream = makeMockStream('raw');
    const dfStream = makeMockStream('df3');
    const rnnoiseStream = makeMockStream('rnnoise');

    const primaryGraph = makeMockGraph(dfStream);
    const fallbackGraph = makeMockGraph(rnnoiseStream);

    let triggerPrimaryError: ((reason: string) => void) | undefined;
    let triggerFallbackError: ((reason: string) => void) | undefined;

    const canceller = new NoiseCanceller({
      createPrimaryGraph: vi.fn(async (_stream, onRuntimeError) => {
        triggerPrimaryError = onRuntimeError;
        return primaryGraph;
      }),
      createFallbackGraph: vi.fn(async (_stream, onRuntimeError) => {
        triggerFallbackError = onRuntimeError;
        return fallbackGraph;
      }),
    });

    await canceller.init(rawStream);
    expect(canceller.getEngine()).toBe('deepfilternet3');

    triggerPrimaryError?.('DeepFilterNet3 overloaded (95% CPU)');
    await vi.waitFor(() => {
      expect(canceller.getEngine()).toBe('rnnoise');
    });

    expect(primaryGraph.dispose).toHaveBeenCalledTimes(1);
    expect(canceller.getStatus()).toEqual({
      mode: 'active',
      enabled: true,
      fallbackReason: null,
    });
    expect(canceller.getOutputStream()).toBe(rnnoiseStream);

    triggerFallbackError?.('RNNoise AudioWorklet processor error');
    await vi.waitFor(() => {
      expect(canceller.getEngine()).toBe('passthrough');
    });

    expect(fallbackGraph.dispose).toHaveBeenCalledTimes(1);
    expect(canceller.getStatus()).toEqual({
      mode: 'passthrough-fallback',
      enabled: false,
      fallbackReason: 'RNNoise AudioWorklet processor error',
    });
    expect(canceller.getOutputStream()).toBe(rawStream);
  });

  it('REQ-5: supports replaceInputStream, resume, and dispose cleanly across engines', async () => {
    const rawStream1 = makeMockStream('raw1');
    const rawStream2 = makeMockStream('raw2');
    const rnnoiseStream = makeMockStream('rnnoise');
    const fallbackGraph = makeMockGraph(rnnoiseStream);

    const canceller = new NoiseCanceller({
      createPrimaryGraph: async () => {
        throw new Error('Primary unavailable');
      },
      createFallbackGraph: async () => fallbackGraph,
    });

    await canceller.init(rawStream1);
    expect(canceller.replaceInputStream(rawStream2)).toBe(rnnoiseStream);
    expect(fallbackGraph.replaceInput).toHaveBeenCalledWith(rawStream2);

    await canceller.resume();
    expect(fallbackGraph.resume).toHaveBeenCalledTimes(1);

    await canceller.dispose();
    expect(fallbackGraph.dispose).toHaveBeenCalledTimes(1);
    expect(canceller.getEngine()).toBe('none');
    expect(canceller.getStatus()).toEqual({
      mode: 'idle',
      enabled: true,
      fallbackReason: null,
    });
  });
});
