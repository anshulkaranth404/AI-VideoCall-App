# Phase 2: Core Conferencing & Collaboration UX — Specification (`IN-CALL-COLLABORATION-UX-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Milestone:** M2 — Complete In-Call UX  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Bring the active meeting room experience to feature parity with modern video conferencing apps by adding:
1. Room-scoped **in-call text chat** persisted in `CallSession` and synced on join.
2. A live **Participants Roster** drawer with mute/camera/speaking/hand-raise/quality status and invite copy.
3. Ordered **Raise Hand** queue and ephemeral **emoji reactions**.
4. **Keyboard shortcuts** (`M`, `V`, `H`, `Space` push-to-talk, `Escape`).
5. **Layout controls** (Gallery vs. Speaker Spotlight view, tile/screen pinning, fullscreen screen share, self-view hide/mirror).
6. Optional client-side **Background Blur**.

### 1.2 Explicit Non-Goals
- Private 1:1 DMs or file attachments in chat (room-wide text messages only).
- Host kick/force-mute permissions (covered in `AUTH-AND-HOST-MODERATION-SPEC.md`).
- Custom uploaded background images (background blur only in this phase).

---

## 2. Architecture & Module Touchpoints

- **Backend:**
  - `backend/src/sessions/types.ts` — add `ChatMessage` interface and optional `chat?: ChatMessage[]` on `CallSession` (plus `chatCount` on `CallSessionSummary`).
  - `backend/src/sessions/SessionManager.ts` — add `addChatMessage(message, roomId)` with `onChatMessage` callback.
  - `backend/src/mediasoup/RoomStore.ts` — add `handRaiseQueue: string[]` (`raiseHand`, `lowerHand`, `listRaisedHands`) and clear on `removePeer`.
  - `backend/src/signaling/SignalingServer.ts` — add `chat:send` (rate-limited, room-scoped), `room:hand-raise`, `room:reaction`; return `chat` and `raisedHands` in `room:join` ack.
  - `backend/src/index.ts` — wire `SessionManager.onChatMessage` to `SignalingServer.broadcastChatMessage(roomId, msg)`.
- **Frontend:**
  - `frontend/src/webrtc/signaling.ts` — add `ChatMessage`, `sendChatMessage`, `setHandRaised`, `sendReaction`, and event listeners (`chat:message`, `room:hand-raised`, `room:reaction`).
  - `frontend/src/utils/sessionMarkdown.ts` — include chat history section in exported Markdown.
  - `frontend/src/utils/safeLinks.ts` *(new)* — safe `http://` / `https://` URL tokenizer for chat messages.
  - `frontend/src/video/BackgroundBlurProcessor.ts` *(new)* — offscreen canvas + segmentation blur processor wrapping camera `MediaStreamTrack`.
  - `frontend/src/components/CallChatPanel.tsx` *(new)* — collapsible chat sidebar with unread badge & safe link rendering.
  - `frontend/src/components/ParticipantsPanel.tsx` *(new)* — collapsible roster sidebar sorted with raised hands at top.
  - `frontend/src/components/ControlDock.tsx` — add Raise Hand, Reactions picker, Chat/Participants buttons (with unread/count badges), and More/Layout controls.
  - `frontend/src/components/VideoGrid.tsx` & `frontend/src/components/ParticipantTile.tsx` — Gallery vs. Spotlight mode, Pin/Unpin, Fullscreen screen share, floating emoji reaction overlay, hand-raise badge, self-view hide/mirror.
  - `frontend/src/pages/JoinPage.tsx` — coordinate sidebar mutex (`transcript | workspace | chat | participants | none`), keyboard shortcuts, reactions state, and background blur toggle.

---

## 3. Interfaces & Data Contracts

### 3.1 Session & Chat Contracts (`backend/src/sessions/types.ts`)
```ts
export interface ChatMessage {
  id: string;
  peerId: string;
  senderName: string;
  text: string;
  timestamp: number;
}
```
- `CallSession.chat?: ChatMessage[]` (optional for backward compatibility with legacy JSON session files; normalized to `[]` on load).

### 3.2 Socket.IO Events
- **`chat:send` (Client -> Server Ack):**
  - Request: `{ text: string }` (`trim().length` in `1..2000`).
  - Ack data: `{ message: ChatMessage }`.
  - Broadcast `chat:message` to `io.to(roomId)`: `{ message: ChatMessage }`.
- **`room:hand-raise` (Client -> Server Ack):**
  - Request: `{ raised: boolean }`.
  - Ack data: `{ raisedHands: Array<{ peerId: string; raisedAt: number }> }`.
  - Broadcast `room:hand-raised` to `io.to(roomId)`: `{ peerId: string; raised: boolean; raisedHands: Array<{ peerId: string; raisedAt: number }> }`.
- **`room:reaction` (Client -> Server Ack):**
  - Request: `{ emoji: '👍' | '👏' | '❤️' | '😂' | '😮' | '🎉' }`.
  - Ack data: `{}`.
  - Broadcast `room:reaction` to `io.to(roomId)`: `{ peerId: string; displayName: string; emoji: string; timestamp: number }`.
- **`room:join` Ack additions:**
  - Adds `chat?: ChatMessage[]` and `raisedHands?: Array<{ peerId: string; raisedAt: number }>`.

---

## 4. Behavioural Requirements

- **REQ-1 (Room-Scoped In-Call Chat & Persistence):**
  - `SignalingServer` validates `chat:send` (`1..2000` non-whitespace chars), enforces a per-socket rate limit (5 messages per 5s window -> `RATE_LIMITED`), resolves `senderName` using `resolveUniquePeerLabels`, persists via `SessionManager.addChatMessage(msg, roomId)`, and broadcasts `chat:message` only to `roomId`.
  - Late joiners receive existing `chat` array in `room:join`; `formatSessionMarkdown` includes a `## Chat` section when messages exist.
- **REQ-2 (Chat Panel UI & XSS-Safe Linkification):**
  - `CallChatPanel` renders chronological messages with sender, timestamp, auto-scroll to newest, and an unread counter badge when closed.
  - URLs starting with `http://` or `https://` render as `<a target="_blank" rel="noopener noreferrer">`; `javascript:` / `data:` / HTML tags render strictly as escaped plain text.
- **REQ-3 (Live Participants Roster):**
  - `ParticipantsPanel` displays participant count, Invite Link copy button, local user, AI assistant (when not `absent`), and remote peers with mic/cam/speaking/network quality indicators and raised-hand badges sorted to the top in FIFO order.
- **REQ-4 (Ordered Hand Raise Queue):**
  - `RoomStore` tracks ordered raised hands (`raisedAt` timestamps), removes a peer's hand automatically on `removePeer`, and syncs `raisedHands` in `room:join` and `room:hand-raised`.
  - Frontend shows a raised-hand indicator on both `ParticipantTile` and `ParticipantsPanel`, and toggles via `ControlDock`.
- **REQ-5 (Ephemeral Emoji Reactions):**
  - `SignalingServer` accepts only the 6 allowlisted emojis and rate-limits to 1 reaction/sec per socket (`RATE_LIMITED`).
  - Frontend displays floating emoji badges over the sender's tile (auto-cleared after 2.5s), honoring `prefers-reduced-motion` (static fade without upward float animation).
- **REQ-6 (Keyboard Shortcuts & Push-to-Talk):**
  - Active call shortcuts: `m` toggles mic, `v` toggles camera, `h` toggles hand raise, `Escape` closes active sidebar/modal/popover, holding `Space` while mic is muted temporarily unmutes until `keyup` (push-to-talk).
  - Shortcuts are ignored when focus is inside `input`, `textarea`, `select`, or `[contenteditable="true"]`, or when modifier keys (`Ctrl`/`Meta`/`Alt`) are held.
- **REQ-7 (Layout Modes, Pinning, Fullscreen & Self-View Controls):**
  - `VideoGrid` supports `'gallery'` (equal tiles, max 6/page) and `'speaker'` (active speaker or pinned tile enlarged as stage, thumbnails strip alongside).
  - Any tile or screen share can be pinned/unpinned locally; screen-share stage offers a Fullscreen button (`requestFullscreen` with fallback state); local tile offers **Mirror self-view** (default on) and **Hide self-view** toggle (showing a compact "Show self-view" pill).
- **REQ-8 (Optional Background Blur):**
  - `BackgroundBlurProcessor` wraps a raw webcam `MediaStreamTrack` through an offscreen canvas segmentation pass (15–24 fps) and replaces the video track via `MediasoupClient.replaceVideoTrack`.
  - If segmentation initialization fails or WebGL/canvas is unavailable, it degrades gracefully to the original raw track with a notice and disposes all GPU/canvas/animation resources on disable or call leave.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| User types `javascript:alert(1)` or `<script>` in chat | Rendered purely as plain text; never creates a clickable `<a>` or executes HTML. |
| Peer sends >5 chat messages in 5s or >1 reaction/sec | Rejected with `RoomError('RATE_LIMITED', ...)` without affecting other room events. |
| Peer raises hand then disconnects abruptly | `removePeer` removes them from `handRaiseQueue` and `peer:left` clears their hand in UI. |
| Pinned participant leaves the call | Pin resets cleanly to `null` and layout falls back to active speaker / gallery. |
| User holds `Space` in chat input box | Inserts a space character into the chat input; does NOT trigger push-to-talk. |
| Background blur toggled while camera is off | Stores preference (`blurEnabled`) and activates processor only when camera is enabled. |

---

## 6. Acceptance Criteria

1. Chat messages sync across peers in the same room, never leak across rooms, persist to session JSON/Markdown, and neutralize XSS/unsafe links.
2. Hand raise ordering and ephemeral reactions stay synchronized across late joiners and peer departures.
3. Gallery vs. Speaker Spotlight layout, pinning, fullscreen screen share, self-view hide/mirror, and keyboard shortcuts work without interfering with text inputs.
4. Background blur swaps video tracks cleanly via `replaceVideoTrack` and falls back gracefully when unsupported.
5. All `REQ-1`..`REQ-8` TDD tests pass alongside full `test`, `typecheck`, and `lint` in `backend/` and `frontend/`.
