# Phase 1: WebRTC Reliability, Media Quality & Real-World Readiness — Specification (`WEBRTC-RELIABILITY-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Milestone:** M1 — Rock-Solid Calls  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Make **AI-VIDCALL** calls resilient across unreliable Wi-Fi, symmetric corporate NATs, Safari/mobile browsers, and live hardware changes by adding:
1. Automatic WebRTC **ICE restart** and **Socket.IO reconnect grace windows** so transient drops do not eject participants.
2. **H.264 codec** support alongside VP8 for hardware acceleration on iOS/macOS Safari and low-power devices.
3. Ephemeral HMAC-SHA1 **TURN credential** minting (`coturn` compatible) and widened MediaSoup RTC port ranges (`40000-49999`).
4. **In-call device switching** (mic, camera, speaker `setSinkId`), device hot-unplug recovery, live `getStats()` network quality indicators, **Audio-Only / Low-Bandwidth mode**, and camera-less join resilience.
5. Resolution of the 2 pre-existing stale frontend test suites (`call-sidebar-viewport.test.tsx`, `mod-req10-call-workspace.test.tsx`).

### 1.2 Explicit Non-Goals
- Multi-node SFU failover / `PipeTransport` clustering (covered in `PRODUCTION-SCALE-OBSERVABILITY-SPEC.md`).
- Bundling the `coturn` container itself (covered in `PRODUCTION-SCALE-OBSERVABILITY-SPEC.md`).
- Client-side virtual backgrounds or layout changes (covered in `IN-CALL-COLLABORATION-UX-SPEC.md`).

---

## 2. Architecture & Module Touchpoints

- **Backend:**
  - `backend/src/config/env.ts` — add `PEER_RECONNECT_GRACE_MS`, `TURN_URLS`, `TURN_SECRET`, `TURN_TTL_SECONDS`.
  - `backend/src/mediasoup/iceCredentials.ts` *(new)* — HMAC-SHA1 ephemeral TURN username/credential generator + ICE server merger.
  - `backend/src/mediasoup/RoomManager.ts` — add `H264` entries to `ROUTER_MEDIA_CODECS`, `restartIce(peerId, transportId)`, `setConsumerPaused(peerId, consumerId, paused)`, and grace-period peer retention hooks.
  - `backend/src/signaling/SignalingServer.ts` — add `transport:restart-ice`, `consumer:pause`, `consumer:resume` (already exists), socket reconnect grace-period timer (`peer:reconnecting` / `peer:reconnected`), `reconnectToken` on `room:join`, and dynamic `iceServers` in `transport:create`.
  - `backend/.env.example` & `backend/docker-compose.yml` — widen default `MEDIASOUP_MAX_PORT` documentation/mapping (`40000-49999`) and document TURN/grace env vars.
- **Frontend:**
  - `frontend/src/webrtc/signaling.ts` — add `restartIce(transportId)`, `pauseConsumer(consumerId)`, `reconnectToken` support on `room:join`.
  - `frontend/src/webrtc/MediasoupClient.ts` — auto-trigger `restartIce` on transport `'failed'`, expose `replaceAudioOutputDevice` / `pauseVideoConsumers` / `resumeVideoConsumers`, and expose `getConnectionStats()`.
  - `frontend/src/components/DeviceSelector.tsx` / `frontend/src/components/InCallDevicePopover.tsx` *(new)* — in-call mic, camera, and speaker (`audiooutput`) selector.
  - `frontend/src/components/ParticipantTile.tsx` — network quality signal bars (`excellent | good | fair | poor`) and `"Reconnecting..."` state pill.
  - `frontend/src/pages/JoinPage.tsx` — reconnect banner & Socket.IO re-attach flow, in-call device switching, `devicechange` listener, Audio-Only mode toggle, camera-less audio-only fallback.
  - `frontend/tests/call-sidebar-viewport.test.tsx` & `frontend/tests/mod-req10-call-workspace.test.tsx` — align stale assertions with current `CallWorkspacePanel` / `MarkdownContent` / sidebar toggle UI.

---

## 3. Interfaces & Data Contracts

### 3.1 Backend Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| --- | --- | --- | --- |
| `PEER_RECONNECT_GRACE_MS` | `number` | `15000` | Integer `0..120000`; grace window before disconnecting socket evicts peer (`0` disables grace window) |
| `TURN_URLS` | `string[] \| undefined` | `undefined` | Comma-separated STUN/TURN URLs (e.g. `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`) |
| `TURN_SECRET` | `string \| undefined` | `undefined` | Shared HMAC-SHA1 secret matching `coturn` `static-auth-secret` |
| `TURN_TTL_SECONDS` | `number` | `3600` | Integer `60..86400`; credential validity duration |

### 3.2 MediaSoup Router Codecs (`ROUTER_MEDIA_CODECS`)
Add H.264 alongside `audio/opus` and `video/VP8`:
- `video/H264` (`clockRate: 90000`, `packetization-mode: 1`, `profile-level-id: 42e01f`, `level-asymmetry-allowed: 1`)
- `video/H264` (`clockRate: 90000`, `packetization-mode: 1`, `profile-level-id: 4d0032`, `level-asymmetry-allowed: 1`)

### 3.3 Signaling Events & Payloads
- **`room:join` request:**
  ```ts
  { roomId: string; displayName: string; clientId?: string; reconnectToken?: string }
  ```
  - Ack adds `{ ..., reconnectToken: string }`.
- **`transport:restart-ice` (Client -> Server Ack):**
  ```ts
  // Request:
  { transportId: string }
  // Ack data:
  { iceParameters: mediasoupTypes.IceParameters }
  ```
- **`consumer:pause` (Client -> Server Ack):**
  ```ts
  // Request:
  { consumerId: string }
  // Ack data: {}
  ```
- **Server Broadcasts (room-scoped):**
  - `peer:reconnecting`: `{ peerId: string; graceMs: number }`
  - `peer:reconnected`: `{ peerId: string }`

### 3.4 Network Quality Metric (`NetworkQualityLevel`)
```ts
export type NetworkQualityLevel = 'excellent' | 'good' | 'fair' | 'poor';

export interface PeerConnectionQuality {
  level: NetworkQualityLevel;
  rttMs: number | null;
  packetLossPct: number;
  jitterMs: number | null;
}
```
Thresholds:
- `excellent`: `packetLossPct < 1` and `(rttMs ?? 0) < 120`
- `good`: `packetLossPct < 3` and `(rttMs ?? 0) < 250`
- `fair`: `packetLossPct < 8` and `(rttMs ?? 0) < 450`
- `poor`: otherwise

---

## 4. Behavioural Requirements

- **REQ-1 (WebRTC ICE Restart):**
  - `RoomManager.restartIce(peerId, transportId)` validates peer/transport ownership, calls `transport.restartIce()`, and returns updated `iceParameters`.
  - `SignalingServer` exposes `transport:restart-ice`.
  - `MediasoupClient` listens to `connectionstatechange` on both `sendTransport` and `recvTransport`; on `'failed'` (or sustained `'disconnected'` > 4s), calls `restartIce`, applies `transport.restartIce({ iceParameters })`, and debounces concurrent restarts per transport (max 3 attempts with backoff).
- **REQ-2 (Socket.IO Reconnect Grace Window):**
  - When `PEER_RECONNECT_GRACE_MS > 0`, an unexpected socket `'disconnect'` does **not** immediately call `leavePeer`: it pauses cleanup for `PEER_RECONNECT_GRACE_MS`, emits `peer:reconnecting` to `roomId`, and reserves the peer slot.
  - Explicit `room:leave` bypasses the grace timer and cleans up immediately.
  - If the client reconnects within the grace window sending `{ roomId, displayName, clientId, reconnectToken }` on `room:join`, `SignalingServer` cancels the eviction timer, rebinds `socket.id -> { roomId, peerId }`, re-joins Socket.IO room `roomId`, emits `peer:reconnected`, and restores session state. If the timer expires first, normal `cleanupPeerById` + `destroyRoom` (if empty) runs.
  - Frontend shows a non-blocking *"Reconnecting to meeting..."* status banner during disconnection and preserves local media tracks.
- **REQ-3 (H.264 Codec Support):**
  - `ROUTER_MEDIA_CODECS` includes both `video/VP8` and `video/H264` (`42e01f` and `4d0032`) so `mediasoup-client` can negotiate hardware H.264 on Safari/iOS while keeping VP8 simulcast on Chromium/Firefox.
- **REQ-4 (Ephemeral HMAC TURN Credentials & Port Range):**
  - `mintTurnIceServers(config)` generates REST-API-compatible `coturn` credentials (`username = "${expiryEpoch}:${peerId}"`, `credential = base64(hmacSha1(TURN_SECRET, username))`) when `TURN_URLS` and `TURN_SECRET` are set, merging them with static `ICE_SERVERS`.
  - `SignalingServer`'s `transport:create` returns the merged `iceServers`.
  - `backend/docker-compose.yml` and `backend/.env.example` document and expose `40000-49999` (`MEDIASOUP_MIN_PORT`/`MEDIASOUP_MAX_PORT`) for multi-room capacity.
- **REQ-5 (In-Call Device Switching & Hot-Unplug Recovery):**
  - Users can open an in-call audio/video settings popover from `ControlDock` / `JoinPage` to switch microphone (`replaceAudioTrack`), camera (`replaceVideoTrack`), and speaker (`audiooutput`, calling `HTMLMediaElement.setSinkId` when supported by the browser).
  - Listening to `navigator.mediaDevices` `devicechange` detects when an active mic or camera track ends (`ended`) or disappears, falls back to the browser default device, and surfaces a non-blocking toast notice.
- **REQ-6 (WebRTC `getStats()` Network Quality Telemetry):**
  - `MediasoupClient.getConnectionStats()` inspects `sendTransport.getStats()` and `recvTransport.getStats()` every 3s to compute `PeerConnectionQuality` (RTT, packet loss delta, jitter) and reports local quality to `JoinPage` / `ParticipantTile`.
- **REQ-7 (Audio-Only / Low-Bandwidth Mode):**
  - Backend adds `RoomManager.setConsumerPaused(peerId, consumerId, paused)` and `consumer:pause` Socket.IO ack handler.
  - Frontend offers an **Audio-Only Mode** toggle in call settings: pauses all remote webcam video consumers (keeping audio and optional screen share active) and optionally pauses local cam producer; toggling off resumes them cleanly.
- **REQ-8 (Camera-Less / Audio-Only Join Resilience):**
  - If `getUserMedia({ audio: true, video: true })` fails due to `NotFoundError` / `OverconstrainedError` / camera permission denied, `JoinPage` automatically retries `getUserMedia({ audio: true, video: false })` so the user can still preview mic and join with `camEnabled = false` and an informative notice (never blocking entry).
- **REQ-9 (Stale Test Suite Alignment):**
  - Update `frontend/tests/call-sidebar-viewport.test.tsx` (line 105) and `frontend/tests/mod-req10-call-workspace.test.tsx` (lines 140, 170) to match current `JoinPage` right-side workspace toggle button (`workspace-collapsed-panel`), current `CallWorkspacePanel` heading/controls, and `MarkdownContent` DOM structure so `cd frontend; npm test` achieves 100% pass rate.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| `transport:restart-ice` called for unknown/closed transport | Throws `RoomError('TRANSPORT_NOT_FOUND', ...)`; client falls back to full signaling reconnect. |
| Peer reconnects with wrong `reconnectToken` | Treated as a fresh join (or `clientId` stale eviction) rather than hijacking the existing `peerId`. |
| Grace timer expires concurrently with `room:join` reconnect | Guarded by a per-peer mutex/state flag (`reconnectingPeerTimers`) so the peer is never half-cleaned-up. |
| `TURN_SECRET` configured without `TURN_URLS` (or vice versa) | Config validation fails fast with `ConfigValidationError` on startup. |
| Browser lacks `HTMLMediaElement.prototype.setSinkId` (e.g., Firefox/Safari) | Speaker output selector is gracefully hidden or marked "System default" without throwing. |
| Mic AND camera both denied on lobby load | Lobby still renders with muted mic/camera state and displays clear permission guidance instead of crashing. |

---

## 6. Acceptance Criteria

1. Dropping a transport connection triggers `transport:restart-ice` automatically and restores media without leaving the call.
2. Dropping a WebSocket temporarily within `PEER_RECONNECT_GRACE_MS` broadcasts `peer:reconnecting` / `peer:reconnected` and restores the same `peerId` without finalizing the room session or AI agent.
3. `ROUTER_MEDIA_CODECS` advertises `audio/opus`, `video/VP8`, and `video/H264`.
4. `transport:create` returns valid time-limited HMAC TURN credentials when `TURN_URLS` + `TURN_SECRET` are configured.
5. Users can switch mic, camera, and speaker mid-call, toggle Audio-Only mode (`consumer:pause`/`resume`), see live signal quality bars, and join even without a camera.
6. All `REQ-1`..`REQ-9` TDD tests pass, and `npm test`, `npm run typecheck`, `npm run lint` exit 0 in both `backend/` and `frontend/`.
