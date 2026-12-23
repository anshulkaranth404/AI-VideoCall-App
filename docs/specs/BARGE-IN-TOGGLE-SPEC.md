# Barge-In Toggle on AI Model Card Specification

## 1. Goal & Scope

### Goal
Allow users in an active call to toggle AI barge-in (interruptibility) via a button on the AI model card (`AiAgentTile`) that becomes visible on hover, with state synchronized across the backend (`RoomStore`, `AiAgentManager`, `GeminiLiveAgent`, `AudioBridge`) and all connected clients.

### Explicit Non-Goals
- Enabling Gemini server-side `automaticActivityDetection` (Silero VAD remains the activity detector).
- Reconnecting the Gemini Live WebSocket when toggling barge-in mid-call.

---

## 2. Interfaces & Data Contracts

### Backend
- **`RoomStore` (`backend/src/mediasoup/RoomStore.ts`):**
  - `getBargeInEnabled(): Promise<boolean>` (default `false`)
  - `setBargeInEnabled(enabled: boolean): Promise<void>`
- **`AudioBridge` (`backend/src/ai/AudioBridge.ts`):**
  - `interruptOutbound(): void` — clears `outboundOpusQueue`, resets `outbound48kBuffer`, stops the outbound pacer, and resets `turnCompleted`, `waitingForRebuffer`, and `isFirstPacketOfTurn` so queued AI speech stops immediately.
- **`GeminiLiveAgent` (`backend/src/ai/GeminiLiveAgent.ts`):**
  - `setBargeInEnabled(enabled: boolean): void`
  - `isBargeInEnabled(): boolean`
  - `GeminiLiveAgentCallbacks.onBargeIn?: () => void`
  - `GeminiLiveAgentOptions` (optional 5th param or config): `bargeInEnabled?: boolean` (default `false`).
  - When `bargeInEnabled` is `true` at `connect()`, `realtimeInputConfig.activityHandling` uses `ActivityHandling.START_OF_ACTIVITY_INTERRUPTS`; when `false`, it uses `ActivityHandling.NO_INTERRUPTION`.
- **`AiAgentManager` (`backend/src/ai/AiAgentManager.ts`):**
  - `setBargeInEnabled(enabled: boolean): Promise<boolean>`
  - `getBargeInEnabled(): boolean`
- **`SignalingServer` (`backend/src/signaling/SignalingServer.ts`):**
  - `room:join` ack includes `bargeInEnabled: boolean`.
  - New client->server ack event `ai:set-barge-in` (`{ enabled: boolean }`) -> `{ bargeInEnabled: boolean }`.
  - New server->client broadcast `ai:barge-in` (`{ enabled: boolean }`).

### Frontend
- **`SignalingClient` (`frontend/src/webrtc/signaling.ts`):**
  - `RoomJoinResponse.bargeInEnabled?: boolean`
  - `SignalingEvents['ai:barge-in']: (payload: { enabled: boolean }) => void`
  - `setAiBargeIn(enabled: boolean): Promise<{ bargeInEnabled: boolean }>`
- **`AiAgentTile` (`frontend/src/components/AiAgentTile.tsx`):**
  - New props: `bargeInEnabled?: boolean` (default `false`), `onToggleBargeIn?: () => void`.
  - Hover-revealed toggle button (`data-testid="ai-barge-in-toggle"`) inside the `group` card container (`opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto`).
- **`VideoGrid` (`frontend/src/components/VideoGrid.tsx`) & `JoinPage` (`frontend/src/pages/JoinPage.tsx`):**
  - Pass `bargeInEnabled` and `onToggleBargeIn` from `JoinPage` -> `VideoGrid` -> `AiAgentTile`.

---

## 3. Behavioural Requirements

- **REQ-1 (Hover-Revealed Barge-In Button on Model Card):** `AiAgentTile` renders a `button` (`data-testid="ai-barge-in-toggle"`) that is visually hidden at rest (`opacity-0`) and becomes visible on card hover (`group-hover:opacity-100`) or keyboard focus (`focus:opacity-100`), displaying whether barge-in is On or Off (`aria-pressed`), and invoking `onToggleBargeIn` when clicked. When `bargeInEnabled` is `true`, the `No Barge-In` lock badge is hidden.
- **REQ-2 (Frontend Grid & Signaling Wiring):** `VideoGrid` forwards `bargeInEnabled` and `onToggleBargeIn` to `AiAgentTile`; `SignalingClient.setAiBargeIn(enabled)` emits `ai:set-barge-in` and `JoinPage` syncs state from `room:join` and `ai:barge-in` events.
- **REQ-3 (Backend Barge-In Interruption):** When `bargeInEnabled` is `true` and `GeminiLiveAgent` is `thinking` or `speaking`, `handleVadEvent({ type: 'speechStart' })` interrupts the active AI turn: invokes `onBargeIn()` (calling `AudioBridge.interruptOutbound()`), ignores any remaining audio chunks from the interrupted turn, unlocks the turn, sets `userSpeechActive = true`, sends `activityStart: {}`, and transitions state to `listening`. When `bargeInEnabled` is `false`, existing strict `NO_INTERRUPTION` turn-lock behavior is preserved.
- **REQ-4 (Signaling & RoomStore Persistence):** `SignalingServer` handles `ai:set-barge-in`, updates `AiAgentManager` / `RoomStore`, broadcasts `ai:barge-in` to all clients, and includes `bargeInEnabled` in `room:join`.

---

## 4. Edge Cases & Error Handling

- Toggling barge-in while AI is `absent` updates `RoomStore` / `AiAgentManager` so the next `invite()` starts with that setting.
- `AudioBridge.interruptOutbound()` is safe to call when the outbound queue is already empty or the bridge is closed.
- Non-joined sockets calling `ai:set-barge-in` receive an error ack (`NOT_JOINED`).

---

## 5. Acceptance Criteria

- All `REQ-1` through `REQ-4` tests pass in frontend and backend.
- Full `npm test`, `npm run typecheck`, and `npm run lint` pass in both `backend/` and `frontend/`.
