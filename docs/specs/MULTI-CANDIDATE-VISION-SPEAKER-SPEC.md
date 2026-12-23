# Multi-Candidate Simultaneous Vision, Strict Camera-Off Enforcement & Speaker Name Recognition Specification

> **Status:** Approved  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### Goal
Enable the Gemini Live AI agent to:
1. Simultaneously see live video feeds from **all** candidates whose cameras and/or screen shares are on, rendered into a single server-side 1 fps labelled composite JPEG grid where each candidate's tile displays their `displayName` (and `"<Name> (Screen)"` for screen shares). When a participant has **both** their webcam and screen share active, that participant captures and sends **both** `screen` and `webcam` frames simultaneously at 1 fps each, and all candidates' active feeds are composited together.
2. Strictly enforce camera-off privacy on both client and server so that no video from a user with video off reaches Gemini, any cached frame is evicted immediately, and Gemini's visual context is updated so it never hallucinates from stale frames.
3. Accurately identify who is speaking in real time (per-SSRC decoded PCM energy + `AudioLevelObserver` fallback) and pass speaker identity plus active camera visibility context to Gemini Live so it addresses speakers by name and answers video questions about the right candidate (or states their camera is off).

### Explicit Non-Goals
- Server-side VP8/H.264 WebRTC video decoding (continues using client-side 1 fps JPEG frames).
- Adding native OS/font dependencies (uses pure-JS `jpeg-js` + embedded bitmap pixel font so Windows dev and `node:20-slim` Docker builds work identically without `fontconfig` or native addon issues).

---

## 2. Interfaces & Data Contracts

### Backend
- **`RoomStore` (`backend/src/mediasoup/RoomStore.ts`):**
  - Add `paused?: boolean` to `StoredProducer` (default `false`).
  - Add `getProducer(producerId: string): Promise<StoredProducer | undefined>` and `setProducerPaused(producerId: string, paused: boolean): Promise<void>`.
- **`RoomManager` (`backend/src/mediasoup/RoomManager.ts`):**
  - `createProducer` records `paused: false` on `StoredProducer`.
  - `setProducerPaused(peerId, producerId, paused)` updates both the MediaSoup `Producer` and `this.store.setProducerPaused(producerId, paused)`.
- **`SignalingServer` (`backend/src/signaling/SignalingServer.ts`):**
  - Extend `VideoFramePayload` with `peerId: string`: `{ peerId: string; jpegBase64: string; source: 'screen' | 'webcam'; width: number; height: number; timestamp: number }`.
  - Replace single `lastAcceptedFrameAt` with per-`peerId:source` throttling map (`Map<string, number>`, `900 ms` window), cleaned up on disconnect/leave.
  - Gate incoming `ai:videoFrame`: verify the peer currently owns an **unpaused** producer matching `source` (`webcam` or `screen`); otherwise drop the frame.
  - Add optional callbacks on `SignalingServerDeps`:
    - `onProducerPaused?: (peerId: string, producerId: string) => void`
    - `onProducerResumed?: (peerId: string, producerId: string) => void`
    - `onProducerClosed?: (producerId: string, peerId?: string, source?: MediaSourceKind) => void`
    - `onPeerLeft?: (peerId: string) => void`
- **New `VideoCompositor` (`backend/src/ai/VideoCompositor.ts`):**
  - Pure-JS JPEG decode/composite/encode (`jpeg-js`) + embedded crisp 5×7 bitmap font (2× scaled, bold white on dark label bar; diacritics normalized to ASCII).
  - Maintains latest valid frame per `${peerId}:${source}` with `receivedAt` timestamp and staleness TTL (`5000 ms`).
  - Public API:
    - `upsertFrame(entry: { peerId: string; label: string; source: 'webcam' | 'screen'; jpegBase64: string; receivedAt?: number }): void`
    - `evictPeerSource(peerId: string, source: 'webcam' | 'screen'): boolean`
    - `evictPeer(peerId: string): boolean`
    - `getActiveEntries(now?: number): CompositeFeedSummary[]`
    - `renderComposite(options?: { activeSpeakerPeerId?: string | null; activeSpeakerName?: string | null; cameraOffNames?: string[]; now?: number }): { jpegBase64: string; width: number; height: number; feedCount: number } | null`
    - `renderAllCamerasOffFrame(cameraOffNames: string[]): { jpegBase64: string; width: number; height: number }`
    - `clear(): void`
  - Grid layout (optimized for Gemini's 768×768 vision encoder):
    - Top 28px status header bar showing active speaker / active cameras / off cameras (e.g., `SPEAKING: BOB | ON: ALICE, BOB | OFF: CHARLIE`).
    - 1 feed: 1×1 (`640×360` content -> `640×388`); 2 feeds: 1×2 stacked (`640×720` content -> `640×748` so both candidates keep full `640×360` clarity); 3–4 feeds: 2×2 (`960×540` content -> `960×568`); 5–6 feeds: 3×2 (`960×360` content -> `960×388`); 7–9 feeds: 3×3 (`960×540` content -> `960×568`).
    - Each tile has a dark divider border (highlighted in bright emerald `#10B981` when that candidate is the active speaker) and a high-contrast bottom-left name pill (`"Alice"`, `"Bob"`, `"Alice (Screen)"`).
- **`AudioBridge` (`backend/src/ai/AudioBridge.ts`):**
  - Extend `onPcm16k` callback signature (backward-compatible optional 2nd arg):
    `onPcm16k: (pcm16k: Int16Array, meta?: InboundAudioMeta) => void`
    where `InboundAudioMeta = { dominantSsrc: number | null; ssrcRms: ReadonlyMap<number, number> }`.
  - Computes per-SSRC frame RMS energy (above `SPEECH_RMS_FLOOR = 50`) on both the direct single-stream path and multi-speaker mixed path.
- **`GeminiLiveAgent` (`backend/src/ai/GeminiLiveAgent.ts`):**
  - Update `DEFAULT_SYSTEM_INSTRUCTION` to instruct Gemini on:
    - Multi-participant labelled video grid interpretation (`"Name"` / `"Name (Screen)"`).
    - Strict camera-off rule: never claim to see or describe stale video of any participant whose camera is OFF or absent from the latest frame; tell them their camera is off instead.
    - Speaker attribution: use `[Meeting context]` speaker identity to address the speaker by name and answer questions about "my video" / "what am I holding" strictly from that speaker's labelled tile.
  - Extend `sendGreeting(meetingContext?: string): void` to include initial participant roster & camera states.
  - Extend `handleVadEvent(event: VadEvent, turnContext?: { meetingContext?: string }): void`: on `speechEnd` (while `userSpeechActive` is true), sends `session.sendRealtimeInput({ text: turnContext.meetingContext })` **immediately before** `session.sendRealtimeInput({ activityEnd: {} })`.
- **`AiAgentManager` (`backend/src/ai/AiAgentManager.ts`):**
  - Tracks `ssrc -> peerId` on `inputConsumers`, accumulates per-SSRC RMS energy across the current speech segment (`speechStart` -> `speechEnd`) to resolve the dominant speaker(s)' display name(s) (with fallback to `RoomManager`'s last `speaker:active` peer and disambiguation of duplicate display names like `"Alex"`, `"Alex (2)"`).
  - Runs a 1 fps composite flush timer (configurable via `videoCompositeIntervalMs`, only while AI is `listening`) using `VideoCompositor`, plus immediate flush on eviction:
    - When active video feeds > 0: renders and sends the multi-candidate labelled composite JPEG.
    - When active video feeds transition from `> 0` to `0` (all cameras turned off): sends **one** synthetic `"NO ACTIVE VIDEO - ALL CAMERAS OFF"` frame to clear Gemini's visual buffer, then sends 0 frames/sec until a camera resumes.
  - Adds `handleProducerPaused(peerId, producerId)`, `handleProducerResumed(peerId, producerId)`, `handlePeerLeft(peerId)`, and extends `handleProducerClosed(producerId, peerId?, source?)` to evict video feeds too.

### Frontend
- **`SignalingClient` (`frontend/src/webrtc/signaling.ts`):**
  - Add optional `paused?: boolean` to `ProducerInfo`.
- **`FrameCaptureController` (`frontend/src/webrtc/FrameCapture.ts`):**
  - Captures and sends **both** `screen` and `webcam` independently at 1 fps each while `aiState === 'listening'` and each respective track is active.
  - After `await this.encodeTrackFrame(track)` in `captureSource()`, re-verify `this.latestState.aiState === 'listening' && this.activeTracks[source] === track && isTrackActive(track)` before calling `this.options.onFrame(...)`.
- **`JoinPage` (`frontend/src/pages/JoinPage.tsx`):**
  - Track `camEnabled` / `micEnabled` refs so `initDevicesAndPreview` re-applies mute/camera-off states onto newly acquired device tracks.
  - In `handleEnterCall`, if `!camEnabled` (or `!micEnabled`), immediately call `msClient.setCamMuted?.(true)` (and `setMicMuted?.(true)`) right after `startMedia(...)`.
  - Track `producerMetaRef` (`producerId -> { peerId, source, paused }`) and subscribe to `producer:paused` and `producer:resumed` (and honor `existingProducers[].paused`) so remote peers' `isCameraOff` / `isMuted` update accurately in real time.

---

## 3. Behavioural Requirements

- **`REQ-1` (Per-Peer Video Rate-Limiting & Server-Side Producer Gating):** `SignalingServer` enforces the `900 ms` `ai:videoFrame` rate limit independently per `peerId:source` (so multiple candidates and concurrent screen+webcam do not starve each other), attaches `peerId` to forwarded frames, and drops any `webcam` or `screen` frame if the sender has no active, unpaused producer for that source in `RoomStore`.
- **`REQ-2` (Simultaneous Multi-Candidate Labelled Video Compositing):** `VideoCompositor` composites all fresh, active candidate feeds into a single labelled JPEG grid with per-tile `displayName` banners (and `"<Name> (Screen)"` for screen shares), active-speaker border highlight, and a status header bar; `AiAgentManager` forwards this composite at 1 fps while `listening`.
- **`REQ-3` (Strict Camera-Off Enforcement & Visual Buffer Eviction):**
  - Client `FrameCaptureController` captures both active `screen` and `webcam` tracks concurrently when `listening`, and drops any in-flight encoded frame if the track became disabled/null/swapped during encoding.
  - Backend immediately evicts a peer's `webcam` (or `screen`) frame on `producer:pause`, `producer:close`, or `peer:left`.
  - When a peer turns camera off while others stay on, the next composite excludes that peer's pixels completely. When active feeds drop from `> 0` to `0`, a single `"NO ACTIVE VIDEO - ALL CAMERAS OFF"` frame is sent once (when `listening`, or deferred until returning to `listening`) and 0 frames/sec are sent thereafter.
- **`REQ-4` (Pre-Join Lobby Camera-Off, Device Switching & Remote Pause/Resume Sync):** Joining with camera/mic turned off in the lobby pauses the published producer immediately on the server; switching devices preserves `camEnabled` / `micEnabled`; and `JoinPage` handles `producer:paused`, `producer:resumed`, and `existingProducers[].paused` for remote participants.
- **`REQ-5` (Real-Time Per-SSRC Speaker Attribution):** `AudioBridge` computes per-SSRC RMS energy and emits `InboundAudioMeta` alongside `pcm16k`. `AiAgentManager` maps SSRCs to `peerId -> displayName`, accumulates speaker energy across each VAD speech segment, disambiguates duplicate display names, and falls back to `RoomManager`'s active speaker or sole human peer if needed.
- **`REQ-6` (Speaker-Aware & Camera-Aware Gemini Live Responses):** `GeminiLiveAgent` includes multi-participant video-grid, speaker-attribution, and strict camera-off rules in `DEFAULT_SYSTEM_INSTRUCTION`; includes initial roster/camera state in `sendGreeting(...)`; and sends `[Meeting context] Speaker: <name> | Visible video: <...> | Camera off: <...>` via `sendRealtimeInput({ text })` immediately prior to `activityEnd: {}` on each speech turn.
- **`REQ-7` (End-to-End Wiring & Structured Logging):** `backend/src/index.ts` wires `onVideoFrame`, `onProducerPaused`, `onProducerResumed`, `onProducerClosed`, and `onPeerLeft` between `SignalingServer` and `AiAgentManager`; all new backend code uses the existing structured `pino` logger (`BACKEND_COMPONENTS` count and zero `console.*` invariant remain green).

---

## 4. Edge Cases & Error Handling

- **Corrupt / non-JPEG `jpegBase64` payload:** `VideoCompositor.upsertFrame` catches decode errors safely, logs a debug/warn message, and skips the corrupt frame without crashing or breaking other candidates' tiles.
- **Stale client frames (tab suspended / packet loss):** Frames older than `5000 ms` are excluded from composites automatically.
- **Camera toggled off while AI is `thinking` or `speaking`:** Eviction occurs immediately; the one-shot `"ALL CAMERAS OFF"` flush frame (if active feeds reached `0`) is marked pending and flushed as soon as Gemini unlocks back to `listening` (respecting the strict turn lock).
- **Duplicate display names (e.g., two `"Alex"` candidates):** Deterministically disambiguated (`"Alex"`, `"Alex (2)"`) consistently in both the composite tile labels and `[Meeting context]` text.
- **Overlapping speakers in one speech turn:** If two SSRCs both sustain significant speech energy during the same turn, both names are reported (e.g., `Speaker: Alice, Bob (primary: Alice)`).
- **Non-ASCII display names:** Normalized for bitmap label rendering while preserving full Unicode names in `[Meeting context]` text.
- **Backward compatibility:** Existing unit tests for `FrameCaptureController`, `GeminiLiveAgent`, `AudioBridge`, `AiAgentManager`, `SignalingServer`, and `req17-logging` remain passing (with `req3-signaling.test.ts` and `req15-frame-capture.test.ts` updated for the new producer-gating and simultaneous screen+webcam rules).

---

## 5. Acceptance Criteria

1. All `REQ-1` through `REQ-7` implemented via strict TDD (`Red -> Green -> Refactor`) with dedicated Vitest tests referencing `REQ-N` in both `backend/tests` and `frontend/tests`.
2. Pixel-level verification in `VideoCompositor` tests confirming multiple candidates appear simultaneously in distinct grid tiles with labels, and a peer's pixels vanish completely after camera-off eviction.
3. Full `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build` pass with zero errors in both `backend/` and `frontend/`.
