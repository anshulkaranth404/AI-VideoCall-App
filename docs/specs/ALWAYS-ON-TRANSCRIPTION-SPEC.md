# Always-On Transcription Specification (VAD-Chunked Gemini Flash)

## 1. Goal & Scope

### Goal
Provide live speech-to-text transcription and persistence for meeting participants **even when the Gemini Live AI participant is absent** (`aiState === 'absent'`), using a room-scoped inbound audio tap, per-speaker Voice Activity Detection (VAD), and `gemini-3.5-flash` via `@google/genai` `models.generateContent`.

### In Scope
- Room-scoped inbound participant audio capture (`RoomAudioTap`) independent of `AiAgentManager` lifecycle.
- Per-SSRC (per-participant) 16 kHz PCM buffering and RMS-based VAD utterance segmentation (`VadUtteranceSegmenter`).
- WAV encoding and batch transcription via `GeminiFlashTranscriber` (`gemini-3.5-flash` / `gemini-3.5-flash-lite`, configurable).
- Emitting `TranscriptEntry` (`role: 'user'`, `final: true`) into `SessionManager.addTranscriptEntry(entry, roomId)` so existing `SignalingServer` (`session:transcript`), `CallTranscriptPanel`, `SessionsPage`, and `TranscriptSummaryModule` work seamlessly.
- Clean handoff / deduplication when `AiAgentManager` is invited or leaves so participant speech is never double-transcribed.
- Configuration flags in `AppConfig` (`backend/src/config/env.ts`).

### Explicit Non-Goals
- Adding new third-party STT vendors (Deepgram, AssemblyAI, Whisper binaries) in this phase.
- Modifying frontend transcription UI (`CallTranscriptPanel.tsx`, `SessionsPage.tsx`) or Socket.IO event schemas (`session:transcript`).
- Word-by-word interim (`final: false`) streaming while AI is absent (VAD-chunked batch transcription emits finalized utterances).
- Replacing `GeminiLiveAgent` `outputAudioTranscription` for AI speech.

---

## 2. Interfaces & Data Contracts

### 2.1 Environment Configuration (`backend/src/config/env.ts`)
Add to `AppConfig`:
```ts
TRANSCRIPTION_ENABLED: boolean;              // default: true
GEMINI_TRANSCRIPTION_MODEL: string;          // default: 'gemini-3.5-flash'
TRANSCRIPTION_VAD_RMS_THRESHOLD: number;     // default: 150 (16-bit PCM RMS)
TRANSCRIPTION_SILENCE_HANGOVER_MS: number;   // default: 900
TRANSCRIPTION_MAX_UTTERANCE_MS: number;      // default: 15000
TRANSCRIPTION_MIN_UTTERANCE_MS: number;      // default: 400
```

### 2.2 `ITranscriber` & `GeminiFlashTranscriber` (`backend/src/transcription/GeminiFlashTranscriber.ts`)
```ts
export interface ITranscriber {
  transcribe(wavAudio: Buffer, signal?: AbortSignal): Promise<string>;
}

export interface GeminiFlashTranscriberOptions {
  apiKey: string;
  model: string;
  languageCode?: string; // e.g. 'en-IN'
  timeoutMs?: number;    // default: 15000
  logger?: AppLogger;
}
```
- Wraps `GoogleGenAI.models.generateContent` with `inlineData: { mimeType: 'audio/wav', data: wavAudio.toString('base64') }` and a verbatim transcription prompt.
- Returns trimmed transcript text, or `""` if no speech / empty output.

### 2.3 `VadUtteranceSegmenter` (`backend/src/transcription/VadUtteranceSegmenter.ts`)
```ts
export interface VadSegmenterConfig {
  sampleRate: number;          // 16000
  rmsThreshold: number;        // e.g. 150
  silenceHangoverMs: number;   // e.g. 900
  maxUtteranceMs: number;      // e.g. 15000
  minUtteranceMs: number;      // e.g. 400
  preRollMs?: number;          // e.g. 200 (captures consonant onset before RMS crosses threshold)
}

export interface CompletedUtterance {
  ssrc: number;
  pcm16k: Int16Array;
  startedAtMs: number;
  endedAtMs: number;
}
```
Methods:
- `pushFrame(ssrc: number, pcm16k: Int16Array, nowMs?: number): CompletedUtterance[]`
- `flushSsrc(ssrc: number, nowMs?: number): CompletedUtterance | null`
- `flushAll(nowMs?: number): CompletedUtterance[]`
- `clearSsrc(ssrc: number): void`

### 2.4 `AudioBridge` Per-SSRC Tap (`backend/src/ai/AudioBridge.ts`)
Extend `AudioBridgeCallbacks` with an optional callback:
```ts
onSsrcPcm16k?: (ssrc: number, pcm16k: Int16Array) => void;
```
Invoked when inbound RTP packets for `ssrc` are decoded to 16 kHz PCM, enabling exact per-participant audio streams without cross-talk.

### 2.5 `RoomAudioTap` & `RoomTranscriptionService` (`backend/src/transcription/RoomTranscriptionService.ts`)
```ts
export interface RoomTranscriptionServiceDeps {
  roomId: string;
  config: AppConfig;
  roomManager: RoomManager;
  sessionManager: SessionManager;
  transcriber?: ITranscriber; // injectable for tests
  codecFactory?: () => IOpusCodec;
  logger?: AppLogger;
}
```
Lifecycle methods:
- `start(): Promise<void>` — allocates inbound `PlainTransport` + `AudioBridge` (if `TRANSCRIPTION_ENABLED` and `GEMINI_API_KEY` is present) and subscribes to existing human audio producers.
- `handleProducerNew(peerId: string, producerId: string, kind: 'audio' | 'video'): void`
- `handleProducerClosed(producerId: string): void`
- `setPaused(paused: boolean): Promise<void>` — flushes any active utterances when pausing, stops sending new STT requests while paused.
- `close(): Promise<void>` — flushes pending utterances, closes consumers, `PlainTransport`, and `AudioBridge`, and aborts in-flight STT requests.

### 2.6 `RoomRegistry` & `SignalingServer` Integration
- `RoomInstance` in `backend/src/mediasoup/RoomRegistry.ts` owns an optional `transcriptionService?: RoomTranscriptionService`.
- `RoomRegistry` wires `onProducerNew`, `onProducerClosed`, and `onAiStateChange` (pausing `transcriptionService` when AI state is not `'absent'`, resuming when `'absent'`), and closes `transcriptionService` in `destroyRoom()`.

---

## 3. Behavioural Requirements

- **REQ-1 (Config & Opt-out):** `loadConfig()` parses `TRANSCRIPTION_ENABLED` (default `true`), `GEMINI_TRANSCRIPTION_MODEL` (default `'gemini-3.5-flash'`), and VAD timing/threshold settings with Zod validation. If `TRANSCRIPTION_ENABLED` is `false` or `GEMINI_API_KEY` is unset, `RoomTranscriptionService` remains inactive without erroring or blocking calls.
- **REQ-2 (Always-On Capture):** When a room is created and `TRANSCRIPTION_ENABLED` is `true` with `GEMINI_API_KEY` set, `RoomAudioTap` subscribes to every human `audio` producer (`peerId !== 'ai-agent'`) in the room as participants join and produce audio, regardless of whether the AI agent has been invited.
- **REQ-3 (Per-SSRC VAD Segmentation):** `VadUtteranceSegmenter` tracks each SSRC independently:
  - Maintains a short pre-roll ring buffer (default 200 ms) so word onsets are not clipped.
  - Transitions to active speech when frame RMS ≥ `TRANSCRIPTION_VAD_RMS_THRESHOLD`.
  - Finalizes and emits a `CompletedUtterance` when silence persists for `TRANSCRIPTION_SILENCE_HANGOVER_MS`, or when utterance duration reaches `TRANSCRIPTION_MAX_UTTERANCE_MS`.
  - Discards segments shorter than `TRANSCRIPTION_MIN_UTTERANCE_MS` to avoid wasting API calls on clicks/pops.
- **REQ-4 (WAV Encoding & Transcription):** For each `CompletedUtterance`, `RoomTranscriptionService` prepends a valid 44-byte 16 kHz mono 16-bit PCM RIFF/WAVE header and invokes `ITranscriber.transcribe(wavBuffer)`.
- **REQ-5 (Speaker Attribution & Persistence):** When `transcribe()` returns non-empty text, `RoomTranscriptionService` resolves the speaker's unique display label via `resolveUniquePeerLabels(await roomManager.store.listPeers())` using the SSRC's `peerId` (fallback `'Participant'`), and calls `sessionManager.addTranscriptEntry({ id, speaker, role: 'user', text, timestamp: utterance.startedAtMs, final: true }, roomId)`.
- **REQ-6 (AI Active/Absent Handoff):** When `AiAgentManager` transitions out of `'absent'` (AI invited/active), `RoomTranscriptionService.setPaused(true)` flushes any in-progress VAD utterance and pauses standalone transcription so `GeminiLiveAgent`'s `inputAudioTranscription` remains the sole `user` transcript source without duplicates. When AI returns to `'absent'` (teardown), `RoomTranscriptionService.setPaused(false)` resumes standalone transcription.
- **REQ-7 (Producer & Room Lifecycle Cleanup):** When a participant's audio producer closes or a peer leaves, `RoomTranscriptionService` flushes that SSRC's active utterance (if ≥ `minUtteranceMs`), closes its consumer, and unregisters the SSRC. When the room is destroyed, `close()` tears down the `PlainTransport`, `AudioBridge`, and aborts pending requests.
- **REQ-8 (Serialized Per-SSRC Ordering):** Transcription requests for a given utterance preserve `utterance.startedAtMs` as `TranscriptEntry.timestamp` so `SessionManager.addTranscriptEntry()` keeps chronological order even if two participants finish speaking out of API-response order.

---

## 4. Edge Cases & Error Handling

- **Silent / noise-only audio:** Frames below `TRANSCRIPTION_VAD_RMS_THRESHOLD` never trigger API calls; short bursts < `TRANSCRIPTION_MIN_UTTERANCE_MS` are dropped.
- **Gemini API failure / timeout / rate limit:** If `transcribe()` throws or times out (`AbortSignal`), log a warning with `roomId` and `ssrc` and drop only that chunk—do not crash the room, signaling, or future utterances.
- **Empty or punctuation-only model output:** If `transcribe()` returns whitespace or empty string, do not emit a `TranscriptEntry`.
- **Muted / paused producer:** If a participant mutes (`producer.pause()`), RTP stops arriving; a periodic or on-pause/hangover check flushes any open utterance after `TRANSCRIPTION_SILENCE_HANGOVER_MS` without waiting for the next RTP packet.
- **Participant leaves mid-utterance:** `handleProducerClosed` flushes the buffered speech immediately before closing the consumer, resolving the speaker label from a cached `ssrcToPeerLabel` snapshot if the peer was already removed from `RoomStore`.
- **Room destroyed mid-request:** `AbortController` cancels in-flight `generateContent` calls and guards against calling `sessionManager.addTranscriptEntry` after `closed === true`.

---

## 5. Acceptance Criteria

1. With AI `absent`, two participants speaking in a room produce `session:transcript` WebSocket events and persisted entries in `session.transcript` attributed to their respective display names.
2. When AI is invited, `RoomTranscriptionService` flushes any active utterance and pauses; user speech is not duplicated while AI is active.
3. When AI leaves (`aiState` returns to `'absent'`), `RoomTranscriptionService` resumes and continues transcribing participant speech.
4. `VadUtteranceSegmenter` unit tests verify pre-roll, silence hangover, max utterance cap, min utterance filtering, and multi-SSRC isolation.
5. `RoomTranscriptionService` unit tests (with mocked `ITranscriber`) verify WAV header validity, speaker attribution, error resilience, pause/resume handoff, and cleanup on room/producer close.
6. Backend full test suite (`npm test`), typecheck (`npm run typecheck`), and lint (`npm run lint`) pass with zero regressions.
