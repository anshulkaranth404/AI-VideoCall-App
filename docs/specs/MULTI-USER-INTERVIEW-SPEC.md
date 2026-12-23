# Multi-User Interview Handling Specification

## 1. Goal & Scope

### Goal
Make joining, participating in, and leaving a single shared interview room (`default`) reliable, race-free, and scalable for multiple equal human participants alongside the AI collaborator.

### In Scope
1. **Accurate Initial Media & Mute/Camera State**: Eliminate the `producer:new` + `producer:paused` race when joining muted/camera-off, and accurately represent peers with missing audio or video devices.
2. **Unified Audio Autoplay Unlock**: Surface browser autoplay blocks on *any* remote participant `<audio>` element (not only the AI audio element) via the existing `Enable call audio` prompt and retry playback on click.
3. **Multi-Screen-Share Handling**: Support multiple participants sharing screens simultaneously without hiding or overwriting another presenter's stream, via a presenter switcher in `VideoGrid`.
4. **Unique Display Name Disambiguation**: Mirror the backend's `resolveUniquePeerLabels` logic on the frontend UI (`ParticipantTile`, `VideoGrid`, `CallWorkspacePanel`) and preserve unique participant labels in `SessionManager`.
5. **AI State & Workspace Synchronization**: Broadcast `ai:state: 'connecting'` to all participants when any user invites the AI, and increment `workspaceBadgeCount` when artifacts arrive while the workspace panel is closed instead of force-opening it for everyone.
6. **Pre-Join Lobby Awareness**: Expose current room participant count, names, and AI state via `GET /api/room/status` so joiners can see who is already in the room before entering.
7. **Graceful Refresh / Reconnect**: Support a per-tab `clientId` on `room:join` so refreshing or reconnecting replaces any stale socket/peer for that `clientId` without leaving a duplicate ghost tile.
8. **Grid & Compositor Scaling**: Add a room capacity guard (`MAX_ROOM_PARTICIPANTS`), paginated/spotlight-friendly grid layout in `VideoGrid` for 5+ participants, and a deterministic tile cap/prioritization in `VideoCompositor`.

### Explicit Non-Goals
- **Multi-room isolation** (multiple concurrent rooms with separate `roomId`s).
- **Participant roles or permissions** (host/interviewer vs. candidate restrictions—all participants remain equal).
- **Authentication or accounts**.

---

## 2. Interfaces & Data Contracts

### Backend

1. **Pre-Join Room Status Endpoint (`SignalingServer`)**
   - `GET /api/room/status`
   - Response `200 OK`:
     ```ts
     {
       participantCount: number;
       participants: Array<{ peerId: string; displayName: string }>;
       aiState: AiAgentState;
       maxParticipants: number;
     }
     ```

2. **Socket `room:join` Payload & Reconnect (`SignalingServer`)**
   - `joinSchema`:
     ```ts
     {
       displayName: string; // trimmed, 1..40 chars
       clientId?: string;   // optional UUID/string persisted in sessionStorage per tab
     }
     ```
   - `RoomStore` / `StoredPeer`:
     ```ts
     export interface StoredPeer {
       peerId: string;
       displayName: string;
       clientId?: string;
     }
     ```
   - If `clientId` matches an existing peer in the room, the server cleans up the stale peer (closing its transports/producers and emitting `producer:closed` / `peer:left`) before registering the new `peerId`, without triggering `onRoomEmpty` during the swap.
   - If the room already has `MAX_ROOM_PARTICIPANTS` (default `8`) distinct peers, `room:join` fails with `RoomError('ROOM_FULL', 'Meeting room is full')`.

3. **Initial Producer Pause State (`SignalingServer` & `RoomManager`)**
   - `producerCreateSchema`:
     ```ts
     {
       transportId: string;
       kind: 'audio' | 'video';
       rtpParameters: Record<string, unknown>;
       appData: { source: 'mic' | 'webcam' | 'screen' };
       paused?: boolean;
     }
     ```
   - `RoomManager.createProducer(..., options?: { paused?: boolean })`:
     - If `options?.paused === true`, calls `await producer.pause()` before returning `StoredProducer` with `paused: true`.
     - `producer:new` broadcasts `StoredProducer` including `paused: true`, eliminating the post-create `producer:paused` race.

4. **AI Connecting Broadcast (`SignalingServer` / `AiAgentManager`)**
   - On `ai:invite`, before awaiting `onAiInvite()`, `SignalingServer` emits `ai:state` with `{ state: 'connecting' }` to all connected peers (when AI is currently `'absent'` or `'error'`). If `onAiInvite()` rejects, `SignalingServer` broadcasts the reverted state (`'absent'` or `'error'`).

5. **Compositor Tile Cap (`VideoCompositor`)**
   - `VideoCompositorOptions`:
     ```ts
     export interface VideoCompositorOptions {
       staleTtlMs?: number;
       jpegQuality?: number;
       maxTiles?: number; // default 6
       logger?: AppLogger;
     }
     ```
   - When active feeds exceed `maxTiles`, `renderComposite` prioritizes `screen` feeds first, then the `activeSpeakerPeerId` webcam feed, then remaining webcam feeds by most recent `receivedAt`.

### Frontend

1. **`SignalingClient` (`frontend/src/webrtc/signaling.ts`)**
   - `connectAndJoin(displayName: string, clientId?: string): Promise<RoomJoinResponse>`
   - `createProducer(params: { ..., paused?: boolean }): Promise<{ producerId: string }>`
   - `fetchRoomStatus(): Promise<RoomStatusResponse>`

2. **`MediasoupClient` (`frontend/src/webrtc/MediasoupClient.ts`)**
   - `startMedia(audioTrack: MediaStreamTrack | null, videoTrack: MediaStreamTrack | null, initialMuted?: { micMuted?: boolean; camMuted?: boolean }): Promise<void>`
   - Passes `paused: true` in `produce()` / `signaling.createProducer()` when `micMuted` or `camMuted` is `true`, and pauses the local `msTypes.Producer` immediately.

3. **Shared Label Disambiguation (`frontend/src/utils/peerLabels.ts`)**
   - `resolveUniquePeerLabels(peers: Array<{ peerId: string; displayName: string }>): Map<string, string>` matching the backend's `Name`, `Name (2)`, `Name (3)` algorithm.

4. **`ParticipantTile` & `VideoGrid`**
   - `ParticipantTile` accepts `onAudioBlocked?: (peerId: string, audioEl: HTMLAudioElement) => void` and `onAudioUnblocked?: (peerId: string) => void`.
   - `VideoGrid` accepts `screenShares?: ScreenShareView[]` (and keeps backwards-compatible `screenShare?: ScreenShareView | null`), `activeScreenSharePeerId?: string | null`, and `onSelectScreenShare?: (peerId: string) => void`.

---

## 3. Behavioural Requirements

- **REQ-1 (Initial Media & Missing Device State):**
  When a peer joins with mic muted or camera off, `MediasoupClient.startMedia` creates the producer with `paused: true` so `producer:new` is broadcast with `paused: true` immediately. Remote peers initialize `isMuted: true` and `isCameraOff: true` until an unpaused `mic`/`webcam` producer is received (or `producer:resumed` arrives). Peers who join without a mic or camera remain `isMuted: true` / `isCameraOff: true`.

- **REQ-2 (Unified Remote Audio Autoplay Unlock):**
  If `audioEl.play()` rejects with an autoplay error on *either* `aiAudioRef` or any remote `ParticipantTile` `<audio>` element, `JoinPage` displays the `Enable call audio` button. Clicking `Enable call audio` calls `.play()` on `aiAudioRef` and all blocked remote `<audio>` elements, clearing the banner once playback succeeds.

- **REQ-3 (Multiple Concurrent Screen Shares):**
  When two or more participants share their screens concurrently, `JoinPage` retains all active `screenStream`s instead of overwriting them. `VideoGrid` renders the selected (defaulting to most recently started or local) screen share in `screen-share-stage` and displays presenter switcher pills when `screenShares.length > 1` so any user can switch between shared screens.

- **REQ-4 (Unique Display Name Disambiguation):**
  When multiple participants join with identical display names (e.g. two `"Alex"`), `JoinPage` uses `resolveUniquePeerLabels` across all participants (local + remote) so tiles, screen-share banners, and `CallWorkspacePanel` display `"Alex"` and `"Alex (2)"`, matching the backend AI context and transcript labels. `SessionManager.ensureActiveSession` records unique participant labels rather than dropping duplicate raw names.

- **REQ-5 (Broadcast AI Connecting State):**
  When any participant clicks `Add Gemini Agent`, `SignalingServer` broadcasts `ai:state: { state: 'connecting' }` to all joined sockets so every participant sees the connecting state and has their `Add Gemini Agent` button disabled while spawn is in flight. If spawn fails, the server broadcasts the resulting `'absent'` or `'error'` state.

- **REQ-6 (Non-Intrusive Workspace Artifact Notification):**
  When `session:artifact` arrives and `workspaceOpen` is `false`, `JoinPage` increments `workspaceBadgeCount` instead of forcing `workspaceOpen` to `true` for all participants. Opening the workspace resets `workspaceBadgeCount` to `0`.

- **REQ-7 (Pre-Join Lobby Room Awareness):**
  While on the pre-join lobby, `JoinPage` fetches `GET /api/room/status` (on mount and periodically or via refresh) and displays how many participants are currently in the call (e.g., `"2 participants in call"` or `"Room is empty"`), plus an indicator if the AI agent is active or if the room is full.

- **REQ-8 (Tab Refresh / Reconnect Cleanup):**
  `JoinPage` generates and stores a `clientId` in `sessionStorage` and passes it in `room:join`. When `SignalingServer` receives `room:join` with a `clientId` that matches an existing connected/stale peer, it cleans up the old socket/peer first (emitting `peer:left` and `producer:closed` for the stale `peerId` without finalizing the session) and then joins the new peer cleanly.

- **REQ-9 (Room Capacity Limit):**
  `RoomManager` / `SignalingServer` enforces a configurable `MAX_ROOM_PARTICIPANTS` (default `8`). Attempting `room:join` when the room is at capacity returns `{ ok: false, error: { code: 'ROOM_FULL', message: '...' } }`, which `JoinPage` displays in `joinError`.

- **REQ-10 (Grid & Compositor Scaling for Larger Groups):**
  In `VideoGrid`, when `totalTiles > 6`, the grid switches to a compact/paginated or spotlight + strip layout (keeping the active speaker and local tile visible and providing page controls for remaining tiles) so tiles remain legible without overflowing `h-screen`. In `VideoCompositor`, `renderComposite` caps rendered tiles at `maxTiles` (default `6`), prioritizing screen shares and the active speaker.

---

## 4. Edge Cases & Error Handling

- **Invalid/Missing `clientId`**: If `clientId` is omitted (e.g. legacy test clients), `room:join` behaves normally without stale-peer eviction.
- **Last peer refreshes**: When the only peer in the room refreshes with the same `clientId`, `cleanupSocketPeer` for the old socket must *not* trigger `onRoomEmpty` (which would tear down the AI agent and finalize the session) while the replacement join is in progress.
- **Autoplay still blocked or element unmounted**: If a remote peer leaves before `Enable call audio` is clicked, their `<audio>` ref is removed from the blocked set cleanly via `onAudioUnblocked`.
- **Screen share stops while selected**: If the currently viewed remote presenter stops sharing while another screen share is active, `VideoGrid` / `JoinPage` automatically falls back to the next active screen share.
- **Invalid `GET /api/room/status` failure in lobby**: If the status fetch fails (e.g., backend starting up), the lobby still allows entering a name and clicking `Enter Call` without blocking the user.

---

## 5. Acceptance Criteria

1. All existing backend (`vitest`) and frontend (`vitest`) test suites continue to pass.
2. New unit/integration tests cover each requirement (`REQ-1` through `REQ-10`) with requirement IDs referenced in test descriptions.
3. Joining with muted mic/camera emits `producer:new` with `paused: true` and renders remote tiles with accurate mute/camera-off badges.
4. Blocked remote `<audio>` playback triggers the `Enable call audio` control and unlocks all blocked audio elements when clicked.
5. Multiple concurrent screen shares can be viewed and switched in `VideoGrid`.
6. Duplicate display names are disambiguated consistently in UI and transcripts.
7. Refreshing a tab replaces the stale peer without duplicating tiles or prematurely ending an active session.
8. `npm run build` / `tsc --noEmit` and linters pass cleanly on both `backend` and `frontend`.
