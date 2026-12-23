import {
  createDeepFilterNetAudioWorklet,
  DEEPFILTERNET_SAMPLE_RATE,
} from '@workadventure/noise-suppression/deepfilternet';

export type NoiseCancellerMode = 'idle' | 'active' | 'passthrough-fallback';
export type NoiseCancellerEngine = 'none' | 'deepfilternet3' | 'rnnoise' | 'passthrough';

export interface NoiseCancellerStatus {
  mode: NoiseCancellerMode;
  enabled: boolean;
  fallbackReason: string | null;
}

export interface AudioGraphHandle {
  outputStream: MediaStream;
  engine?: NoiseCancellerEngine;
  setBypass(bypass: boolean): void;
  replaceInput(stream: MediaStream): void;
  resume(): Promise<void>;
  dispose(): Promise<void>;
}

export type AudioGraphFactory = (
  inputStream: MediaStream,
  onRuntimeError?: (reason: string) => void,
  initTimeoutMs?: number,
) => Promise<AudioGraphHandle>;

export interface NoiseCancellerDependencies {
  initTimeoutMs?: number;
  createAudioGraph?: AudioGraphFactory;
  createPrimaryGraph?: AudioGraphFactory;
  createFallbackGraph?: AudioGraphFactory;
}

const DEFAULT_INIT_TIMEOUT_MS = 8000;

function ensureAudioWorkletSupported(): void {
  if (typeof AudioContext === 'undefined' || !('audioWorklet' in AudioContext.prototype)) {
    throw new Error('AudioWorklet is not supported in this browser');
  }
}

async function defaultCreateDeepFilterNetGraph(
  inputStream: MediaStream,
  onRuntimeError?: (reason: string) => void,
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
): Promise<AudioGraphHandle> {
  ensureAudioWorkletSupported();

  const ctx = new AudioContext({ sampleRate: DEEPFILTERNET_SAMPLE_RATE });
  let handle: Awaited<ReturnType<typeof createDeepFilterNetAudioWorklet>> | null = null;
  try {
    handle = await createDeepFilterNetAudioWorklet(ctx, {
      speechAttenuationDb: 25,
      pauseAttenuationDb: 25,
      postGain: true,
      bypassUntilReady: false,
      readyTimeoutMs: initTimeoutMs,
      onOverload: (load) => {
        onRuntimeError?.(`DeepFilterNet3 overloaded (${Math.round(load * 100)}% CPU)`);
      },
    });
    await handle.ready;

    let sourceNode = ctx.createMediaStreamSource(inputStream);
    const destinationNode = ctx.createMediaStreamDestination();
    sourceNode.connect(handle.node);
    handle.node.connect(destinationNode);

    // Never await ctx.resume() before a user gesture, or init() may hang in suspended state
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }

    const dfHandle = handle;
    return {
      outputStream: destinationNode.stream,
      engine: 'deepfilternet3',
      setBypass() {
        // DeepFilterNet3 runs continuously once ready; no raw passthrough toggle
      },
      replaceInput(newStream: MediaStream) {
        sourceNode.disconnect();
        sourceNode = ctx.createMediaStreamSource(newStream);
        sourceNode.connect(dfHandle.node);
      },
      async resume() {
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => undefined);
        }
      },
      async dispose() {
        sourceNode.disconnect();
        dfHandle.node.disconnect();
        dfHandle.dispose();
        await ctx.close().catch(() => undefined);
      },
    };
  } catch (err) {
    handle?.dispose();
    await ctx.close().catch(() => undefined);
    throw err;
  }
}

async function defaultCreateRnnoiseGraph(
  inputStream: MediaStream,
  onRuntimeError?: (reason: string) => void,
): Promise<AudioGraphHandle> {
  ensureAudioWorkletSupported();

  const [{ NoiseSuppressorWorklet_Name }, { default: rnnoiseWorkletUrl }] = await Promise.all([
    import('@timephy/rnnoise-wasm'),
    import('@timephy/rnnoise-wasm/NoiseSuppressorWorklet?worker&url'),
  ]);

  const ctx = new AudioContext({ sampleRate: DEEPFILTERNET_SAMPLE_RATE });
  try {
    await ctx.audioWorklet.addModule(rnnoiseWorkletUrl);

    let sourceNode = ctx.createMediaStreamSource(inputStream);
    const workletNode = new AudioWorkletNode(ctx, NoiseSuppressorWorklet_Name);
    const destinationNode = ctx.createMediaStreamDestination();

    workletNode.onprocessorerror = () => {
      onRuntimeError?.('RNNoise AudioWorklet processor error');
    };

    sourceNode.connect(workletNode);
    workletNode.connect(destinationNode);

    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }

    return {
      outputStream: destinationNode.stream,
      engine: 'rnnoise',
      setBypass() {
        // RNNoise runs continuously; no raw passthrough toggle
      },
      replaceInput(newStream: MediaStream) {
        sourceNode.disconnect();
        sourceNode = ctx.createMediaStreamSource(newStream);
        sourceNode.connect(workletNode);
      },
      async resume() {
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => undefined);
        }
      },
      async dispose() {
        sourceNode.disconnect();
        workletNode.disconnect();
        await ctx.close().catch(() => undefined);
      },
    };
  } catch (err) {
    await ctx.close().catch(() => undefined);
    throw err;
  }
}

/**
 * Manages client-side 48 kHz neural denoising off the main thread via
 * DeepFilterNet3 AudioWorklet with lazy RNNoise WASM fallback and passthrough fallback.
 */
export class NoiseCanceller {
  private graph: AudioGraphHandle | null = null;
  private rawStream: MediaStream | null = null;
  private engine: NoiseCancellerEngine = 'none';
  private runtimeFallbackInFlight = false;
  private status: NoiseCancellerStatus = {
    mode: 'idle',
    enabled: true,
    fallbackReason: null,
  };

  constructor(private readonly deps: NoiseCancellerDependencies = {}) {}

  getStatus(): NoiseCancellerStatus {
    return { ...this.status };
  }

  getEngine(): NoiseCancellerEngine {
    return this.engine;
  }

  getOutputStream(): MediaStream | null {
    return this.graph ? this.graph.outputStream : this.rawStream;
  }

  async init(inputStream: MediaStream): Promise<MediaStream> {
    this.rawStream = inputStream;
    const createPrimary =
      this.deps.createAudioGraph ?? this.deps.createPrimaryGraph ?? defaultCreateDeepFilterNetGraph;
    const createFallback = this.deps.createAudioGraph
      ? null
      : (this.deps.createFallbackGraph ?? defaultCreateRnnoiseGraph);

    const activateGraph = (graph: AudioGraphHandle, defaultEngine: NoiseCancellerEngine) => {
      this.graph = graph;
      this.graph.setBypass(false);
      this.engine = graph.engine ?? defaultEngine;
      this.status = {
        mode: 'active',
        enabled: true,
        fallbackReason: null,
      };
      return graph.outputStream;
    };

    const handleRuntimeError = async (reason: string) => {
      if (this.runtimeFallbackInFlight || this.status.mode === 'idle') return;
      this.runtimeFallbackInFlight = true;

      try {
        const previousEngine = this.engine;
        const oldGraph = this.graph;
        this.graph = null;
        await oldGraph?.dispose().catch(() => undefined);

        if (previousEngine === 'deepfilternet3' && createFallback && this.rawStream) {
          console.warn(
            '[NoiseCanceller] Primary runtime error, falling back to RNNoise:',
            reason,
          );
          try {
            const fallbackGraph = await createFallback(
              this.rawStream,
              (fallbackErrReason) => {
                void handleRuntimeError(fallbackErrReason);
              },
              this.deps.initTimeoutMs,
            );
            activateGraph(fallbackGraph, 'rnnoise');
            return;
          } catch (fallbackErr) {
            const fallbackReason =
              fallbackErr instanceof Error ? fallbackErr.message : 'RNNoise fallback failed';
            console.warn(
              '[NoiseCanceller] RNNoise runtime fallback failed, using passthrough:',
              fallbackReason,
            );
            this.engine = 'passthrough';
            this.status = {
              mode: 'passthrough-fallback',
              enabled: false,
              fallbackReason,
            };
            return;
          }
        }

        console.warn('[NoiseCanceller] Runtime fallback triggered:', reason);
        this.engine = 'passthrough';
        this.status = {
          mode: 'passthrough-fallback',
          enabled: false,
          fallbackReason: reason,
        };
      } finally {
        this.runtimeFallbackInFlight = false;
      }
    };

    try {
      const primaryGraph = await createPrimary(
        inputStream,
        (reason) => {
          void handleRuntimeError(reason);
        },
        this.deps.initTimeoutMs,
      );
      return activateGraph(primaryGraph, 'deepfilternet3');
    } catch (primaryErr) {
      const primaryReason =
        primaryErr instanceof Error ? primaryErr.message : 'DeepFilterNet3 initialization failed';

      if (createFallback) {
        console.warn('[NoiseCanceller] Primary denoiser failed, falling back to RNNoise:', primaryReason);
        try {
          const fallbackGraph = await createFallback(
            inputStream,
            (reason) => {
              void handleRuntimeError(reason);
            },
            this.deps.initTimeoutMs,
          );
          return activateGraph(fallbackGraph, 'rnnoise');
        } catch (fallbackErr) {
          const fallbackReason =
            fallbackErr instanceof Error ? fallbackErr.message : 'RNNoise initialization failed';
          console.warn('[NoiseCanceller] RNNoise fallback failed, using raw passthrough:', fallbackReason);
          this.graph = null;
          this.engine = 'passthrough';
          this.status = {
            mode: 'passthrough-fallback',
            enabled: false,
            fallbackReason,
          };
          return inputStream;
        }
      }

      console.warn('[NoiseCanceller] Falling back to raw passthrough:', primaryReason);
      this.graph = null;
      this.engine = 'passthrough';
      this.status = {
        mode: 'passthrough-fallback',
        enabled: false,
        fallbackReason: primaryReason,
      };
      return inputStream;
    }
  }

  async resume(): Promise<void> {
    if (this.graph) {
      await this.graph.resume();
    }
  }

  replaceInputStream(newStream: MediaStream): MediaStream {
    this.rawStream = newStream;
    if (this.graph) {
      this.graph.replaceInput(newStream);
      return this.graph.outputStream;
    }
    return newStream;
  }

  async dispose(): Promise<void> {
    if (this.graph) {
      await this.graph.dispose();
      this.graph = null;
    }
    this.rawStream = null;
    this.engine = 'none';
    this.status = { mode: 'idle', enabled: true, fallbackReason: null };
  }
}
