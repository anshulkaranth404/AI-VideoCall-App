# Multi-Room Architecture — Specification (`MULTI-ROOM-SPEC`)

> **Status:** Approved  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Upgrade AI-VIDCALL from a single hardcoded `'default'` room to a concurrent multi-room platform with:
1. **Google Meet–style Room Creation & Shareable Links:** Instant room creation (`New Meeting`) generating a unique room code at `/room/:roomId`, plus joining via code or pasted invite link—with no public room directory.
2. **Ephemeral Room Lifecycle & Capacity Caps:** Rooms allocate a dedicated MediaSoup `Router` round-robin across `WorkerPool` on first join, and automatically tear down their `Router`, `AudioLevelObserver`, `AiAgentManager`, and finalize their `CallSession` when the last participant leaves.
3. **Independent Per-Room AI Agents:** Each room can independently invite, standby, toggle barge-in, and remove its own `GeminiLiveAgent` + `AudioBridge` + `VideoCompositor`, while sharing the global `WorkerPool`, `ToolRegistry`, and `McpClientManager`—protected by a configurable `MAX_CONCURRENT_AI_AGENTS` cap.
4. **Strict Room Isolation:** All Socket.IO broadcasts, active speaker events, WebRTC transports/producers/consumers, transcripts, and Workspace artifacts are isolated per room.
5. **Clean Multi-Room Endpoints & Session History:** Remove legacy single-room `/join` route, `GET /api/room/status` endpoint, single-room `/health` fields (`roomParticipants`, `aiState`), and implicit `'default'` fallback on `room:join` (`roomId` is required). `/sessions` displays all past sessions (including historical `'default'` sessions) with `roomId` badges and filtering.

### 1.2 Explicit Non-Goals
- Public lobby/directory listing active rooms.
- User authentication, room passwords, or host/moderator RBAC permissions.
- Persistent rooms that remain alive when empty or across server restarts.
- Multi-node Redis / `PipeTransport` clustering (existing `RoomStore` and `createPipeToRouter` hooks remain intact for future scaling).
- Multiple AI agents inside the same room.

---

## 2. Architecture Overview

```text
                      ┌──────────────────────────────────────┐
                      │           SignalingServer            │
                      │  (Fastify HTTP + Socket.IO rooms)    │
                      │  socketToMembership: sock -> {r, p}  │
                      └──────────────────┬───────────────────┘
                                         │
                      ┌──────────────────▼───────────────────┐
                      │             RoomRegistry             │
                      │   Map<roomId, RoomInstance>          │
                      │   Caps: MAX_ROOMS, MAX_CONCURRENT_AI │
                      └───────┬──────────────────────┬───────┘
                              │                      │
             ┌────────────────▼───────┐    ┌─────────▼──────────────┐
             │  RoomInstance (room A) │    │  RoomInstance (room B) │
             │  • RoomManager (Router)│    │  • RoomManager (Router)│
             │  • InMemoryRoomStore   │    │  • InMemoryRoomStore   │
             │  • AiAgentManager      │    │  • AiAgentManager      │
             └───────────┬────────────┘    └─────────┬──────────────┘
                         │                           │
         ┌───────────────┴───────────────────────────┴───────────────┐
         │                   Shared Singletons                       │
         │  • WorkerPool (round-robin MediaSoup C++ workers)         │
         │  • SessionManager (Map<roomId, CallSession> + FileStore)  │
         │  • ToolRegistry + McpClientManager (roomId via ctx)       │
         └───────────────────────────────────────────────────────────┘
```

### Module Touchpoints
- **Backend:**
  - `backend/src/rooms/roomId.ts` — room code generator (`xxx-xxxx-xxx`), validator, and normalizer.
  - `backend/src/mediasoup/RoomRegistry.ts` — manages `Map<roomId, RoomInstance>`, creation/teardown mutexes, worker round-robin, and AI concurrency caps.
  - `backend/src/config/env.ts` — `MAX_ROOMS`, `MAX_PARTICIPANTS_PER_ROOM`, `MAX_CONCURRENT_AI_AGENTS`.
  - `backend/src/sessions/SessionManager.ts` — `Map<roomId, CallSession>` with `roomId`-scoped callbacks and `listSessions({ roomId })`.
  - `backend/src/tools/types.ts`, `backend/src/tools/ToolRegistry.ts`, `backend/src/tools/modules/CardGenerationModule.ts`, `backend/src/tools/modules/TranscriptSummaryModule.ts` — thread `roomId` through `ToolExecutionContext`.
  - `backend/src/ai/GeminiLiveAgent.ts`, `backend/src/ai/AiAgentManager.ts` — accept `roomId` and pass it into `toolRegistry.executeTool(...)` and `sessionManager` calls.
  - `backend/src/signaling/SignalingServer.ts` — Socket.IO room scoping (`io.to(roomId)` / `socket.to(roomId)`), `POST /api/rooms`, `GET /api/rooms/:roomId/status`, updated `/health`, `/api/sessions?roomId=`, removal of `/api/room/status` and implicit `'default'` join fallback.
  - `backend/src/index.ts` — wire `RoomRegistry` into `SignalingServer` and graceful shutdown.
- **Frontend:**
  - `frontend/src/utils/roomId.ts` — parse room code or full invite URL, validate format.
  - `frontend/src/App.tsx` — routes `/`, `/room/:roomId`, `/sessions` (`/join` removed completely).
  - `frontend/src/pages/LandingPage.tsx` — "New Meeting" button + "Join with code or link" form.
  - `frontend/src/pages/JoinPage.tsx` — read `:roomId` param, show room code & "Copy Invite Link" in lobby and in-call UI, pass `roomId` to signaling, handle invalid room IDs cleanly.
  - `frontend/src/webrtc/signaling.ts` — `createRoom()`, `fetchRoomStatus(roomId)`, `connectAndJoin(displayName, clientId, roomId)`.
  - `frontend/src/pages/SessionsPage.tsx` — display `roomId` badge on session cards/header, add room filter, replace `/join` link with `/`.

---

## 3. Interfaces & Data Contracts

### 3.1 Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| --- | --- | --- | --- |
| `MAX_ROOMS` | `number` | `50` | Integer `1..1000` |
| `MAX_PARTICIPANTS_PER_ROOM` | `number` | `8` | Integer `2..32` |
| `MAX_CONCURRENT_AI_AGENTS` | `number` | `10` | Integer `1..100` |

### 3.2 Room ID Contract
- **Generated code format:** `xxx-xxxx-xxx` (10 characters + 2 hyphens) using lowercase unambiguous alphabet `abcdefghjkmnpqrstuvwxyz23456789` (no `0, 1, i, l, o`).
- **Accepted custom/normalized format:** trimmed, lowercased, matching `/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/` (3–48 chars; covers generated codes and clean slugs).
- **URL extraction (frontend):** accepts either a raw code (`abc-defg-hij`) or a full URL containing `/room/<roomId>`.

### 3.3 HTTP API Endpoints
| Method & Path | Response / Behavior |
| --- | --- |
| `POST /api/rooms` | Returns `201 { roomId: string }`. Checks `activeRooms < MAX_ROOMS`; returns `503 { error: { code: 'ROOM_LIMIT_REACHED', message } }` if at capacity. Does **not** pre-allocate a MediaSoup `Router`. |
| `GET /api/rooms/:roomId/status` | Validates `roomId` (`400 INVALID_ROOM_ID` if invalid). Returns `200 { roomId, exists, participantCount, participants, aiState, maxParticipants }`. When the room has no active participants yet, returns `exists: false, participantCount: 0, participants: [], aiState: 'absent'`. |
| `GET /api/sessions?roomId=<id>` | Returns `{ sessions }` (filtered to `roomId` when provided; all sessions otherwise). |
| `GET /api/sessions/:sessionId` | Returns `{ session }` or `404 SESSION_NOT_FOUND`. |
| `DELETE /api/sessions/:sessionId` | Deletes ended session or returns `409 SESSION_ACTIVE` / `404`. |
| `GET /health` | Returns `{ status: 'ok', workers, activeRooms, maxRooms, totalParticipants, activeAiAgents, maxConcurrentAiAgents, loadedTools?, mcpServers? }`. |

### 3.4 Socket.IO Signaling Contract
- **`room:join` payload:**
  ```ts
  { roomId: string; displayName: string; clientId?: string }
  ```
  - `roomId` is required and normalized/validated via `normalizeRoomId`.
  - Ack returns `{ roomId, peerId, rtpCapabilities, peers, existingProducers, aiState, bargeInEnabled, sessionId?, artifacts?, transcript? }`.
- **Room-scoped broadcasts:** Every server broadcast (`peer:joined`, `peer:left`, `producer:new`, `producer:paused`, `producer:resumed`, `producer:closed`, `ai:state`, `ai:barge-in`, `ai:tool-status`, `speaker:active`, `session:artifact`, `session:artifact-removed`, `session:transcript`) is emitted strictly to `io.to(roomId)` or `socket.to(roomId)`.

### 3.5 Tool Execution Context (`backend/src/tools/types.ts`)
```ts
export interface ToolExecutionContext {
  signal: AbortSignal;
  roomId?: string;
}
```
- `CardGenerationModule` and `TranscriptSummaryModule` target `sessionManager` using `ctx.roomId ?? 'default'`.

---

## 4. Behavioural Requirements

- **REQ-1 (Room ID Generation & Validation):** `generateRoomId()` produces cryptographically random `xxx-xxxx-xxx` codes from the unambiguous alphabet; `normalizeRoomId()` trims/lowercases and rejects invalid strings with `RoomError('INVALID_ROOM_ID', ...)`. `loadConfig()` validates `MAX_ROOMS`, `MAX_PARTICIPANTS_PER_ROOM`, and `MAX_CONCURRENT_AI_AGENTS`.
- **REQ-2 (Room Creation & Status Endpoints):** `POST /api/rooms` returns a unique `roomId` not currently active, and returns `503 ROOM_LIMIT_REACHED` when active rooms reach `MAX_ROOMS`. `GET /api/rooms/:roomId/status` returns live room status or empty `exists: false` status for unjoined valid rooms (`400 INVALID_ROOM_ID` if invalid). Legacy `GET /api/room/status` is removed.
- **REQ-3 (Lazy Multi-Room Allocation & Worker Balancing):** `RoomRegistry.getOrCreateRoom(roomId)` lazily creates a `RoomInstance` (MediaSoup `Router` via `workerPool.getNextWorker()`, `AudioLevelObserver`, `InMemoryRoomStore`, `AiAgentManager`) on first join, deduplicating concurrent creation requests for the same `roomId` and enforcing `MAX_ROOMS`.
- **REQ-4 (Ephemeral Cleanup on Last Peer Leave):** When the last participant leaves a room, `RoomRegistry.destroyRoom(roomId)` tears down that room's `AiAgentManager`, finalizes its `CallSession`, closes its `RoomManager` (Router + observer), removes event listeners, and deletes the room entry—without affecting other active rooms.
- **REQ-5 (Strict Signaling & Media Isolation):** Peers in Room A and Room B never receive each other's Socket.IO events, producers, active speaker updates, transcripts, or Workspace artifacts. Stale `clientId` eviction only applies within the target `roomId`. `room:join` requires a valid `roomId`.
- **REQ-6 (Per-Room Participant Capacity):** Each room independently enforces `MAX_PARTICIPANTS_PER_ROOM` (returning `ROOM_FULL`), without blocking joins in other rooms.
- **REQ-7 (Independent Per-Room AI Agents & Concurrency Cap):** Rooms independently invite, standby, toggle barge-in, and remove their own AI agents. If `activeAiAgents >= MAX_CONCURRENT_AI_AGENTS`, `ai:invite` rejects with `RoomError('AI_LIMIT_REACHED', ...)` while leaving other rooms unaffected.
- **REQ-8 (Multi-Room Sessions & Room-Scoped Built-in Tools):** `SessionManager` tracks concurrent active sessions per `roomId` (recording `roomId` in persisted JSON). `generate_card` and `summarize_transcript` operate strictly on the invoking agent's `roomId` session. `GET /api/sessions?roomId=...` filters sessions by room.
- **REQ-9 (Graceful Shutdown):** Backend shutdown tears down all active rooms' AI agents, finalizes all active sessions, and closes all routers and workers cleanly.
- **REQ-10 (Frontend Routing & Landing Page):** `/join` is removed (`*` redirects to `/`). Landing page offers **"New Meeting"** (calls `POST /api/rooms` and navigates to `/room/:roomId`) and **"Join with code or link"** (parses code or URL and navigates to `/room/:roomId`). `/room/:roomId` loads `JoinPage` for that room.
- **REQ-11 (Frontend Room Lobby, Invite Copy & Session History):** `JoinPage` displays the room code and a one-click **"Copy Invite Link"** button in both lobby and active call states, handles room-specific errors cleanly, and `SessionsPage` displays `roomId` badges with a room filter.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| Concurrent first joins to the same new `roomId` | Per-room creation mutex ensures only one MediaSoup `Router` and `RoomInstance` are created; both peers join the same room. |
| Peer joins a `roomId` while it is mid-teardown | `getOrCreateRoom(roomId)` awaits the in-flight teardown promise before allocating a fresh `RoomInstance`. |
| Invalid `roomId` in URL, REST, or `room:join` | Backend rejects with `INVALID_ROOM_ID` (`400` HTTP / Socket ack error); frontend shows a clear error card with a link back to `/`. |
| `MAX_ROOMS` reached | `POST /api/rooms` returns `503 ROOM_LIMIT_REACHED`; `room:join` for a new room rejects with `ROOM_LIMIT_REACHED` (existing active rooms still accept joins up to `MAX_PARTICIPANTS_PER_ROOM`). |
| `MAX_CONCURRENT_AI_AGENTS` reached | `ai:invite` returns `AI_LIMIT_REACHED` and resets room AI state to `'absent'` without disrupting the call. |
| Same browser/user opens two rooms in two tabs | `clientId` stale-peer eviction is scoped per `roomId`, so joining Room B does not evict the user from Room A. |
| AI agent fails during `spawnAgent()` in Room A | Error is contained to Room A; Room B's AI agent and media continue uninterrupted, and the AI concurrency slot is released. |
| `GET /api/rooms/:roomId/status` for a not-yet-joined room | Returns `200` with `exists: false, participantCount: 0, participants: [], aiState: 'absent'` so the lobby preview renders cleanly. |

---

## 6. Acceptance Criteria

1. Two or more concurrent rooms can run simultaneously with independent video/audio grids, independent AI agents, independent transcripts, and independent Workspace cards, with zero cross-room leakage.
2. Leaving the last participant from Room A closes Room A's Router, stops Room A's AI agent, and finalizes Room A's session while Room B remains completely unaffected.
3. Capacity limits (`MAX_ROOMS`, `MAX_PARTICIPANTS_PER_ROOM`, `MAX_CONCURRENT_AI_AGENTS`) are enforced with deterministic error codes.
4. Users can create a room from the Landing Page, copy and share `/room/:roomId`, join via code or pasted URL, and filter past sessions by `roomId` on `/sessions`.
5. Legacy `/join` route and `/api/room/status` endpoint are completely removed.
6. All new requirements (`REQ-1` through `REQ-11`) are covered by passing unit/integration tests written via strict TDD (`Red -> Green -> Refactor`), and the full backend + frontend test suites, linters, and type-checkers pass with zero regressions.
