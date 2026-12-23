# Client-Side Denoiser Upgrade Specification (DeepFilterNet3 + RNNoise Fallback)

## 1. Goal & Scope

### Goal
Replace the current 16 kHz GTCRN denoiser (`gtcrn.onnx` + `stft.ts` linear resampling + `gtcrn.worker.ts`) with a native **48 kHz** client-side noise suppression pipeline that filters stationary and non-stationary background noise (fans, keyboard typing, street noise, room reverb) cleanly without 16 kHz muffling, aliasing, or raw-audio bleed on worker jitter:
1. **Primary engine:** **DeepFilterNet3** (48 kHz WASM in `AudioWorklet`) for full-band neural speech enhancement.
2. **Secondary fallback:** **RNNoise** (48 kHz WASM in `AudioWorklet`) loaded lazily *only* if DeepFilterNet3 fails to initialize, times out, or errors at runtime.
3. **Tertiary fallback:** Raw audio passthrough (`mode: 'passthrough-fallback'`) if `AudioWorklet` is unsupported or both DeepFilterNet3 and RNNoise fail.

### Explicit Non-Goals
- Adding a user-facing toggle to disable noise cancellation (`NoiseCanceller` remains always-on with automatic fallback).
- Modifying backend audio processing (`SileroVadProcessor`, `AudioBridge`, `OpusAudioCodec`).

---

## 2. Interfaces & Data Contracts

### `frontend/src/audio/NoiseCanceller.ts`
- `NoiseCancellerMode`: `'idle' | 'active' | 'passthrough-fallback'` (unchanged)
- `NoiseCancellerEngine`: `'none' | 'deepfilternet3' | 'rnnoise' | 'passthrough'`
- `NoiseCancellerStatus`:
  ```ts
  export interface NoiseCancellerStatus {
    mode: NoiseCancellerMode;
    enabled: boolean;
    fallbackReason: string | null;
  }
  ```
- `AudioGraphHandle`:
  ```ts
  export interface AudioGraphHandle {
    outputStream: MediaStream;
    engine?: NoiseCancellerEngine;
    setBypass(bypass: boolean): void;
    replaceInput(stream: MediaStream): void;
    resume(): Promise<void>;
    dispose(): Promise<void>;
  }
  ```
- `NoiseCancellerDependencies`:
  ```ts
  export interface NoiseCancellerDependencies {
    initTimeoutMs?: number;
    createAudioGraph?: (
      inputStream: MediaStream,
      onRuntimeError?: (reason: string) => void,
      initTimeoutMs?: number,
    ) => Promise<AudioGraphHandle>;
    createPrimaryGraph?: (
      inputStream: MediaStream,
      onRuntimeError?: (reason: string) => void,
      initTimeoutMs?: number,
    ) => Promise<AudioGraphHandle>;
    createFallbackGraph?: (
      inputStream: MediaStream,
      onRuntimeError?: (reason: string) => void,
      initTimeoutMs?: number,
    ) => Promise<AudioGraphHandle>;
  }
  ```
  *(If `createAudioGraph` is supplied by tests/callers, it is treated as the single graph factory; otherwise `createPrimaryGraph` -> `createFallbackGraph` are used.)*
- `NoiseCanceller` methods:
  - `init(inputStream: MediaStream): Promise<MediaStream>`
  - `getStatus(): NoiseCancellerStatus`
  - `getEngine(): NoiseCancellerEngine`
  - `getOutputStream(): MediaStream | null`
  - `replaceInputStream(newStream: MediaStream): MediaStream`
  - `resume(): Promise<void>`
  - `dispose(): Promise<void>`
  - No `setEnabled` method (always-on contract preserved).

### Frontend UI & Cleanup
- `frontend/src/pages/JoinPage.tsx`: Update fallback badge text from `GTCRN fallback` to `Denoise fallback` when `noiseStatus.mode === 'passthrough-fallback'`.
- Remove obsolete GTCRN pipeline files (`gtcrn.worklet.ts`, `gtcrn.worker.ts`, `stft.ts`, `frontend/public/models/gtcrn.onnx`) and update `frontend/package.json` (`download-models` script) and `backend/scripts/download-models.mjs` once replaced.

---

## 3. Behavioural Requirements

- **`REQ-1` (Primary DeepFilterNet3 48 kHz Processing):**
  `NoiseCanceller.init(inputStream)` attempts to initialize a native 48 kHz DeepFilterNet3 `AudioWorklet` graph first. On success, `getStatus()` returns `{ mode: 'active', enabled: true, fallbackReason: null }`, `getEngine()` returns `'deepfilternet3'`, and `init()` resolves to the denoised `MediaStream`.

- **`REQ-2` (Lazy RNNoise Fallback on Init Failure or Timeout):**
  If DeepFilterNet3 initialization throws or exceeds `initTimeoutMs` (default `8000` ms), `NoiseCanceller.init(inputStream)` cleans up any partial primary resources and lazily initializes the RNNoise 48 kHz `AudioWorklet` graph. RNNoise assets/worklet are not loaded when DeepFilterNet3 succeeds. On RNNoise success, `getStatus()` returns `{ mode: 'active', enabled: true, fallbackReason: null }`, `getEngine()` returns `'rnnoise'`, and `init()` resolves to the RNNoise-denoised `MediaStream`.

- **`REQ-3` (Runtime Error Escalation):**
  If the active DeepFilterNet3 graph reports a runtime error, `NoiseCanceller` disposes the failed primary graph and attempts to fall back to RNNoise on `rawStream` (updating `getEngine()` to `'rnnoise'`). If RNNoise is already active or also fails at runtime, `NoiseCanceller` transitions to `passthrough-fallback` (`mode: 'passthrough-fallback'`, `enabled: false`, `fallbackReason` set, `getEngine()` returning `'passthrough'`).

- **`REQ-4` (Passthrough Fallback):**
  If `AudioWorklet` is unsupported or both DeepFilterNet3 and RNNoise fail to initialize, `NoiseCanceller.init(inputStream)` returns `inputStream` unchanged, `getStatus()` returns `{ mode: 'passthrough-fallback', enabled: false, fallbackReason }` with a non-empty reason, and `getEngine()` returns `'passthrough'`.

- **`REQ-5` (Lifecycle & Stream Continuity):**
  `replaceInputStream(newStream)`, `resume()`, `getOutputStream()`, and `dispose()` work consistently across DeepFilterNet3, RNNoise, and passthrough modes without leaking `AudioContext` or `AudioWorkletNode` instances. `dispose()` resets status to `mode: 'idle'` and `getEngine()` to `'none'`.

- **`REQ-6` (Native 48 kHz & No Raw-Audio Bleed):**
  Both DeepFilterNet3 and RNNoise operate natively at 48 kHz (matching `AudioContext({ sampleRate: 48000 })`) without un-filtered linear 16 kHz downsampling, and neither processor falls back to copying raw un-denoised input frames on minor processing jitter.

---

## 4. Edge Cases & Error Handling

- **Suspended `AudioContext` before user gesture:** `init()` must not `await ctx.resume()`; it triggers `void ctx.resume().catch(() => undefined)` and relies on `NoiseCanceller.resume()` on user interaction.
- **`replaceInputStream()` before `init()` or in `passthrough-fallback`:** Updates `rawStream` and returns `newStream`.
- **`dispose()` during or after fallback:** Safely terminates any active graph/worklet/worker and clears `rawStream`.

---

## 5. Acceptance Criteria

- All `REQ-1` through `REQ-6` unit/integration tests pass in `frontend/tests/`.
- Existing frontend test suite (`npm test`), typecheck (`npm run typecheck`), lint (`npm run lint`), and production build (`npm run build`) pass with zero errors.
