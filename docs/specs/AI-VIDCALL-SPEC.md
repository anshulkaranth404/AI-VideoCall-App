# AI-VIDCALL Specification

> **Status:** Approved  
> **Target Model:** `gemini-3.8-live` (Google AI Studio / `@google/genai`)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Build a scalable, deployment-aligned MediaSoup WebRTC video calling application with separate `frontend/` (ReactJS + TypeScript + Vite + Tailwind CSS) and `backend/` (Node.js 20 + TypeScript + Fastify + Socket.IO + MediaSoup + Docker) folders.

Key capabilities:
- **Routes & Flow:** Editorial landing page (`/`) and an in-place pre-join lobby transitioning seamlessly into the active video call room (`/join`) for a single room (`default`).
- **Client-Side Noise Cancellation:** **GTCRN** streaming speech enhancement running off the main thread in an `AudioWorklet` + Web Worker via `onnxruntime-web` (WASM/SIMD), enabled by default with a UI toggle and automatic passthrough fallback.
- **Server-Side VAD & AI Agent Bridge:** On-demand **"Add Gemini Agent" / "Remove AI Agent"** toggle spawning a **Gemini Live** participant (`gemini-3.8-live` via `@google/genai` and `GEMINI_API_KEY`).
- **Server-Side Silero VAD v5 (`onnxruntime-node`):** Gates inbound speaker audio so only real speech segments reach Gemini, cutting bandwidth and token usage.
- **Strict No Barge-In:** Enforce turn-locked non-interruptible AI responses via both Gemini Live `ActivityHandling.NO_INTERRUPTION` and a server-side turn-lock state machine (active through `THINKING`, `SPEAKING`, and outbound RTP playback buffer drain).
- **Audio + Periodic Video/Screen Frames:** Client captures 1 fps downscaled JPEG snapshots (640x360, quality `0.6`, prioritizing screen share over webcam) **only** when the AI agent is in the room and in the `listening` state.
- **UI Aesthetic:** Modern, sophisticated, responsive dark-slate UI (`#0B0F17`) with restrained glassmorphism (`backdrop-blur-md` reserved for floating control docks and status pills), clean hairline borders, crisp typography (`Inter` / `Plus Jakarta Sans`), and zero neon/AI-slop clutter.
- **Scalability & Efficiency:** MediaSoup `WorkerPool` (1 worker per core), `AudioLevelObserver` + Silero VAD double gating, lazy `PlainTransport` allocation, Opus DTX + FEC, 3-layer VP8 simulcast + adaptive consumer layers, `RoomStore` & `PipeTransport` multi-node hooks, and a multi-stage backend `Dockerfile`.

### 1.2 Explicit Non-Goals (v1)
- Multi-room creation/management, user authentication/accounts, call recording/history persistence, and an in-call text chat panel.
- Runtime Redis or `coturn` container orchestration (`RoomStore` and `PipeTransport` interfaces/hooks are designed for horizontal scaling, while v1 ships with a backend-only `Dockerfile` / `docker-compose.yml` + local Vite frontend dev server).
- Server-side VP8/VP9/H.264 video decoding (intentionally replaced by client-side 1 fps JPEG snapshots to eliminate heavy server transcoding CPU).

---

## 2. Architecture & Folder Layout

### 2.1 Repository Structure

```text
AI-VIDCALL/
├── AGENTS.md
├── docs/
│   └── specs/
│       └── AI-VIDCALL-SPEC.md
├── backend/
│   ├── Dockerfile                 # Multi-stage node:20-slim build + compiled mediasoup-worker
│   ├── docker-compose.yml         # Backend service (RTC UDP/TCP range, ANNOUNCED_IP, env)
│   ├── .dockerignore
│   ├── .env.example
│   ├── package.json
│   ├── tsconfig.json
│   ├── vitest.config.ts
│   ├── scripts/
│   │   └── download-models.mjs    # Downloads / verifies models/silero_vad.onnx
│   ├── models/
│   │   └── silero_vad.onnx        # Server-side Silero VAD v5 ONNX model
│   ├── src/
│   │   ├── config/
│   │   │   └── env.ts             # AppConfig parser & validation
│   │   ├── mediasoup/
│   │   │   ├── WorkerPool.ts      # Worker-per-core pool + respawn on unexpected exit
│   │   │   ├── RoomManager.ts     # Single-room Router, AudioLevelObserver, PipeTransport hooks
│   │   │   └── RoomStore.ts       # RoomStore interface + InMemoryRoomStore (Redis-ready)
│   │   ├── signaling/
│   │   │   └── SignalingServer.ts # Fastify (/health) + Socket.IO signaling & rate limits
│   │   ├── ai/
│   │   │   ├── RtpPacket.ts       # RFC 3550 RTP parser & packetizer
│   │   │   ├── OpusAudioCodec.ts  # opusscript 48kHz/16kHz decode & 24kHz->48kHz encode
│   │   │   ├── SileroVadProcessor.ts # onnxruntime-node v5 [1,576] inference + hysteresis + pre-roll
│   │   │   ├── AudioBridge.ts     # PlainTransport UDP RTP <-> PCM <-> RTP pacer + drain tracking
│   │   │   ├── GeminiLiveAgent.ts # @google/genai Live session + strict NO_INTERRUPTION turn-lock
│   │   │   └── AiAgentManager.ts  # Lazy spawn/teardown, mutex guard, active-speaker routing
│   │   └── index.ts               # Server entrypoint & graceful shutdown
│   └── tests/                     # Vitest unit & integration tests mapped to REQ-N
└── frontend/
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts             # COOP/COEP headers for WASM SIMD + backend proxy
    ├── index.html
    ├── public/
    │   └── models/
    │       └── gtcrn.onnx         # Client-side GTCRN streaming ONNX model
    ├── src/
    │   ├── main.tsx
    │   ├── App.tsx                # React Router ('/', '/join')
    │   ├── styles/
    │   │   └── index.css          # Tailwind CSS + dark-slate restrained glassmorphism tokens
    │   ├── audio/
    │   │   ├── gtcrn.worklet.ts   # AudioWorkletProcessor (16kHz framing / ring buffer)
    │   │   ├── gtcrn.worker.ts    # Web Worker running onnxruntime-web WASM/SIMD + STFT/iSTFT
    │   │   └── NoiseCanceller.ts  # Audio pipeline wrapper, toggle, & passthrough fallback
    │   ├── webrtc/
    │   │   ├── signaling.ts       # Typed Socket.IO client + ack wrapper
    │   │   ├── MediasoupClient.ts # Device, Send/Recv transports, DTX/FEC, simulcast, adaptive layers
    │   │   └── FrameCapture.ts    # 1 fps 640x360 JPEG snapshotter (AI-active & listening only)
    │   ├── components/
    │   │   ├── Header.tsx
    │   │   ├── DeviceSelector.tsx
    │   │   ├── MicLevelMeter.tsx
    │   │   ├── VideoGrid.tsx
    │   │   ├── ParticipantTile.tsx
    │   │   ├── AiAgentTile.tsx
    │   │   └── ControlDock.tsx
    │   └── pages/
    │       ├── LandingPage.tsx    # '/'
    │       └── JoinPage.tsx       # '/join' (pre-join lobby -> in-place active call)
    └── tests/                     # Vitest + React Testing Library tests mapped to REQ-N
```

### 2.2 End-to-End Media & AI Data Flow

```text
[Client Mic]
   │
   ▼ (AudioWorklet + Web Worker: onnxruntime-web WASM/SIMD STFT -> GTCRN -> iSTFT)
[GTCRN Noise Cancellation] ──(automatic passthrough fallback if unsupported/unavailable)
   │
   ▼ (mediasoup-client SendTransport: Opus 48kHz, useinbandfec=1; usedtx=1)
[MediaSoup Router (Backend)]
   ├──► Human Peers (RecvTransport, 3-layer VP8 simulcast + adaptive preferredLayers)
   │
   └──► (Lazy: allocated ONLY while AI Agent is active)
        [AudioLevelObserver] ──► selects active speaker(s)
               │
               ▼
        [MediaSoup PlainTransport (Consumer, RTP/Opus 48kHz)]
               │
               ▼ (RFC 3550 strip -> OpusAudioCodec direct 16kHz mono decode)
        [Silero VAD v5 (onnxruntime-node: 512+64 samples -> [1,576])]
               │
               ▼ (Gated: speech frames + pre-roll ONLY when NOT turn-locked)
        [Gemini Live Session (@google/genai, gemini-3.8-live-extended)]
               ▲
               │ (1 fps 640x360 JPEG over Socket.IO ONLY when AI state === 'listening')
        [Client FrameCapture (Screen Share prioritized > Webcam)]
               │
               ▼ (24kHz 16-bit LE mono PCM audio response)
        [AudioBridge] ──► (2x upsample -> 48kHz -> Opus 20ms encode -> RFC 3550 RTP pacer)
               │
               ▼
        [MediaSoup PlainTransport (Producer)] ──► [MediaSoup Router] ──► [All Peers]
```

---

## 3. Interfaces & Data Contracts

### 3.1 Backend Environment Configuration (`AppConfig`)

| Variable | Type | Default | Constraints / Notes |
| --- | --- | --- | --- |
| `PORT` | `number` | `3001` | Valid TCP port `1..65535` |
| `ANNOUNCED_IP` | `string` | `127.0.0.1` | Public/LAN IP announced in MediaSoup ICE candidates |
| `MEDIASOUP_LISTEN_IP` | `string` | `0.0.0.0` | Bind IP for MediaSoup transports |
| `MEDIASOUP_MIN_PORT` | `number` | `40000` | `>= 1024` and `< MEDIASOUP_MAX_PORT` |
| `MEDIASOUP_MAX_PORT` | `number` | `40100` | `<= 65535` and `> MEDIASOUP_MIN_PORT` |
| `MEDIASOUP_WORKERS` | `number` | `Math.min(os.cpus().length, 4)` | Integer `>= 1` |
| `GEMINI_API_KEY` | `string \| undefined` | `undefined` | Optional at boot (human calls work without it); strictly required on `ai:invite` (`AI_CONFIG_MISSING` error if absent) |
| `GEMINI_MODEL` | `string` | `gemini-3.8-live` | Non-empty string |
| `SILERO_VAD_MODEL_PATH` | `string` | `./models/silero_vad.onnx` | Resolved path to Silero VAD v5 ONNX model |
| `CORS_ORIGIN` | `string` | `http://localhost:5173` | Allowed frontend origin(s) |
| `AI_THINKING_TIMEOUT_MS` | `number` | `30000` | Watchdog timeout preventing turn-lock deadlock |
| `LOG_LEVEL` | `'fatal' \| 'error' \| 'warn' \| 'info' \| 'debug' \| 'trace' \| 'silent'` | `'info'` | Global minimum pino log level |
| `LOG_PRETTY` | `boolean` | `true` in dev, `false` in prod/test | Enables `pino-pretty` human-readable log formatting |

### 3.2 REST Health Endpoint

- `GET /health` -> `200 OK`
  ```json
  {
    "status": "ok",
    "workers": 4,
    "roomParticipants": 2,
    "aiState": "absent"
  }
  ```

### 3.3 Socket.IO Signaling Contract

All Client -> Server request events accept an acknowledgment callback returning:

```ts
export type AckResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };
```

#### Client -> Server Events (with Ack)
- `room:join` `{ displayName: string }` -> `{ peerId: string, rtpCapabilities: RtpCapabilities, peers: PeerSummary[], existingProducers: ProducerInfo[], aiState: AiAgentState }`
- `room:leave` `{}` -> `{}`
- `transport:create` `{ direction: 'send' | 'recv' }` -> `{ id: string, iceParameters: IceParameters, iceCandidates: IceCandidate[], dtlsParameters: DtlsParameters }`
- `transport:connect` `{ transportId: string, dtlsParameters: DtlsParameters }` -> `{}`
- `producer:create` `{ transportId: string, kind: 'audio' | 'video', rtpParameters: RtpParameters, appData: { source: 'mic' | 'webcam' | 'screen' } }` -> `{ producerId: string }`
- `producer:pause` `{ producerId: string }` -> `{}`
- `producer:resume` `{ producerId: string }` -> `{}`
- `producer:close` `{ producerId: string }` -> `{}`
- `consumer:create` `{ transportId: string, producerId: string, rtpCapabilities: RtpCapabilities }` -> `{ consumerId: string, producerId: string, peerId: string, kind: 'audio' | 'video', rtpParameters: RtpParameters, appData: ProducerAppData }`
- `consumer:resume` `{ consumerId: string }` -> `{}`
- `consumer:setPreferredLayers` `{ consumerId: string, spatialLayer: number, temporalLayer?: number }` -> `{}`
- `ai:invite` `{}` -> `{ aiState: AiAgentState }`
- `ai:remove` `{}` -> `{ aiState: AiAgentState }`

#### Client -> Server Fire-and-Forget Event
- `ai:videoFrame` `{ jpegBase64: string, source: 'screen' | 'webcam', width: number, height: number, timestamp: number }`
  - Server enforces: peer is joined, AI is active and in `listening` state, decoded size `<= 150 * 1024` bytes (`150 KB`), and per-room max rate `1 fps` (drops frames arriving within `900 ms` of the last accepted frame).

#### Server -> Client Broadcast Events
- `peer:joined` `{ peerId: string, displayName: string }`
- `peer:left` `{ peerId: string }`
- `producer:new` `{ producerId: string, peerId: string, kind: 'audio' | 'video', appData: { source: 'mic' | 'webcam' | 'screen' | 'ai-audio' } }`
- `producer:closed` `{ producerId: string, peerId: string }`
- `producer:paused` `{ producerId: string, peerId: string }`
- `producer:resumed` `{ producerId: string, peerId: string }`
- `ai:state` `{ state: AiAgentState, message?: string }`
- `speaker:active` `{ peerId: string | null }`

Shared types:

```ts
export type AiAgentState =
  | 'absent'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export interface PeerSummary {
  peerId: string;
  displayName: string;
}

export interface ProducerInfo {
  producerId: string;
  peerId: string;
  kind: 'audio' | 'video';
  appData: { source: 'mic' | 'webcam' | 'screen' | 'ai-audio' };
}
```

### 3.4 ONNX Tensor Contracts

#### Server: Silero VAD v5 (`backend/models/silero_vad.onnx`, `onnxruntime-node`)
- Sample rate: `16000 Hz`, mono `Float32Array` normalized to `[-1.0, 1.0]`.
- Frame size: `512` new samples (`32 ms`) prepended with `64` trailing context samples from the previous chunk (zero-padded on the initial chunk).
- **Inputs:**
  - `input`: `tensor(float32)`, shape `[1, 576]`
  - `state`: `tensor(float32)`, shape `[2, 1, 128]` (initialized to zeros)
  - `sr`: `tensor(int64)`, shape `[1]` (`BigInt64Array.from([16000n])`)
- **Outputs:**
  - `output`: `tensor(float32)`, shape `[1, 1]` (speech probability `0.0 .. 1.0`)
  - `stateN`: `tensor(float32)`, shape `[2, 1, 128]` (fed back as `state` on the next chunk)

#### Client: GTCRN Streaming (`frontend/public/models/gtcrn.onnx`, `onnxruntime-web` WASM/SIMD)
- Sample rate: `16000 Hz`, STFT parameters: `n_fft = 512`, `hop_length = 256` (`16 ms`), `sqrt-Hann` analysis/synthesis window.
- **Inputs:**
  - `mix`: `tensor(float32)`, shape `[1, 257, 1, 2]` (257 one-sided frequency bins, real & imaginary)
  - `conv_cache`: `tensor(float32)`, shape `[2, 1, 16, 16, 33]`
  - `tra_cache`: `tensor(float32)`, shape `[2, 3, 1, 1, 16]`
  - `inter_cache`: `tensor(float32)`, shape `[2, 1, 33, 16]`
- **Outputs:**
  - `enh`: `tensor(float32)`, shape `[1, 257, 1, 2]`
  - `conv_cache_out`: `tensor(float32)`, shape `[2, 1, 16, 16, 33]`
  - `tra_cache_out`: `tensor(float32)`, shape `[2, 3, 1, 1, 16]`
  - `inter_cache_out`: `tensor(float32)`, shape `[2, 1, 33, 16]`

### 3.5 Gemini Live API Session Contract (`@google/genai`)

```ts
await ai.live.connect({
  model: config.GEMINI_MODEL, // default: 'gemini-3.8-live'
  config: {
    responseModalities: [Modality.AUDIO],
    realtimeInputConfig: {
      activityHandling: ActivityHandling.NO_INTERRUPTION,
      automaticActivityDetection: { disabled: true },
    },
    systemInstruction: '...', // Concise conversational voice assistant instructions
  },
  callbacks: { onopen, onmessage, onerror, onclose },
});
```

- **Inbound audio:** `{ audio: { data: base64Pcm16k, mimeType: 'audio/pcm;rate=16000' } }` wrapped between `{ activityStart: {} }` and `{ activityEnd: {} }` driven by `SileroVadProcessor`.
- **Inbound video:** `{ video: { data: jpegBase64, mimeType: 'image/jpeg' } }` (only while turn-lock is open in `listening`).
- **Outbound audio:** Base64 `24 kHz` 16-bit LE mono PCM extracted from `serverContent.modelTurn.parts[].inlineData` (`audio/pcm;rate=24000` or `audio/pcm`).

### 3.6 Core Internal Abstractions (DI & Scaling Hooks)

- **`RoomStore` (`backend/src/mediasoup/RoomStore.ts`):**
  ```ts
  export interface RoomStore {
    addPeer(peer: StoredPeer): Promise<void>;
    removePeer(peerId: string): Promise<void>;
    getPeer(peerId: string): Promise<StoredPeer | undefined>;
    listPeers(): Promise<StoredPeer[]>;
    addProducer(producer: StoredProducer): Promise<void>;
    removeProducer(producerId: string): Promise<void>;
    listProducers(): Promise<StoredProducer[]>;
    getAiState(): Promise<AiAgentState>;
    setAiState(state: AiAgentState): Promise<void>;
  }
  ```
  Implemented in v1 by `InMemoryRoomStore`; designed as a clean seam for a future Redis adapter.
- **`PipeTransport` Scaling Hooks (`RoomManager`):** Expose `createPipeToRouter(targetIp, targetPort)` / `consumePipedProducer(...)` method signatures on `RoomManager` ready for multi-node MediaSoup router bridging.
- **Testability Interfaces:**
  - `IVadInferenceSession` (wraps `ort.InferenceSession` for Silero VAD unit tests without requiring a live binary model in fast unit runs, plus an integration/contract check against real tensors).
  - `IGeminiLiveSession` (wraps `@google/genai` Live `Session` so state transitions and `NO_INTERRUPTION` turn-locking can be verified deterministically).
  - `IOpusCodec` (wraps `opusscript` encoder/decoder instances with explicit `dispose()`).

---

## 4. Behavioural Requirements (`REQ-1` – `REQ-20`)

### `REQ-1` — Backend Environment Configuration & Validation
- **Input:** `process.env` variables.
- **Expected Outcome:** `loadConfig(env)` parses and validates all `AppConfig` fields with documented defaults, throws a descriptive `ConfigValidationError` when `PORT`, `MEDIASOUP_MIN_PORT`/`MAX_PORT`, `MEDIASOUP_WORKERS`, `GEMINI_THINKING_LEVEL`, or `AI_THINKING_TIMEOUT_MS` are invalid (e.g., `MIN_PORT >= MAX_PORT`, out-of-range ports, invalid enum), and allows `GEMINI_API_KEY` to be omitted at boot so human-only calls still operate.

### `REQ-2` — MediaSoup WorkerPool, Single-Room Router, AudioLevelObserver, RoomStore & PipeTransport Hooks
- **Input:** `AppConfig`, MediaSoup `createWorker`.
- **Expected Outcome:** `WorkerPool` initializes `config.MEDIASOUP_WORKERS` MediaSoup workers (1 per core up to configured count), distributes routers round-robin, and automatically respawns a worker if one exits unexpectedly. `RoomManager` creates a single `default` MediaSoup `Router` configured with Opus (`48000 Hz`, 2 channels, `useinbandfec=1`, `usedtx=1`) and VP8 (`90000 Hz`) codecs, attaches an `AudioLevelObserver` emitting `speaker:active`, tracks peers/transports/producers/consumers via `RoomStore`, and exposes `PipeTransport` multi-node bridging hooks.

### `REQ-3` — Fastify + Socket.IO Signaling & Participant Lifecycle
- **Input:** HTTP `GET /health` and Socket.IO events (`room:join`, `room:leave`, `transport:create`, `transport:connect`, `producer:create/pause/resume/close`, `consumer:create/resume/setPreferredLayers`, `disconnect`).
- **Expected Outcome:** `GET /health` returns `{ status: 'ok', workers, roomParticipants, aiState }`. Joining validates `displayName` (trimmed, `1..40` chars), assigns a `peerId`, returns router `rtpCapabilities`, existing peers, existing producers, and current `aiState`, and broadcasts `peer:joined`. Transport/producer/consumer creation validates ownership and returns structured `AckResult` errors on invalid inputs or missing entities. Disconnecting or leaving closes all peer transports/producers/consumers and broadcasts `producer:closed` and `peer:left`.

### `REQ-4` — RFC 3550 RTP Parser/Packetizer & `opusscript` Audio Codec Bridge
- **Input:** Raw UDP RTP packets (48 kHz Opus) and raw 24 kHz 16-bit LE mono PCM audio from Gemini.
- **Expected Outcome:**
  - `RtpPacket` accurately parses RFC 3550 headers (handling `V=2`, `P` padding, `X` header extensions, `CC` CSRC count, `PT`, `sequenceNumber`, `timestamp`, `SSRC`) and serializes outbound RTP packets with monotonic sequence numbers and timestamps (`+960` per 20 ms frame at 48 kHz).
  - `OpusAudioCodec` decodes inbound 48 kHz Opus payloads directly to `16000 Hz` mono `Int16Array` PCM via `opusscript(16000, 1, VOIP)` (or configured decode rate), upsamples Gemini's `24000 Hz` PCM `2x` via linear interpolation to `48000 Hz`, encodes exact `960`-sample (`20 ms`) mono frames with `opusscript(48000, 1, AUDIO)`, and exposes `dispose()` to free Emscripten WASM memory.

### `REQ-5` — Server-Side Silero VAD v5 Processor (Hysteresis, Hangover & Pre-Roll)
- **Input:** Continuous `16000 Hz` mono PCM frames (`512` samples per step, normalized `Float32Array`).
- **Expected Outcome:** `SileroVadProcessor` prepends the `64`-sample context window, runs `[1, 576]` inference with persistent `[2, 1, 128]` LSTM state and `sr = 16000n`, and applies hysteresis (`speechStartThreshold = 0.5`, `speechEndThreshold = 0.35`), a `~200 ms` pre-speech ring buffer (so initial syllables aren't clipped), and a configurable hangover window (default `500 ms` / ~15 frames) before emitting `{ type: 'speechStart' }`, `{ type: 'audio', pcm16k }`, and `{ type: 'speechEnd' }`. Exposes `flushSilence()` so Opus DTX pauses (where RTP packets stop arriving) also cleanly emit `{ type: 'speechEnd' }`. When `reset()` is called, LSTM state and ring buffers are cleared.

### `REQ-6` — Gemini Live Extended Thinking Agent & Strict No-Barge-In Turn-Lock State Machine
- **Input:** Silero VAD events (`speechStart`, `audio`, `speechEnd`), 1 fps JPEG frames, and Gemini Live `onmessage` / `onerror` / `onclose` callbacks.
- **Expected Outcome:**
  - Connects via `@google/genai` with `model = config.GEMINI_MODEL`, `thinkingLevel = config.GEMINI_THINKING_LEVEL`, `ActivityHandling.NO_INTERRUPTION`, and `automaticActivityDetection.disabled = true`, awaiting `setupComplete` before entering `listening`.
  - Maintains state machine: `connecting -> listening -> thinking -> speaking -> listening` (plus `error` / `absent`).
  - Supports `sendGreeting()` on room entry using `sendClientContent` under the same strict turn lock (`thinking -> speaking -> listening`).
  - On `speechStart` in `listening`: forwards pre-roll + speech PCM (`audio/pcm;rate=16000`) with `{ activityStart: {} }`.
  - On `speechEnd`: sends `{ activityEnd: {} }`, transitions to `thinking`, and activates **turn lock**.
  - While turn-locked (`thinking`, `speaking`, OR outbound RTP playback queue still draining): **strictly drops** all incoming user audio (`speechStart`/`audio`/`speechEnd`) and video frames without forwarding to Gemini.
  - Emits `24 kHz` PCM audio chunks to `AudioBridge`, transitions to `speaking` on first audio chunk, and unlocks back to `listening` **only after** both Gemini `turnComplete` is received AND `AudioBridge` signals playback buffer drain completion.
  - A `AI_THINKING_TIMEOUT_MS` watchdog recovers cleanly from stalled `thinking` states without deadlocking the room.

### `REQ-7` — Lazy AI Agent Lifecycle (`ai:invite` / `ai:remove`) & Multi-Participant Audio Routing
- **Input:** Socket.IO `ai:invite`, `ai:remove`, existing and newly created human audio producers, and room empty events.
- **Expected Outcome:**
  - `PlainTransport`s, `OpusAudioCodec`, `SileroVadProcessor`, and `GeminiLiveAgent` are **never** allocated until `ai:invite` is received.
  - `ai:invite` is guarded by a concurrency mutex (idempotent if already connecting/active; fails cleanly with `AI_CONFIG_MISSING` if `GEMINI_API_KEY` is missing).
  - All active human audio producers in the room (both already joined and newly joining, skipping the AI's own producer) are consumed simultaneously over the server-side `PlainTransport`, demuxed per SSRC with dedicated `IOpusCodec` decoders, and mixed at `16 kHz` (when multiple streams are active) before entering `SileroVadProcessor -> GeminiLiveAgent` without interrupting an active AI turn.
  - Outbound AI audio is injected via an RTP `PlainTransport` Producer (`appData: { source: 'ai-audio' }`) and broadcast via `producer:new` to all peers, with a brief configurable grace delay (`greetingDelayMs`, default `350 ms`) before `sendGreeting()` begins streaming so connected clients complete `consumer:create` + `recvTransport` DTLS handshake first.
  - `ai:remove` or the last human leaving the room tears down all transports, producers, consumers, WASM codecs, VAD state, and Gemini WebSocket, resetting `aiState` to `absent`.

### `REQ-8` — Backend Multi-Stage Dockerfile, `docker-compose.yml` & Silero Model Fetch Script
- **Input:** `backend/Dockerfile`, `backend/docker-compose.yml`, `backend/scripts/download-models.mjs`.
- **Expected Outcome:**
  - Multi-stage `backend/Dockerfile` (`node:20-slim` builder with `python3`, `make`, `g++` for MediaSoup C++ worker compilation -> lean `node:20-slim` runtime image copying `dist/`, production `node_modules/`, compiled `mediasoup-worker`, and `models/silero_vad.onnx`).
  - `backend/docker-compose.yml` exposes `3001/tcp` and `${MEDIASOUP_MIN_PORT}-${MEDIASOUP_MAX_PORT}` UDP/TCP with `ANNOUNCED_IP` and `.env` support.
  - `download-models.mjs` fetches/verifies `silero_vad.onnx` (and supports `gtcrn.onnx` fetch for frontend setup) with size/existence verification.

### `REQ-9` — Frontend App Shell, Routing (`/`, `/join`), COOP/COEP Vite Config & Design System
- **Input:** Browser navigation to `/` and `/join`; `frontend/vite.config.ts`.
- **Expected Outcome:**
  - React Router configures `/` -> `LandingPage` and `/join` -> `JoinPage` (unknown paths redirect or show clean fallback back to `/`).
  - `vite.config.ts` sets `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers so `onnxruntime-web` WASM SIMD/threads work cleanly in local Vite dev mode, plus `/socket.io` and `/health` proxy targets to the backend.
  - Tailwind CSS design tokens define a restrained dark-slate/obsidian palette (`#0B0F17` base, `#111827` surface, `rgba(255,255,255,0.08)` hairline borders, crisp `Inter`/`Plus Jakarta Sans` typography, muted slate/emerald/amber status accents, and subtle `backdrop-blur-md` frosted glass strictly on floating docks and status pills).

### `REQ-10` — Landing Page (`/`)
- **Input:** User visits `/`.
- **Expected Outcome:** Renders an editorial, uncluttered product landing page highlighting low-latency MediaSoup WebRTC, client-side GTCRN noise cancellation, server-side Silero VAD, and on-demand Gemini 3.8 Live Extended Thinking (no barge-in), with a primary **"Join Meeting"** CTA navigating to `/join` and zero decorative AI-slop clutter.

### `REQ-11` — Client-Side GTCRN Noise Cancellation (`AudioWorklet` + Web Worker + Fallback)
- **Input:** Raw `MediaStream` from `getUserMedia`, GTCRN enabled/disabled boolean, and browser capabilities.
- **Expected Outcome:**
  - `NoiseCanceller` builds a Web Audio graph (`MediaStreamAudioSourceNode -> AudioWorkletNode -> MediaStreamAudioDestinationNode`), feeding `16 kHz` `256`-sample (`16 ms`) frames to a dedicated Web Worker running `onnxruntime-web` WASM/SIMD (`gtcrn.onnx` STFT -> `[1,257,1,2]` + caches -> iSTFT overlap-add).
  - Toggling GTCRN on/off switches cleanly between processed and raw audio without tearing down the WebRTC `SendTransport` audio producer (`track` remains active or swaps via `replaceTrack`).
  - If `AudioWorklet`, WASM, or `gtcrn.onnx` fails to initialize, `NoiseCanceller` logs a structured warning, exposes `fallbackReason`, and seamlessly passes through the clean raw microphone `MediaStreamTrack`.

### `REQ-12` — Pre-Join Lobby on `/join` (Device Preview, Mic Meter, GTCRN Toggle, In-Place Transition)
- **Input:** User navigates to `/join`, selects camera/mic, toggles GTCRN (on by default), enters display name, and clicks **"Enter Call"**.
- **Expected Outcome:**
  - Displays live local camera preview, real-time microphone level meter (reflecting the processed or raw stream), audio/video device selectors, GTCRN noise cancellation toggle (on by default, showing status badge if fallback occurred), and display name input (validated `1..40` chars).
  - Clicking **"Enter Call"** connects Socket.IO, joins the `default` room, initializes `MediasoupClient`, and transitions **in-place** on `/join` to the active call view, cleanly handing over the local media tracks without re-prompting permissions.

### `REQ-13` — `MediasoupClient` (Opus DTX/FEC, 3-Layer VP8 Simulcast, Screen Share & Adaptive Layers)
- **Input:** Router `rtpCapabilities`, local mic/cam/screen tracks, remote `producer:new` / `producer:closed` events.
- **Expected Outcome:**
  - Loads `mediasoup-client` `Device`, creates `send` and `recv` transports, produces mic audio with `codecOptions: { opusDtx: true, opusFec: true }`, and produces webcam video with 3-layer VP8 simulcast encodings (`r0` ~150 kbps / scale 4, `r1` ~450 kbps / scale 2, `r2` ~1500 kbps / scale 1).
  - Supports starting/stopping screen share (`getDisplayMedia`) as a separate video producer (`appData.source = 'screen'`).
  - Automatically adjusts remote video consumer layers via `consumer:setPreferredLayers` (low spatial layer when rendered in multi-tile grid; high layer when pinned/screen-shared).
  - Consumes the `ai-audio` producer seamlessly whenever the Gemini agent joins and plays it through a dedicated `<audio>` element.

### `REQ-14` — Active Call UI (`VideoGrid`, AI Tile, Floating `ControlDock`, Add/Remove AI Button)
- **Input:** Participant list, local/remote media streams, active speaker ID, `aiState`.
- **Expected Outcome:**
  - Responsive `VideoGrid` adapts cleanly from 1 to N human tiles (plus an enlarged stage when a screen share is active) with subtle active-speaker border highlight and mute indicators.
  - When `aiState !== 'absent'`, renders a dedicated **Gemini 3.8 Live** participant tile showing real-time state (`Connecting`, `Listening`, `Thinking`, `Speaking` animated audio indicator, or `Error`) and an explicit **"No Barge-In"** / turn-lock indicator while `thinking` or `speaking`.
  - Floating restrained glassmorphic `ControlDock` provides: Mic mute/unmute, Camera toggle, Screen Share toggle, GTCRN toggle, **"Add Gemini Agent" / "Remove AI Agent"** button (with pending state while connecting), and **Leave Call** (returns to pre-join lobby or `/`).

### `REQ-15` — Client-Side 1 fps Video/Screen-Share JPEG Frame Capture
- **Input:** `aiState`, active local `screen` track and/or `webcam` track.
- **Expected Outcome:**
  - `FrameCapture` runs an interval (`1000 ms`) **only** while `aiState === 'listening'` and at least one local visual track (`screen` prioritized over `webcam`) is live and unmuted.
  - Draws the frame onto an offscreen canvas scaled to fit max `640x360`, encodes as `image/jpeg` (`quality = 0.6`), and emits `ai:videoFrame` over Socket.IO.
  - Immediately stops capturing when `aiState` transitions to `thinking`, `speaking`, `absent`, or when tracks stop.

### `REQ-16` — Verification Gate (TDD, Strict Type Checking, Linting & Docker Build)
- **Input:** Completed `backend/` and `frontend/` codebases.
- **Expected Outcome:**
  - All backend and frontend Vitest suites pass with every `REQ-1`..`REQ-15` mapped to explicit tests.
  - `tsc --noEmit` and ESLint pass cleanly in both `backend/` and `frontend/`.
  - `npm run build` succeeds in both `backend/` and `frontend/`.
  - `docker build ./backend` completes successfully and produces a runnable backend image.

### `REQ-17` — Backend Structured Logging (`pino` + `pino-pretty`)
- **Input:** `LOG_LEVEL`, `LOG_PRETTY`, and all backend runtime modules.
- **Expected Outcome:**
  - `backend/src/logging/logger.ts` creates structured `pino` loggers with ISO timestamps, secret redaction (`GEMINI_API_KEY`, `apiKey`, `authorization`), optional `pino-pretty` transport formatting (`[{component}] {msg}`), and component child loggers across all 13 backend components (`app`, `config`, `mediasoup.worker-pool`, `mediasoup.room-store`, `mediasoup.room-manager`, `signaling.http`, `signaling.socket`, `ai.rtp`, `ai.opus-codec`, `ai.silero-vad`, `ai.audio-bridge`, `ai.gemini-live`, `ai.manager`).
  - Zero `console.*` calls exist anywhere in `backend/src/`.

### `REQ-18` — WebRTC ICE Connectivity, Multi-Participant AI Hearing & Reliable Playback
- **`REQ-18.1` — Local/LAN WebRTC ICE Candidate Resolution & Transport Observability (`RoomManager`, `SignalingServer`):**
  - When `MEDIASOUP_LISTEN_IP === '0.0.0.0'` and `ANNOUNCED_IP === '127.0.0.1'`, `resolveWebRtcListenInfos` discovers up to 2 non-internal, non-link-local (`!169.254.*`) IPv4 LAN addresses (preferring RFC1918 addresses) and advertises UDP + TCP `listenInfos` for those LAN IPs ahead of the `127.0.0.1` loopback fallback. When `ANNOUNCED_IP` is explicitly configured to a non-loopback IP, only that configured `ANNOUNCED_IP` is advertised.
  - `RoomManager` logs `WebRtcTransport` creation (with ICE candidates), `icestatechange`, `dtlsstatechange`, `iceselectedtuplechange`, `connectTransport`, `createConsumer`, and `resumeConsumer` at `info` level; `SignalingServer` logs `broadcastProducerNew` and `broadcastProducerClosed` at `info` level.
- **`REQ-18.2` — Per-SSRC Decoding & 16 kHz PCM Mixing (`AudioBridge`):**
  - Inbound RTP packets are demuxed by `rtp.ssrc`, each with its own `IOpusCodec` decoder allocated via `inboundCodecFactory` (deduplicated cleanly on `close()`).
  - Single active stream uses the zero-latency direct callback path; when 2+ SSRCs are registered or simultaneously active, a 20 ms (`320`-sample @ `16 kHz`) mixer sums all active streams with Int16 `[-32768, 32767]` clamping while bounding per-SSRC drift (`100 ms` max pending buffer).
  - Logs `info` on the first inbound RTP packet per SSRC and on outbound turn queuing/draining.
- **`REQ-18.3` — Simultaneous Consumption of All Human Audio Producers & Greeting Grace Window (`AiAgentManager`):**
  - On `invite()`, subscribes `inboundTransport` consumers for every existing human audio producer in `RoomStore` (skipping video and `ai-audio`), registering each consumer's SSRC with `AudioBridge`.
  - Immediately subscribes newly created human audio producers via `handleHumanAudioProducer(producerId)` (plus `speaker:active` fallback) without closing existing participants' consumers.
  - On `handleProducerClosed(producerId)`, closes only that consumer, unregisters its SSRC, and resets Silero VAD only when zero human input consumers remain.
  - Logs `outboundTransport` `tuple` lock at `info` level and waits `greetingDelayMs` (default `350 ms`) after broadcasting `ai-audio` `producer:new` before calling `sendGreeting()`.
- **`REQ-18.4` — Frontend Late-Joiner AI Playback, Pre-Init Queue & Worker Hardening (`MediasoupClient`, `JoinPage`, `ParticipantTile`, `NoiseCanceller`):**
  - `MediasoupClient` queues `consumeProducer` calls arriving before `recvTransport` initializes, deduplicates concurrent consumes per `producerId`, and logs/forwards `connectionstatechange` via `onTransportStateChange`.
  - `JoinPage` re-attaches `aiAudioRef.current.srcObject` across `[aiAudioStream, phase]` transitions, logs consumer errors visibly instead of swallowing them, and displays a clickable **"Enable call audio"** pill if browser autoplay blocks playback. `ParticipantTile` calls `.play()` when attaching remote participant audio.
  - `NoiseCanceller` catches Worker `error` events and enforces `initTimeoutMs` (`5000 ms` default) so `init()` never hangs and falls back cleanly to raw passthrough.

### `REQ-19` — Drift-Compensated Real-Time Audio Pacing & RTP Timestamp Continuity
- **`REQ-19.1` — Monotonic Drift-Compensated Outbound RTP Pacer (`AudioBridge`):**
  - Outbound pacing uses `process.hrtime.bigint()` with `20_000_000n` (`20 ms`) frame cadence and a `4 ms` early-send tolerance, advancing `nextPacerDueNs += 20_000_000n` per transmitted packet so long-term transmit rate remains locked at `50.0 packets/sec` with zero cumulative drift across platforms (including Windows `15.625 ms` timer ticks). Extreme stalls (`> 200 ms`) clamp `nextPacerDueNs` to prevent large packet bursts.
- **`REQ-19.2` — Outbound Jitter Pre-Buffer & Underrun Recovery (`AudioBridge`):**
  - Encoded outbound frames buffer until `outboundPrebufferFrames` (`3` frames = `60 ms` default, or `min(2, outboundPrebufferFrames)` on mid-turn re-buffer) OR `turnCompleted` is signaled, so short turns flush immediately without stalling while network/API jitter is cushioned. Tracks and logs `outboundUnderruns` on turn drain.
- **`REQ-19.3` — Send-Time RTP Packetization & Wall-Clock Gap Timestamp Continuity (`RtpPacketizer`, `AudioBridge`):**
  - `RtpPacketizer.advanceTimestamp(deltaSamples)` advances the 32-bit unsigned RTP timestamp with wraparound while leaving sequence numbers untouched (no-op for `<= 0` or non-finite inputs).
  - `AudioBridge` stores raw Opus frames in `outboundOpusQueue` and packetizes at send time; after idle silence gaps (`>= 60 ms` since the previous sent RTP packet), advances the RTP timestamp by the extra elapsed `48 kHz` samples and sets the RTP marker bit (`M = 1`) for the new talkspurt.
- **`REQ-19.4` — Drift-Compensated Multi-Speaker Inbound Mixer (`AudioBridge`):**
  - Replaces `setInterval(..., mixIntervalMs)` in the multi-speaker `16 kHz` inbound mixer with the same monotonic `process.hrtime.bigint()` deadline scheduler so concurrent speakers always drain at exact `16,000 samples/sec` without hitting the `100 ms` drift cap.

### `REQ-20` — Switch to Standard Gemini 3.8 Live (`gemini-3.8-live`)
- **`REQ-20.1` — Config & Env Cleanup (`REQ-1` update):**
  - `loadConfig` defaults `GEMINI_MODEL` to `'gemini-3.8-live'` and removes `GEMINI_THINKING_LEVEL` and `ThinkingLevelOption`.
  - `logConfigSummary` omits `geminiThinkingLevel`.
- **`REQ-20.2` — Gemini Live Session Without `thinkingConfig` (`REQ-6` update):**
  - `GeminiLiveAgent.connect()` omits `thinkingConfig` from `ai.live.connect({ config })` while keeping `Modality.AUDIO`, `ActivityHandling.NO_INTERRUPTION`, `automaticActivityDetection.disabled = true`, `AI_THINKING_TIMEOUT_MS` watchdog, and the strict no-barge-in turn lock.
- **`REQ-20.3` — UI Copy Update (`REQ-10`, `REQ-14` update):**
  - `AiAgentTile` replaces `"Extended Thinking"` with `"Live Audio + Vision"` and `"Reasoning before speaking..."` with `"Generating response..."`.
  - `LandingPage` replaces `"Extended Thinking"` / `"extended thinking"` / `"AI reasoning"` copy with `"Gemini 3.8 Live"` live voice & vision copy.

---

## 5. Edge Cases & Error Handling

| Area | Edge Case / Failure Mode | Required Handling |
| --- | --- | --- |
| **No Barge-In** | User speaks during `thinking`, `speaking`, or outbound RTP playback buffer drain | Server turn-lock drops all incoming VAD/audio/video packets until **both** Gemini `turnComplete` and `AudioBridge` queue drain complete. |
| **No Barge-In** | Gemini Live stalls in `thinking` without responding | `AI_THINKING_TIMEOUT_MS` watchdog fires, emits `ai:state: 'error'` (or recovers cleanly to `listening`), and releases the turn lock so the room never deadlocks. |
| **AI Lifecycle** | Two peers click "Add Gemini Agent" simultaneously | `AiAgentManager` uses an async mutex/state guard; second call receives the in-progress/active state instead of spawning duplicate sessions. |
| **AI Lifecycle** | `ai:invite` called without `GEMINI_API_KEY` or missing `silero_vad.onnx` | Returns `{ ok: false, error: { code: 'AI_CONFIG_MISSING' \| 'VAD_MODEL_MISSING', ... } }` and keeps `aiState = 'absent'`. |
| **AI Lifecycle** | Gemini WebSocket closes or errors unexpectedly mid-call | Tears down `PlainTransport`, `OpusAudioCodec`, and `SileroVadProcessor`, sets `aiState = 'error'` with message, allowing clean re-invite. |
| **AI Lifecycle** | Last human participant leaves while AI is active | Automatically runs AI teardown so no zombie Gemini session remains open. |
| **RTP & Audio** | Truncated/malformed RTP packet (`< 12` bytes), padding (`P`), CSRC (`CC`), or extension (`X`) headers | Parser validates length/bounds, extracts exact payload offset, and safely ignores malformed or RTCP packets without crashing. |
| **RTP & Audio** | Corrupt Opus frame or odd-byte PCM chunk | `try/catch` around `opusscript.decode/encode` drops corrupt packet; `opusscript` native instances are always `.delete()`-ed on teardown. |
| **Client GTCRN** | Browser lacks `AudioWorklet` / `SharedArrayBuffer` / WASM SIMD or `gtcrn.onnx` 404s | `NoiseCanceller` catches init error, sets `mode = 'passthrough'`, surfaces non-blocking status badge, and passes raw mic audio seamlessly. |
| **Client GTCRN** | User toggles GTCRN or switches microphone device mid-call | Rebinds audio source / bypass node cleanly without leaking `AudioContext` instances or closing the WebRTC `Producer`. |
| **Video Snapshots** | Frame > `150 KB` or sent faster than `1 fps` | Server drops oversized payloads and throttles within a `900 ms` window per room; client stops capture immediately when track ends. |
| **MediaSoup** | Worker dies unexpectedly | `WorkerPool` logs error and spawns a replacement worker automatically. |
| **Signaling** | Empty/whitespace/`> 40` char `displayName` or duplicate `room:join` from same socket | Rejected via `AckResult` `{ ok: false, error: { code: 'INVALID_INPUT' \| 'ALREADY_JOINED' } }`. |

---

## 6. Efficiency, Scalability & Resource Reduction Design

1. **Zero Server-Side Video Decoding:** Client-side 1 fps `640x360` JPEG capture eliminates FFmpeg/GStreamer VP8/H.264 decoding on the server, preserving CPU for MediaSoup packet forwarding and audio.
2. **Double Audio Gating (`AudioLevelObserver` + Silero VAD):** MediaSoup's C++ `AudioLevelObserver` filters silence before RTP enters Node.js; Silero VAD v5 then filters non-speech background transients so only real speech consumes Gemini Live bandwidth/tokens.
3. **Lazy AI Pipeline Allocation:** `PlainTransport`s, `opusscript` WASM instances, `SileroVadProcessor`, and Gemini WebSockets consume **zero** resources until a user clicks **"Add Gemini Agent"**.
4. **Direct 16 kHz Libopus Decode:** Decoding 48 kHz RTP Opus directly via `opusscript(16000, 1, VOIP)` leverages libopus's internal SILK/CELT downsampling rather than decoding at 48 kHz and resampling in JavaScript.
5. **Opus DTX + FEC & VP8 Simulcast:** `opusDtx: true` reduces idle microphone traffic; 3-layer VP8 simulcast (`180p` / `360p` / `720p`) combined with `consumer:setPreferredLayers` prevents off-screen/small-tile participants from saturating client downlinks.
6. **Multi-Core & Multi-Node Ready:** `WorkerPool` distributes routers across CPU cores; `RoomStore` abstracts room/peer state for future Redis pub-sub scaling; `RoomManager` exposes `PipeTransport` hooks for cross-node router bridging.
7. **Lean Multi-Stage Docker Image:** `backend/Dockerfile` isolates build toolchains (`python3`, `make`, `g++`) in the builder stage and ships a minimal `node:20-slim` runtime image.

---

## 7. Acceptance Criteria

1. `docs/specs/AI-VIDCALL-SPEC.md` is approved before any implementation begins.
2. Every `REQ-1`..`REQ-15` is implemented via strict **Red -> Green -> Refactor** TDD cycles with test names referencing `REQ-N`.
3. Backend Vitest suite (`backend/tests`) passes 100% covering config, worker/room/store, signaling, RTP/Opus codec, Silero VAD v5, Gemini no-barge-in turn-lock, and lazy AI manager.
4. Frontend Vitest + React Testing Library suite (`frontend/tests`) passes 100% covering routing (`/` and `/join`), GTCRN `NoiseCanceller` & passthrough fallback, `MediasoupClient`, `FrameCapture`, pre-join lobby, and active call UI + AI agent controls.
5. `tsc --noEmit`, ESLint, and `vite build` / `tsc` build pass with zero errors in both `backend/` and `frontend/`.
6. `docker build ./backend` succeeds cleanly and passes container health/startup verification.
