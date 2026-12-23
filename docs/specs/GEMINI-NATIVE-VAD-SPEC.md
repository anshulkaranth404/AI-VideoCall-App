# Gemini Native Activity Detection & Silero VAD Removal Specification

## 1. Goal & Scope

### Goal
Remove Silero VAD (`SileroVadProcessor`, `onnxruntime-node`, `silero_vad.onnx`, and all `VAD_*` config) completely and switch `GeminiLiveAgent` to **Gemini Live's native server-side `automaticActivityDetection`** with continuous 16 kHz PCM audio streaming and live video compositing, while preserving:
- Accurate, speaker-attributed live & persisted transcripts (`inputTranscription` / `outputTranscription`).
- Toggleable barge-in (`bargeInEnabled` via `AiAgentTile` -> `SignalingServer` -> `AiAgentManager` -> `GeminiLiveAgent` -> `AudioBridge`) without reconnecting the WebSocket.

### Explicit Non-Goals
- Changing frontend `NoiseCanceller` (DeepFilterNet3 / RNNoise) or client WebRTC transport.
- Changing `SessionManager` transcript storage schema or `CallWorkspacePanel` UI.
- Changing `GEMINI_MODEL` (`gemini-3.8-live`) or `thinkingConfig` omission (`REQ-20.2`).

---

## 2. Interfaces & Data Contracts

### Removed Files, Dependencies & Config
- **Delete:** `backend/src/ai/SileroVadProcessor.ts`, `backend/tests/req5-silero-vad.test.ts` (replaced by Gemini native VAD / audio-streaming tests).
- **Remove dependency:** `onnxruntime-node` from `backend/package.json`.
- **Remove model download / Docker steps:** Remove `silero_vad` download from `backend/scripts/download-models.mjs`, remove `--silero-only` download step and `SILERO_VAD_MODEL_PATH` env from `backend/Dockerfile`.
- **Remove from `AppConfig` (`backend/src/config/env.ts` & `backend/.env.example`):**
  - `SILERO_VAD_MODEL_PATH`
  - `VAD_SPEECH_START_THRESHOLD`
  - `VAD_SPEECH_END_THRESHOLD`
  - `VAD_HANGOVER_FRAMES`
  - `VAD_PRE_ROLL_FRAMES`
  - `VAD_INBOUND_SILENCE_TIMEOUT_MS`
- **Remove from `backend/src/logging/logger.ts`:** `'ai.silero-vad'` component name.

### Updated Component Interfaces

#### `GeminiLiveAgent` (`backend/src/ai/GeminiLiveAgent.ts`)
- **Replace `handleVadEvent(event: VadEvent, ...)` with:**
  - `sendAudio16k(pcm16k: Int16Array): void` — streams 16 kHz PCM audio via `session.sendRealtimeInput({ audio: { data, mimeType: 'audio/pcm;rate=16000' } })`.
  - `sendContextUpdate(meetingContext: string): void` — sends `[Meeting context - do not read aloud] ...` via `session.sendRealtimeInput({ text: meetingContext })` when `session` is open and state is `listening`.
- **`connect()` `realtimeInputConfig`:**
  - `activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS`
  - `automaticActivityDetection: { disabled: false }`
  - (`bargeInEnabled` is enforced dynamically in `sendAudio16k` and `handleServerMessage` so toggling barge-in mid-call takes effect immediately without reconnecting.)
- **`handleVideoFrame(jpegBase64: string): void`:**
  - Forwards JPEG snapshot when `session` is connected and `state === 'listening' || (this.bargeInEnabled && this.state === 'speaking')`.

#### `AudioBridge` (`backend/src/ai/AudioBridge.ts`)
- Remove `inboundSilenceTimeoutMs`, `onInboundSilenceTimeout`, and `inboundSilenceTimer` (no local VAD state to flush on DTX).
- Keep `onPcm16k(pcm16k, meta)`, `interruptOutbound()`, `markTurnComplete()`, and `DEFAULT_OUTBOUND_PREBUFFER_FRAMES = 2`.

#### `AiAgentManager` (`backend/src/ai/AiAgentManager.ts`)
- Remove `vadSessionFactory`, `vadSession`, `vad`, `vadProcessingChain`, `inboundSilenceTimeoutMs` option, and `VAD_MODEL_MISSING` error path.
- Add sliding-window speaker energy tracker (`recentSpeakerFrames` / `updateSpeakerAttribution(current, meta)`) so `lastActiveSpeakerPeerId` and `lastSpeakerSummary` stay accurate in real time for `inputTranscription`.
- Send `[Meeting context - do not read aloud] ...` via `agent.sendContextUpdate(...)` when speaker or camera/screen visibility changes (debounced/deduplicated by last sent context string).
- `doFlushCompositeFrame()` sends composite JPEG frames whenever `agent.getState() === 'listening'` or `(this.bargeInEnabled && agent.getState() === 'speaking')`.

---

## 3. Behavioural Requirements

- **REQ-1 (Complete Silero VAD Removal):** No references to `SileroVadProcessor`, `OnnxSileroVadSession`, `onnxruntime-node`, `SILERO_VAD_MODEL_PATH`, or `VAD_*` remain in `backend/src`, `backend/package.json`, `backend/Dockerfile`, or `backend/scripts/download-models.mjs`. `loadConfig({})` succeeds without any `VAD_*` fields.
- **REQ-2 (Gemini Native Activity Detection & Continuous Audio Streaming):** `GeminiLiveAgent.connect()` configures `automaticActivityDetection: { disabled: false }`. While `state === 'listening'`, `AudioBridge.onPcm16k` streams 16 kHz PCM audio directly to `GeminiLiveAgent.sendAudio16k()` without sending manual `activityStart` or `activityEnd` signals.
- **REQ-3 (Toggleable Barge-In Without Reconnect):**
  - When `bargeInEnabled === false` (default): `GeminiLiveAgent.sendAudio16k()` drops/does not forward inbound audio while `turnLocked` is `true` (`thinking` or `speaking`), and ignores any `serverContent.interrupted` event, preserving strict no-barge-in behavior.
  - When `bargeInEnabled === true`: `GeminiLiveAgent.sendAudio16k()` continues streaming inbound audio during `thinking` and `speaking`. When Gemini sends `serverContent.interrupted: true`, `GeminiLiveAgent` aborts in-flight tool calls, invokes `onBargeIn()` (clearing `AudioBridge` outbound queue via `interruptOutbound()` and flushing pending output transcript), unlocks the turn, and transitions to `listening`.
  - Calling `setBargeInEnabled(enabled)` mid-call takes effect immediately on the active session.
- **REQ-4 (Accurate Speaker-Attributed Transcripts):**
  - `AiAgentManager` maintains a rolling speaker-energy window (~1.5 s) from `InboundAudioMeta.ssrcRms` (filtering frames below `SPEECH_RMS_FLOOR`), updating `lastActiveSpeakerPeerId` and `lastSpeakerSummary` continuously.
  - `inputTranscription` chunks attribute the speaker from this rolling window and flush/split cleanly on speaker change, silence gap (`inputTranscriptGapMs`), or start of AI `outputTranscription`.
  - `outputTranscription` chunks flush on `turnComplete` or `onBargeIn`.
- **REQ-5 (Change-Driven Meeting Context & Live Video Streaming):**
  - `AiAgentManager` sends `[Meeting context - do not read aloud] Speaker: ... | Visible video: ... | Camera off: ...` via `agent.sendContextUpdate()` only when the context string changes while `listening` (avoiding per-frame spam).
  - Composite video frames continue to stream on `videoCompositeIntervalMs` while `listening` (and while `speaking` when `bargeInEnabled === true`), keeping visual context synchronized with live audio.

---

## 4. Edge Cases & Error Handling

- **Silent/DTX frames:** When all SSRC RMS values are below `SPEECH_RMS_FLOOR`, `lastActiveSpeakerPeerId` / `lastSpeakerSummary` retains the most recent active speaker (or falls back to sole participant) so trailing `inputTranscription` chunks arriving after a pause are still attributed to the right speaker.
- **Barge-in race:** If `serverContent.interrupted` arrives after `turnComplete` already unlocked the turn, it is a safe no-op.
- **Standby mode:** While `state === 'standby'`, `sendAudio16k`, `sendContextUpdate`, `handleVideoFrame`, and `handleServerMessage` remain no-ops.
- **Disconnect / teardown:** Disconnecting clears any pending speaker window and flushes pending input/output transcripts cleanly.

---

## 5. Acceptance Criteria

- All `REQ-1` through `REQ-5` unit and integration tests pass via Red -> Green -> Refactor TDD.
- Full backend test suite (`npm test` / `vitest run`), `npm run typecheck`, `npm run lint`, and `frontend` tests (`npm test`, `npm run typecheck`, `npm run lint`) pass with zero errors.
