# Deepgram Streaming STT & Pipeline Latency Spec

## 1. Goal & Scope

### Goal
Replace client-side in-browser Web Speech API transcription (`BrowserTranscriber`) with **server-side, per-peer Deepgram streaming Speech-to-Text (STT)** on the MediaSoup backend, and instrument the voice and user-turn pipelines to produce a real, stage-by-stage latency report.

### Scope
- **Backend Per-Peer Audio Tap:** Tap each human participant's MediaSoup audio producer (`source === 'mic'` / non-`ai-audio`) via a dedicated `PlainTransport` + RTP/Opus-to-16 kHz PCM decoder (`OpusAudioCodec`), independent of whether the AI agent (`AiAgentManager`) is in the call.
- **Deepgram Streaming Client:** Stream 16 kHz linear16 PCM audio per peer over a persistent Deepgram Live WebSocket (`/v1/listen`) with `interim_results=true`, `endpointing`, and `en-IN` (configurable) language support.
- **Real-Time Signaling & Persistence:**
  - Emit live interim captions (`transcript:interim`) from backend to all room participants via Socket.IO.
  - Persist finalized utterances via `SessionManager.appendTranscript(...)` and broadcast `transcript:entry` (exact per-peer speaker attribution).
  - Emit STT status updates (`transcript:status`: `'idle' | 'listening' | 'paused' | 'unavailable' | 'error'`).
- **Frontend Migration:**
  - Remove `BrowserTranscriber` usage from `JoinPage.tsx` (and deprecate/remove `BrowserTranscriber.ts` or keep only server-driven status/interim/final listeners).
  - Update `SignalingClient` and `CallWorkspacePanel` to consume server-sent `transcript:interim`, `transcript:status`, and `transcript:entry`.
- **Voice & User-Turn Pipeline Latency Instrumentation:**
  - Measure and log real stage-by-stage latencies (in ms) for both:
    1. **STT Pipeline:** RTP packet arrival → Opus decode to 16 kHz PCM → Deepgram WebSocket send → first interim transcript → final utterance transcript → `SessionManager` persist + Socket.IO broadcast.
    2. **AI User-Turn Pipeline:** Inbound RTP → Silero VAD `speechStart` / `speechEnd` → Gemini Live audio send → Gemini first response (audio / `outputTranscription`) → outbound RTP pacer enqueue.

### Explicit Non-Goals
- Running Deepgram on the AI agent's own output audio (AI output continues to use `GeminiLiveAgent`'s `outputAudioTranscription`).
- Client-side fallback to Web Speech API (`SpeechRecognition`).
- Multi-room sharding changes (remains single-room per server instance, matching existing `RoomManager` / `SessionManager`).

---

## 2. Interfaces & Data Contracts

### 2.1 Environment Configuration (`backend/src/config/env.ts`)
Add to `AppConfig`:
- `DEEPGRAM_API_KEY: string | undefined` (optional trimmed string; if unset, server STT reports `'unavailable'` and logs a warning without crashing the server)
- `DEEPGRAM_MODEL: string` (default `'nova-3'`)
- `DEEPGRAM_LANGUAGE: string` (default `'en-IN'`)
- `DEEPGRAM_ENDPOINTING_MS: number` (int, 50–5000, default `300`)

### 2.2 Backend Deepgram Streaming Module (`backend/src/stt/`)
- `IDeepgramStream` & `IDeepgramStreamFactory`:
  ```ts
  export interface DeepgramStreamConfig {
    model: string;
    language: string;
    sampleRate: number; // 16000
    channels: number;   // 1
    encoding: 'linear16';
    interimResults: boolean;
    endpointingMs: number;
    smartFormat: boolean;
    vadEvents?: boolean;
  }

  export interface DeepgramTranscriptEvent {
    text: string;
    isFinal: boolean;
    speechFinal: boolean;
    startSec?: number;
    durationSec?: number;
    receivedAtHrNs: bigint;
  }

  export interface IDeepgramStream {
    sendPcm16k(pcm: Int16Array): void;
    keepAlive(): void;
    close(): void;
  }
  ```
- `DeepgramAudioTap` / `DeepgramTranscriptionManager`:
  - Subscribes to human audio producers (`handleHumanAudioProducer(producerId)`, `handleProducerPaused(peerId, producerId)`, `handleProducerResumed(peerId, producerId)`, `handleProducerClosed(producerId, peerId)`, `handlePeerLeft(peerId)`, `closeAll()`).
  - Creates one MediaSoup `PlainTransport` + `Consumer` per active human audio producer (or shared `PlainTransport` with per-SSRC demuxing) and decodes 48 kHz Opus RTP payloads to 16 kHz mono `Int16Array` PCM using `OpusAudioCodec`.
  - Streams PCM frames to the peer's `IDeepgramStream`.
  - Buffers `is_final` segments until `speech_final` (or endpointing flush) to emit clean finalized utterances to `SessionManager.appendTranscript`, while emitting `transcript:interim` immediately on non-final/pre-`speech_final` updates.

### 2.3 Socket.IO Signaling Contracts (`SignalingServer.ts` & `frontend/src/webrtc/signaling.ts`)
- Server -> Client events:
  - `transcript:interim`: `{ peerId: string; speakerName: string; text: string; timestamp: number }`
  - `transcript:status`: `{ status: ServerSttStatus; message?: string }` where `ServerSttStatus = 'idle' | 'listening' | 'paused' | 'unavailable' | 'error'`
  - `transcript:entry`: `{ entry: TranscriptEntry }` (existing)
- Client -> Server:
  - `transcript:entry` ack handler remains backward-compatible if needed or is no longer called by the frontend.

### 2.4 Latency Telemetry (`PipelineLatencyTracker`)
Structured metrics recorded per utterance / turn and exposed via logger (`stt.latency`, `turn.latency`) and a queryable summary helper (`getLatencyReport()`):
- **STT stages (ms):**
  - `rtpToPcmMs`: RTP packet receipt → Opus decode + 16 kHz resample complete
  - `pcmToDeepgramSendMs`: 16 kHz PCM ready → WebSocket `send()` queued
  - `deepgramInterimMs`: First speech PCM sent → first non-empty interim transcript received
  - `deepgramFinalMs`: Speech end / last audio frame → `is_final`/`speech_final` transcript received
  - `persistAndBroadcastMs`: Final transcript received → `SessionManager.appendTranscript` + Socket.IO `transcript:entry` emitted
- **User-Turn AI stages (ms):**
  - `vadSpeechStartMs`: First speech frame → Silero VAD `speechStart`
  - `vadSpeechEndMs`: Last speech frame → Silero VAD `speechEnd` (hangover)
  - `geminiFirstResponseMs`: VAD `speechEnd` (audio turn complete) → first Gemini audio / `outputTranscription` chunk
  - `outboundPacerMs`: First Gemini 24 kHz PCM chunk → first outbound RTP packet transmitted

---

## 3. Behavioural Requirements

- **REQ-1 (Config & Graceful Degradation):** `loadConfig` parses `DEEPGRAM_API_KEY`, `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE`, and `DEEPGRAM_ENDPOINTING_MS`. If `DEEPGRAM_API_KEY` is missing, the server starts normally, `DeepgramTranscriptionManager` does not open WebSockets, and clients receive `transcript:status` `'unavailable'`.
- **REQ-2 (Full-Call Per-Peer Audio Capture):** Whenever a human peer produces an audio track (`source !== 'ai-audio'`), `DeepgramTranscriptionManager` creates a MediaSoup `PlainTransport` consumer and decodes inbound RTP Opus packets to 16 kHz mono PCM, regardless of whether the AI agent is present, standby, or absent.
- **REQ-3 (Deepgram Live WebSocket Streaming):** For each active unmuted peer audio producer, `DeepgramTranscriptionManager` opens a Deepgram `/v1/listen` WebSocket (`encoding=linear16`, `sample_rate=16000`, `channels=1`, `model`, `language`, `interim_results=true`, `endpointing`, `smart_format=true`) and streams 16 kHz PCM frames.
- **REQ-4 (Mute/Pause & KeepAlive Handling):** When a peer's audio producer is paused (`producer:paused`), stop forwarding silence/audio to Deepgram, clear that peer's interim caption (`transcript:interim` with `text: ''`), and send periodic Deepgram `KeepAlive` messages (or cleanly close/reopen on resume) so the stream does not time out during long mutes. On `producer:resumed`, resume streaming immediately.
- **REQ-5 (Interim & Final Transcript Flow):**
  - Non-final results emit `transcript:interim` via Socket.IO with `{ peerId, speakerName, text, timestamp }`.
  - Finalized results (`is_final` + `speech_final`, or accumulated `is_final` flushed on `speech_final`/close) clear the peer's interim text and call `SessionManager.appendTranscript({ speakerId: peerId, speakerName, speakerRole: 'human', text, timestamp })`, which persists and broadcasts `transcript:entry`.
- **REQ-6 (Cleanup on Leave / Close):** On `producer:closed`, `peer:left`, or server shutdown, flush any pending final text, send Deepgram `CloseStream`, close the WebSocket, close the `PlainTransport` and UDP socket, and dispose the per-peer `OpusAudioCodec`.
- **REQ-7 (Frontend Migration off BrowserTranscriber):**
  - `JoinPage.tsx` no longer instantiates or starts `BrowserTranscriber` (Web Speech API).
  - `JoinPage.tsx` subscribes to `transcript:interim` and `transcript:status` from `SignalingClient` and passes them to `CallWorkspacePanel`.
  - `CallWorkspacePanel.tsx` displays server STT status (`listening`, `paused`, `unavailable`, `error`, `idle`) and live per-peer interim text.
- **REQ-8 (Reconnect / Resilience):** If a peer's Deepgram WebSocket closes unexpectedly while the producer is still active and unmuted, `DeepgramTranscriptionManager` logs the error, emits `transcript:status` `'error'`, and attempts bounded exponential-backoff reconnection; if `401`/`403` auth failure occurs, it stops retrying and sets status `'error'`.
- **REQ-9 (Real Latency Instrumentation):** `DeepgramTranscriptionManager`, `AudioBridge`, and `AiAgentManager` record high-resolution (`process.hrtime.bigint()`) timestamps across the STT and user-turn pipeline stages and emit structured `stt.latency` / `turn.latency` logs plus an aggregated `LatencyReport` (min / p50 / p95 / max per stage).
- **REQ-10 (Verification & Latency Report):** Run full backend + frontend unit/integration tests (mocking Deepgram WebSocket in CI/unit tests, plus an optional live Deepgram integration test when `DEEPGRAM_API_KEY` is configured) and generate a real measured latency report for every stage of the voice and user-turn pipeline.

---

## 4. Edge Cases & Error Handling

- **Missing `DEEPGRAM_API_KEY`:** Server boots cleanly; `transcript:status` is `'unavailable'`; UI shows a clear non-blocking indicator without errors.
- **Empty / Whitespace Transcripts:** Deepgram often emits empty `transcript: ""` on silence/keepalive; ignore empty strings and do not emit `transcript:interim` or `SessionManager.appendTranscript`.
- **Rapid Mute/Unmute:** Clear interim text on pause; do not drop the `PlainTransport` on mute so unmuting has zero MediaSoup setup delay.
- **Multiple Concurrent Speakers:** Each peer has an independent `PlainTransport` + `OpusAudioCodec` + `IDeepgramStream`, preventing cross-speaker audio mixing and guaranteeing accurate `speakerId`/`speakerName`.
- **WebSocket Backpressure / Slow Network:** Bound pre-open PCM buffer (e.g., max ~2 seconds / 100 frames) so memory cannot grow unbounded if Deepgram is slow to connect.

---

## 5. Acceptance Criteria

1. `BrowserTranscriber` is no longer used in `JoinPage.tsx`; transcription works identically in Chrome, Firefox, and Safari without browser `SpeechRecognition`.
2. Human speech is transcribed server-side via Deepgram streaming even when the AI agent is absent or in standby.
3. Interim captions appear in `CallWorkspacePanel` while speaking, and finalized utterances persist to `CallSession.transcript` with accurate `speakerId` and `speakerName`.
4. All existing and new backend + frontend tests, typechecks, and linters pass.
5. A real measured latency report is produced covering each stage of the voice (STT) and user-turn (VAD → Gemini → outbound RTP) pipeline.
