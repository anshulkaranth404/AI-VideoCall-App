# AI Agent Standby & Dismiss Confirmation Specification

## 1. Goal & Scope

### Goal
1. **Standby Mode on Agent Card (`AiAgentTile`):** Add a Standby toggle button on the AI agent card that deactivates the agent (`standby` state) so it neither takes in audio/video input nor gives out audio/tool output, while keeping the Gemini Live session connected so conversation context is preserved. Clicking Standby again reactivates the agent to `listening` with its prior context intact.
2. **Dismiss Confirmation Modal:** Add a confirmation popup modal ("Are you sure?") when the user triggers the dismiss/remove AI agent action so accidental clicks do not destroy the agent's conversation context.

### Explicit Non-Goals
- Closing or reconnecting the Gemini Live WebSocket when entering or exiting standby.
- Persisting standby state across full server restarts or after dismissing the agent (`absent`).

---

## 2. Interfaces & Data Contracts

### Shared State
- **`AiAgentState`** (`backend/src/mediasoup/RoomStore.ts` & `frontend/src/webrtc/signaling.ts`):
  - Add `'standby'`: `'absent' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'standby' | 'error'`.

### Backend
- **`GeminiLiveAgent` (`backend/src/ai/GeminiLiveAgent.ts`):**
  - `setStandby(standby: boolean): AiAgentState`
    - When `standby === true` and `this.session` is active (not `'absent'` or `'error'`): clears watchdog, aborts in-flight tool calls, resets turn-lock/speech/transcript flags (`turnLocked = false`, `userSpeechActive = false`, `pendingOutputTranscript = ''`, `receivedAudioInTurn = false`, `geminiTurnComplete = false`, `playbackDrained = false`, `ignoringInterruptedTurn = false`), keeps `this.session` open, and transitions state to `'standby'`.
    - When `standby === false` and `this.state === 'standby'`: transitions state back to `'listening'` without reconnecting or sending an entry greeting.
  - Input & output gating: while `this.state === 'standby'`, `handleVadEvent`, `handleVideoFrame`, `sendGreeting`, `handleServerMessage`, `handleToolCalls`, and `notifyPlaybackDrained` are no-ops so no audio/video is sent to Gemini and no model audio/tool calls/state transitions are emitted.
- **`AiAgentManager` (`backend/src/ai/AiAgentManager.ts`):**
  - `setStandby(standby: boolean): Promise<AiAgentState>`
    - If `!this.active`, returns `'absent'`.
    - When `standby === true`: calls `current.bridge.interruptOutbound()`, `current.vad.reset()`, clears `current.turnSpeakerEnergy` and `current.recentPreSpeechMeta`, and calls `current.agent.setStandby(true)`.
    - When `standby === false`: calls `current.agent.setStandby(false)`.
  - Input gating: while `agent.getState() === 'standby'`, `onPcm16k`, `onInboundSilenceTimeout`, `ingestVideoFrame`, and `doFlushCompositeFrame` do not forward audio, VAD events, or video frames to the agent.
- **`SignalingServer` (`backend/src/signaling/SignalingServer.ts`) & `backend/src/index.ts`:**
  - `SignalingServerDeps.onAiStandby?: (standby: boolean) => Promise<AiAgentState>`
  - New client->server ack event `ai:set-standby` (`{ standby: boolean }`) -> `{ aiState: AiAgentState }`.
  - `backend/src/index.ts` wires `onAiStandby: (standby) => aiManager.setStandby(standby)`.

### Frontend
- **`SignalingClient` (`frontend/src/webrtc/signaling.ts`):**
  - `setAiStandby(standby: boolean): Promise<{ aiState: AiAgentState }>` emitting `'ai:set-standby'`.
- **`AiAgentTile` (`frontend/src/components/AiAgentTile.tsx`):**
  - New prop: `onToggleStandby?: () => void`.
  - Renders a Standby toggle button (`data-testid="ai-standby-toggle"`, `aria-pressed={aiState === 'standby'}`) in the card header.
  - When `aiState === 'standby'`, the card remains visible, shows a clear standby visual state (muted styling, flat equalizer bars, "Standby" status text), and clicking the button calls `onToggleStandby` to resume.
- **`VideoGrid` (`frontend/src/components/VideoGrid.tsx`):**
  - New prop: `onToggleStandby?: () => void`, forwarded to `AiAgentTile`.
- **`ControlDock` (`frontend/src/components/ControlDock.tsx`):**
  - Treats `'standby'` as an active/present AI state (`aiPresent = listening | thinking | speaking | standby`) so the user can still dismiss the agent from the dock while it is on standby.
- **`JoinPage` (`frontend/src/pages/JoinPage.tsx`):**
  - Wires `onToggleStandby` to call `signaling.setAiStandby(aiState !== 'standby')`.
  - Adds a confirmation modal (`data-testid="dismiss-ai-modal"`) when dismissing the AI agent (`aiPresent === true`), asking "Are you sure?" with **Cancel** and **Dismiss** actions.

---

## 3. Behavioural Requirements

- **REQ-1 (Agent Card Standby Button & Visual State):** `AiAgentTile` renders a clickable Standby button (`data-testid="ai-standby-toggle"`) with `aria-pressed={aiState === 'standby'}` that invokes `onToggleStandby`. When `aiState === 'standby'`, the card remains visible (unlike `'absent'`), shows a "Standby" indicator, and keeps equalizer bars flat.
- **REQ-2 (Frontend Wiring for Standby & ControlDock):** `VideoGrid` forwards `onToggleStandby` to `AiAgentTile`, `SignalingClient.setAiStandby(standby)` sends `ai:set-standby`, `ControlDock` shows "Remove AI Agent" when `aiState === 'standby'`, and `JoinPage` toggles standby via `setAiStandby`.
- **REQ-3 (Dismiss Agent Confirmation Modal):** Triggering the dismiss/remove AI agent action while the AI agent is present (`listening`, `thinking`, `speaking`, or `standby`) opens a confirmation modal (`data-testid="dismiss-ai-modal"`) asking "Are you sure?" instead of immediately removing the agent. Confirming calls `signaling.removeAi()`; cancelling closes the modal and leaves the agent untouched.
- **REQ-4 (Backend Standby Deactivation & Context Preservation):** Calling `AiAgentManager.setStandby(true)` / `GeminiLiveAgent.setStandby(true)` stops outbound audio (`interruptOutbound`), aborts in-flight tool calls, resets VAD, transitions state to `'standby'` (broadcast via `ai:state`), and blocks all audio/video input and model audio/tool output while keeping the Gemini Live session open. Calling `setStandby(false)` transitions back to `'listening'` without reconnecting or sending a new greeting, preserving conversation context.
- **REQ-5 (Signaling `ai:set-standby`):** `SignalingServer` handles `ai:set-standby`, validates `{ standby: boolean }`, requires a joined peer (`NOT_JOINED`), invokes `onAiStandby`, and returns `{ aiState }`.

---

## 4. Edge Cases & Error Handling

- Calling `setStandby(true)` while the agent is `'speaking'` or `'thinking'` immediately halts outbound audio playback and aborts any running tool calls.
- Calling `ai:set-standby` when no AI agent is active (`absent`) returns `{ aiState: 'absent' }` without throwing.
- Calling `ai:set-standby` from an unjoined socket returns a `NOT_JOINED` error ack.
- Clicking Standby while `aiState === 'connecting'` is disabled on `AiAgentTile`.
- Frontend `FrameCaptureController` already only captures video frames when `aiState === 'listening'`, so `'standby'` automatically stops client-side frame capture.

---

## 5. Acceptance Criteria

- All `REQ-1` through `REQ-5` tests pass in frontend and backend.
- Full `npm test`, `npm run typecheck`, and `npm run lint` pass in both `backend/` and `frontend/`.
