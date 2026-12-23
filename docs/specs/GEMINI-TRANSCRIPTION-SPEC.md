# Gemini Live Transcription Specification

## 1. Goal & Scope

### Goal
Add real-time speech transcription for both user audio and AI (Gemini) audio using Gemini Live's native audio transcription (`inputAudioTranscription` and `outputAudioTranscription`), display the transcript as a section/tab in the call side panel (`CallWorkspacePanel`), persist finalized transcript entries in the session JSON file, and surface them in Past Sessions and Markdown exports.

### Scope
- **Backend:**
  - `backend/src/ai/GeminiLiveAgent.ts`: Enable `inputAudioTranscription` and `outputAudioTranscription` in Gemini Live session config, parse `serverContent.inputTranscription` and `serverContent.outputTranscription`, and emit transcription callbacks.
  - `backend/src/ai/AiAgentManager.ts`: Assemble streaming transcription chunks into `TranscriptEntry` items with speaker attribution (`Gemini` for AI output; active/last resolved human speaker name for user input), flush pending entries on turn completion / interruption / disconnect, and forward updates to `SessionManager` / signaling callbacks.
  - `backend/src/sessions/types.ts`, `SessionManager.ts`, `FileSessionStore.ts`: Add `TranscriptEntry` and `transcript: TranscriptEntry[]` to `CallSession` (with backward-compatible `?? []` handling for older session JSON files) and `transcriptCount` to `CallSessionSummary`.
  - `backend/src/signaling/SignalingServer.ts` & `backend/src/index.ts`: Include `transcript` in `room:join` response and broadcast `session:transcript` Socket.IO events.
- **Frontend:**
  - `frontend/src/webrtc/signaling.ts`: Add `TranscriptEntry`, `transcript` on `CallSession` / `RoomJoinResponse`, `transcriptCount` on `CallSessionSummary`, and `'session:transcript'` event type.
  - `frontend/src/components/CallWorkspacePanel.tsx`: Add a `Transcript` tab/section in the side panel alongside `Artifacts`, showing speaker, role, timestamp, interim/final state, and auto-scroll.
  - `frontend/src/pages/JoinPage.tsx`: Hydrate `transcript` on `room:join`, subscribe to `session:transcript`, reset on leave, and pass `transcript` to `CallWorkspacePanel`.
  - `frontend/src/pages/SessionsPage.tsx`: Display the `Transcript` section in past session details.
  - `frontend/src/utils/sessionMarkdown.ts`: Include `## Transcript` in `formatSessionMarkdown`.

### Explicit Non-Goals
- External STT providers (Deepgram, Sherpa-ONNX, browser `SpeechRecognition`).
- Transcript compaction or AI-generated post-call insights/summaries.

---

## 2. Interfaces & Data Contracts

### `TranscriptEntry` (Backend & Frontend)
```ts
export interface TranscriptEntry {
  id: string;
  speaker: string;
  role: 'user' | 'ai';
  text: string;
  timestamp: number;
  final: boolean;
}
```

### `CallSession` & `CallSessionSummary`
```ts
export interface CallSession {
  sessionId: string;
  roomId: string;
  status: CallSessionStatus;
  startedAt: number;
  endedAt: number | null;
  participants: string[];
  artifacts: CallArtifact[];
  transcript: TranscriptEntry[];
}

export interface CallSessionSummary {
  sessionId: string;
  roomId: string;
  status: CallSessionStatus;
  startedAt: number;
  endedAt: number | null;
  participants: string[];
  artifactCount: number;
  transcriptCount: number;
}
```

### Socket.IO Events
- **`room:join` ack**: includes `transcript?: TranscriptEntry[]` alongside `sessionId` and `artifacts`.
- **`session:transcript` (server -> client)**: `{ entry: TranscriptEntry }` (clients upsert by `entry.id`).

---

## 3. Behavioural Requirements

- **REQ-1 (Gemini Live Transcription Config & Parsing):** `GeminiLiveAgent` configures `inputAudioTranscription: {}` and `outputAudioTranscription: {}` when connecting to Gemini Live, and invokes `onInputTranscript(text, finished)` / `onOutputTranscript(text, finished)` when `serverContent.inputTranscription` or `serverContent.outputTranscription` arrives.
- **REQ-2 (Turn Assembly & Speaker Attribution):** `AiAgentManager` accumulates streaming `inputTranscription` chunks into a user `TranscriptEntry` attributed to the active/last resolved human speaker (falling back to `'Participant'`) and accumulates `outputTranscription` chunks into an AI `TranscriptEntry` attributed to `'Gemini'`. Interim updates are broadcast live; entries are finalized when `finished === true`, on turn completion/interruption, or on disconnect.
- **REQ-3 (Session JSON Persistence):** `SessionManager` stores finalized `TranscriptEntry` items in `CallSession.transcript` and persists them to the session JSON file via `FileSessionStore`. Reading legacy session JSON files without `transcript` safely defaults `transcript` to `[]` and `transcriptCount` to `0`.
- **REQ-4 (Real-time Signaling):** `SignalingServer` returns `session.transcript` in `room:join` and broadcasts `session:transcript` whenever a transcript entry is emitted/updated.
- **REQ-5 (Side Panel Transcript UI):** `CallWorkspacePanel` provides a `Transcript` tab/section alongside `Artifacts`, rendering entries with speaker name, role distinction (`user` vs `ai`), timestamp, and text (including interim entries), plus empty-state messaging when no transcript entries exist.
- **REQ-6 (Past Sessions & Markdown Export):** `SessionsPage` renders the `Transcript` section for selected past sessions, and `formatSessionMarkdown` includes a `## Transcript` section when exporting/copying a session.

---

## 4. Edge Cases & Error Handling
- **Empty/whitespace chunks:** Ignore empty or whitespace-only transcription chunks unless `finished === true` with existing accumulated text to finalize.
- **Barge-in / Interruption:** When an AI turn is interrupted (`interrupted` or `bargeIn`), any non-empty pending AI `outputTranscription` is finalized immediately and subsequent ignored turn messages do not append to it.
- **Disconnect / Session End:** Pending non-empty interim transcript entries are flushed/finalized before the session is finalized so no spoken words are lost.
- **Legacy Session Files:** `FileSessionStore.get()` and `list()` tolerate session JSON files that do not have a `transcript` array.
- **Duplicate/Out-of-order Updates:** Frontend upserts `TranscriptEntry` by `id`, preserving chronological order.

---

## 5. Acceptance Criteria
1. During a live call with the AI agent, both user speech and Gemini's spoken responses appear in real time in the `Transcript` section of `CallWorkspacePanel`.
2. Finalized transcript entries are persisted in `backend/data/sessions/<sessionId>.json` under `transcript`.
3. Past sessions in `SessionsPage` and Markdown exports (`copySessionMarkdown` / `downloadSessionMarkdown`) display the recorded transcript.
4. All new and existing backend & frontend tests, `tsc --noEmit`, and `eslint` pass.
