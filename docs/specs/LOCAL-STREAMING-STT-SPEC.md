# Local In-Process Streaming STT (`sherpa-onnx-node`) & Provider Factory Spec

## 1. Goal & Scope

### Goal
Add a **local in-process streaming Speech-to-Text (STT)** implementation using `sherpa-onnx-node` (streaming Zipformer transducer model) while preserving the existing **Deepgram streaming** implementation, and introduce an **environment-variable-driven STT Provider Factory** (`STT_PROVIDER=local|deepgram`) so the backend can switch seamlessly between them.

### Scope
- **Provider Factory & Env Config:**
  - Add `STT_PROVIDER: 'local' | 'deepgram'` (default `'local'`) and `STT_LOCAL_MODEL_DIR: string` (default `'./models/sherpa-onnx-streaming-zipformer-en'`) to `AppConfig`.
  - Create a unified `ISttStream` / `ISttStreamFactory` abstraction (matching `IDeepgramStream`) and `createSttStreamFactory(config, logger)` factory that returns either the **Local Sherpa-ONNX** stream factory or the **Deepgram** stream factory based on `STT_PROVIDER`.
- **Local In-Process Streaming (`LocalSherpaSttStream`):**
  - Load a shared `sherpa-onnx-node` `OnlineRecognizer` once for the process (with `numThreads`, `sampleRate: 16000`, `featureDim: 80`, endpointing rules enabled) and create one lightweight `OnlineStream` per active peer.
  - Accept 16 kHz `Int16Array` PCM frames (`sendPcm16k`), normalize to `Float32Array` `[-1, 1]`, feed `acceptWaveform`, decode available frames, emit **interim** text when partial result changes, and emit **final** (`isFinal: true, speechFinal: true`) when `isEndpoint(stream)` triggers (then `reset(stream)`).
  - Run recognition off the main RTP pacer thread or in small bounded chunks (e.g., via `worker_threads` or async micro-batching) with RMS/silence gating so idle/muted peers consume near-zero CPU and `AudioBridge`'s 20 ms RTP pacer is not starved.
- **Model Download Support:**
  - Extend `backend/scripts/download-models.mjs` (or add `--stt-only`) to download & verify the streaming Zipformer English ONNX files (`encoder*.onnx`, `decoder*.onnx`, `joiner*.onnx`, `tokens.txt`) into `STT_LOCAL_MODEL_DIR`.
- **Latency Instrumentation:**
  - Reuse `PipelineLatencyTracker` so `stt.rtpToPcmMs`, `stt.pcmToDeepgramSendMs` (renamed or aliased cleanly / kept compatible with `stt.pcmToSttSendMs` or keeping existing stage names + `stt.localDecodeMs`), `stt.deepgramInterimMs` / `stt.interimMs`, `stt.deepgramFinalMs` / `stt.finalMs`, and `stt.persistAndBroadcastMs` measure real local streaming latencies end-to-end.

### Explicit Non-Goals
- Removing or breaking the existing Deepgram implementation (`DeepgramStream.ts` remains intact and selectable via `STT_PROVIDER=deepgram`).
- Changing frontend Socket.IO contracts (`transcript:interim`, `transcript:status`, `transcript:entry` remain identical).

---

## 2. Interfaces & Data Contracts

### 2.1 Environment Configuration (`backend/src/config/env.ts`)
- `STT_PROVIDER`: `z.enum(['local', 'deepgram']).default('local')`
- `STT_LOCAL_MODEL_DIR`: `z.string().trim().min(1).default('./models/sherpa-onnx-streaming-zipformer-en')`
- Existing `DEEPGRAM_API_KEY`, `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE`, `DEEPGRAM_ENDPOINTING_MS` remain unchanged.

### 2.2 Unified STT Stream & Factory (`backend/src/stt/SttProviderFactory.ts`)
- Reuse `IDeepgramStream` (aliased as `ISttStream`), `DeepgramTranscriptEvent` (aliased as `SttTranscriptEvent`), `DeepgramStreamCallbacks` (aliased as `SttStreamCallbacks`), and `DeepgramStreamConfig` (aliased as `SttStreamConfig`).
- `createSttStreamFactory(config: AppConfig, logger?: AppLogger): SttStreamFactoryResolution`:
  - Returns `{ provider: 'local' | 'deepgram', available: boolean, unavailableReason?: string, createStreamFactory: () => SttStreamFactory }`.
  - When `STT_PROVIDER === 'deepgram'`: checks `config.DEEPGRAM_API_KEY`; if missing, returns `available: false` (`unavailableReason: 'DEEPGRAM_API_KEY is not configured'`); otherwise returns `DeepgramStream` factory.
  - When `STT_PROVIDER === 'local'`: checks that the required ONNX model files exist in `config.STT_LOCAL_MODEL_DIR` (or allows an injected recognizer factory in tests); if missing, returns `available: false` (`unavailableReason: 'Local STT model files not found...'`); otherwise returns `LocalSherpaSttStream` factory backed by a shared recognizer.

### 2.3 `LocalSherpaSttStream` (`backend/src/stt/LocalSherpaSttStream.ts`)
- Implements `ISttStream`:
  - `sendPcm16k(pcm: Int16Array): void`
  - `keepAlive(): void` (no-op for local stream)
  - `close(): void` (flushes any non-empty pending partial text as final on teardown, frees stream resources)
- Uses a `worker_threads` worker (or injectable `ILocalSttEngine` for unit tests) hosting `sherpa-onnx-node`'s `OnlineRecognizer` so ONNX inference never blocks `AudioBridge`'s 20 ms RTP pacer on the main event loop.

---

## 3. Behavioural Requirements

- **REQ-1 (Config & Provider Selection):** `loadConfig` parses `STT_PROVIDER` (default `'local'`) and `STT_LOCAL_MODEL_DIR` (default `'./models/sherpa-onnx-streaming-zipformer-en'`), rejecting invalid `STT_PROVIDER` values with `ConfigValidationError`.
- **REQ-2 (Provider Factory):** `createSttStreamFactory` selects `LocalSherpaSttStream` when `STT_PROVIDER === 'local'` and `DeepgramStream` when `STT_PROVIDER === 'deepgram'`, reporting `available: false` cleanly if the selected provider's prerequisite (`STT_LOCAL_MODEL_DIR` model files or `DEEPGRAM_API_KEY`) is missing.
- **REQ-3 (Local In-Process Streaming Recognition):** `LocalSherpaSttStream` converts 16 kHz `Int16Array` PCM to `Float32Array`, feeds `sherpa-onnx-node` `OnlineRecognizer` in a worker thread, emits `onTranscript({ isFinal: false, speechFinal: false, ... })` whenever partial text changes, and emits `onTranscript({ isFinal: true, speechFinal: true, ... })` + resets the stream when `isEndpoint` triggers.
- **REQ-4 (Manager Integration & Availability):** `DeepgramTranscriptionManager` (renamed/aliased as `ServerTranscriptionManager` with backward-compatible export) uses `createSttStreamFactory` instead of hardcoding `DEEPGRAM_API_KEY`, emits `'unavailable'` when the active provider is not ready, and emits `'listening'` / `'paused'` / `'idle'` identically for both providers.
- **REQ-5 (Frontend Status Banner Accuracy):** `CallWorkspacePanel.tsx` displays a provider-neutral unavailable message (`"Server transcription is unavailable. AI responses will still appear here."`) instead of hardcoding `DEEPGRAM_API_KEY`.
- **REQ-6 (Model Download & Real Latency Verification):** `download-models.mjs` supports downloading the local streaming Zipformer model, and all backend/frontend tests, typechecks, linters, plus a real end-to-end local STT latency benchmark pass.

---

## 4. Edge Cases & Error Handling

- **Missing Local Model Files:** Server boots cleanly; `transcript:status` emits `'unavailable'` with a clear message pointing to `npm run download-models`.
- **Idle / Muted Peers:** Paused producers do not forward audio to the local recognizer worker; `keepAlive()` is a no-op.
- **Worker Crash / Inference Error:** Caught and logged via `stt.local-stream` Pino logger; emits `'error'` status without crashing the Node process or MediaSoup workers.
- **Flush on Leave / Close:** On `close()`, if the local stream holds un-endpointed non-empty text, flush it as a final transcript before releasing the stream.

---

## 5. Acceptance Criteria

1. Setting `STT_PROVIDER=local` uses `sherpa-onnx-node` in-process (via worker thread) with zero external network calls, producing live interim and final transcripts in `CallWorkspacePanel`.
2. Setting `STT_PROVIDER=deepgram` uses the existing `DeepgramStream` implementation via the factory.
3. All backend & frontend unit/integration tests, `tsc --noEmit`, and `eslint` pass.
4. A real measured latency report is produced for the local `sherpa-onnx-node` STT pipeline and the AI user-turn pipeline.
