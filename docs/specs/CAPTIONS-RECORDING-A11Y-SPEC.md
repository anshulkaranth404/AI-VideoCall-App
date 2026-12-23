# Phase 5: Always-On Captions, Cloud Recording & Accessibility — Specification (`CAPTIONS-RECORDING-A11Y-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Milestone:** M5 — Scale & Enterprise  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Elevate **AI-VIDCALL** to enterprise conferencing standards across live accessibility, compliance recording, and mobile responsiveness:
1. **Always-On Streaming Closed Captions (CC)** decoupled from the Gemini Live AI agent—activating lazily per room whenever at least one participant enables CC.
2. **Opt-In Server-Side Cloud Recording** tapping MediaSoup room audio/video via `PlainTransport` -> FFmpeg -> S3/GCS object storage, with strict visual transparency (`REC` indicator) and late-joiner consent.
3. **Recording Playback & Deletion** on `SessionsPage.tsx` via signed object-storage URLs.
4. **Mobile & Tablet Responsive Layout** (bottom-sheet drawers, touch-friendly dock) and **WCAG 2.1 AA Accessibility** (focus trapping, ARIA live announcements, contrast).

### 1.2 Explicit Non-Goals
- Local browser `MediaRecorder` client-side recording downloads (recording is server-side per-room for reliable multi-party capture).
- Multi-language simultaneous caption translation (single-language transcription per room in V1, configurable via `CAPTIONS_LANGUAGE`).
- Editing or trimming recorded video clips in the browser.

---

## 2. Architecture & Module Touchpoints

- **Backend:**
  - `backend/src/config/env.ts` — add `CAPTIONS_ENABLED`, `CAPTIONS_PROVIDER` (`'deepgram' | 'mock'`), `DEEPGRAM_API_KEY`, `CAPTIONS_LANGUAGE`, `RECORDING_ENABLED`, `RECORDING_STORAGE_PROVIDER` (`'local' | 's3' | 'gcs'`), `RECORDING_STORAGE_BUCKET`, `RECORDING_LOCAL_DIR`, `RECORDING_MAX_DURATION_SEC`, `RECORDING_URL_TTL_SEC`.
  - `backend/src/captions/CaptionManager.ts` *(new)* — per-room lazy STT pipeline tapping human mic producers via MediaSoup `PlainTransport` + `OpusAudioCodec` -> streaming STT client, emitting `captions:entry` and saving final entries into `SessionManager`.
  - `backend/src/recording/RecordingManager.ts` *(new)* — per-room MediaSoup `PlainTransport` audio + active video -> FFmpeg child process (`webm`/`mp4`) -> `ObjectStorageAdapter` upload, deterministic cleanup & max duration timer.
  - `backend/src/recording/ObjectStorage.ts` *(new)* — storage interface with `LocalDiskStorage` (dev/tests) and `S3CompatibleStorage` (AWS S3 / GCS HMAC / MinIO).
  - `backend/src/mediasoup/RoomRegistry.ts` — attach optional `CaptionManager` and `RecordingManager` per `RoomInstance`; stop both automatically during `destroyRoom`.
  - `backend/src/sessions/types.ts` — add `recording?: { status: 'recording' | 'processing' | 'ready' | 'failed'; storageKey?: string; durationSec?: number; startedAt: number; endedAt?: number }` on `CallSession`.
  - `backend/src/signaling/SignalingServer.ts` — add `captions:subscribe` (per-socket opt-in), `recording:start` / `recording:stop` (host-only), `GET /api/sessions/:sessionId/recording` (returns signed playback URL), and cascade recording deletion on `DELETE /api/sessions/:sessionId`.
- **Frontend:**
  - `frontend/src/webrtc/signaling.ts` — add `setCaptionsEnabled`, `startRecording`, `stopRecording`, and `captions:entry` / `recording:state` events.
  - `frontend/src/components/CaptionsOverlay.tsx` *(new)* — accessible bottom caption bar (`aria-live="polite"`, font-size selector, up to 2–3 recent lines).
  - `frontend/src/components/RecordingConsentModal.tsx` *(new)* — modal shown to late joiners (or on recording start) confirming awareness with Leave option.
  - `frontend/src/components/ControlDock.tsx` — CC toggle button and host Record / Stop Recording button; responsive mobile overflow/wrapping.
  - `frontend/src/components/FocusTrapModal.tsx` *(new)* — reusable WCAG 2.1 AA modal/drawer focus trap with `Escape` close and focus restoration.
  - `frontend/src/pages/JoinPage.tsx` — caption state, `REC` pill, consent modal, `aria-live` status announcer, responsive bottom-sheet sidebar layout on `<768px`.
  - `frontend/src/pages/SessionsPage.tsx` — embedded `<video controls>` playback when `session.recording?.status === 'ready'`.

---

## 3. Interfaces & Data Contracts

### 3.1 Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| --- | --- | --- | --- |
| `CAPTIONS_ENABLED` | `boolean` | `false` | Requires `DEEPGRAM_API_KEY` if `CAPTIONS_PROVIDER=deepgram` |
| `CAPTIONS_PROVIDER` | `'deepgram' \| 'mock'` | `'deepgram'` | Adapter selection |
| `DEEPGRAM_API_KEY` | `string \| undefined` | `undefined` | Streaming STT API key |
| `CAPTIONS_LANGUAGE` | `string` | `'en-US'` | BCP-47 language tag |
| `RECORDING_ENABLED` | `boolean` | `false` | Enables server-side FFmpeg recording |
| `RECORDING_STORAGE_PROVIDER` | `'local' \| 's3'` | `'local'` | Object storage backend |
| `RECORDING_LOCAL_DIR` | `string` | `'./data/recordings'` | Used when provider is `'local'` |
| `RECORDING_STORAGE_BUCKET` | `string \| undefined` | `undefined` | Required when provider is `'s3'` |
| `RECORDING_MAX_DURATION_SEC` | `number` | `7200` | Integer `60..21600` (2h default cap) |
| `RECORDING_URL_TTL_SEC` | `number` | `900` | Signed playback URL TTL (`60..3600`) |

### 3.2 Signaling & HTTP Contracts
- **`captions:subscribe` (Client -> Server Ack):** `{ enabled: boolean }` -> `{ enabled: boolean, activeCount: number }`.
- **`captions:entry` (Server -> Room):** `{ id: string; peerId: string; speaker: string; text: string; timestamp: number; final: boolean }`.
- **`recording:start` / `recording:stop` (Host -> Server Ack):** `{}` -> `{ state: RecordingState }`.
- **`recording:state` (Server -> Room):** `{ status: 'idle' | 'recording' | 'processing' | 'ready' | 'failed'; startedByPeerId?: string; startedAt?: number; message?: string }`.
- **`GET /api/sessions/:sessionId/recording`:** returns `200 { url: string, mimeType: string, durationSec?: number, expiresAt: number }` (or stream endpoint for `local` provider with session ACL check).

---

## 4. Behavioural Requirements

- **REQ-1 (Lazy Per-Room Closed Captions):**
  - `CaptionManager` starts STT streams only when `captionSubscribers.size > 0` and stops them automatically when the last subscriber disables CC or leaves—incurring zero STT cost when nobody has CC enabled.
  - Emits `captions:entry` to subscribed sockets in `roomId` and persists `final: true` lines into `SessionManager.addTranscriptEntry(..., roomId)`.
  - When Gemini Live AI is also active in the room, avoids duplicating user speech entries by letting `CaptionManager` own human speech transcription while AI continues owning AI output transcription.
- **REQ-2 (Captions Overlay UI):**
  - `ControlDock` displays a **CC** button when `CAPTIONS_ENABLED` is supported.
  - `CaptionsOverlay` displays speaker-attributed live captions near the bottom above `ControlDock`, with configurable font size (`sm | md | lg`) and `aria-live="polite"`.
- **REQ-3 (Server-Side FFmpeg Cloud Recording):**
  - Only the room host (`HOST_REQUIRED`) can trigger `recording:start` and `recording:stop`.
  - `RecordingManager` consumes room audio (and active speaker/screen video) over `PlainTransport`, writes a valid `.webm` / `.mp4` via FFmpeg, enforces `RECORDING_MAX_DURATION_SEC`, uploads to `ObjectStorageAdapter`, updates `CallSession.recording`, and removes temporary local files.
- **REQ-4 (Recording Transparency & Consent):**
  - Starting recording broadcasts `recording:state` (`status: 'recording'`) to the entire room.
  - Every peer sees a persistent red **REC** badge with elapsed timer; non-host peers and late joiners see `RecordingConsentModal` (*"This meeting is being recorded"*) with **Continue** and **Leave Call** buttons.
  - Leaving the last peer automatically stops and finalizes any active recording.
- **REQ-5 (Recording Playback & Cascading Delete):**
  - `SessionsPage` shows a playable video player when `recording.status === 'ready'`, fetched via `GET /api/sessions/:sessionId/recording`.
  - `DELETE /api/sessions/:sessionId` deletes the underlying recording object from storage as well as the session record.
- **REQ-6 (Mobile & Tablet Responsive Layout):**
  - On viewports `< 768px`, sidebars (`Transcript`, `Workspace`, `Chat`, `Participants`) render as accessible bottom sheets (`max-h-[70vh]`) instead of squeezing `VideoGrid` horizontally, and `ControlDock` maintains `>= 44px` touch targets with a clean overflow menu on narrow screens.
- **REQ-7 (WCAG 2.1 AA Accessibility):**
  - All modals and drawers use `FocusTrapModal` (initial focus, Tab wrap, `Escape` dismissal, focus restoration to trigger element).
  - Active call includes an `aria-live="polite"` region announcing peer joins/leaves, hand raises, recording start/stop, and AI state transitions without stealing focus.
  - All interactive controls have descriptive `aria-label`s, visible focus rings, and `>= 4.5:1` text contrast in both light and dark themes.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| FFmpeg binary missing or crashes mid-recording | `RecordingManager` catches process exit, transitions `recording:state` to `'failed'`, cleans up transports/temp files, and notifies room without crashing the SFU. |
| `RECORDING_MAX_DURATION_SEC` reached | Gracefully sends `SIGINT`/`'q'` to FFmpeg, uploads completed segment up to cap, and transitions state to `'ready'`. |
| Late joiner clicks **Leave Call** on recording consent modal | Disconnects cleanly from room without entering media playback. |
| Multiple peers enable and disable CC rapidly | Subscriber set reference-counts cleanly with an idempotent start/stop mutex so STT sockets never leak. |
| Screen reader user presses `Escape` inside bottom sheet or modal | Closes the topmost overlay and returns keyboard focus to the button that opened it. |

---

## 6. Acceptance Criteria

1. Enabling CC subscribes STT only while >=1 viewer opts in, emits live captions, persists finalized lines, and tears down cleanly when disabled or room empties.
2. Host-triggered recording captures multi-peer audio/video, notifies all peers with a **REC** badge and consent modal, uploads to storage, plays back on `/sessions`, and deletes cleanly on session deletion.
3. Mobile viewports (`375px` width) render bottom-sheet drawers and accessible `>= 44px` dock controls with zero horizontal overflow.
4. Automated accessibility/focus-trap/live-region tests and `REQ-1`..`REQ-7` TDD tests pass alongside `test`, `typecheck`, and `lint` in `backend/` and `frontend/`.
