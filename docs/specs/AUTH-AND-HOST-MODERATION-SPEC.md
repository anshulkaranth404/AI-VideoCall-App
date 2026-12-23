# Phase 3: Identity, Room Security & Host Moderation — Specification (`AUTH-AND-HOST-MODERATION-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Milestone:** M3 — Production Ship  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Secure meeting rooms, moderation controls, and session history for multi-user deployment by adding:
1. Optional **Authentication & User Profiles** (OAuth2/OIDC Google & GitHub + signed HTTP-only JWT cookies) while preserving **guest join** support when configured.
2. Server-enforced **Host Roles & Automatic Host Transfer** when the host leaves.
3. **Waiting Room** (knock/admit/deny), **Room Lock**, and optional hashed **Room Passcodes**.
4. Host moderation commands: **mute participant**, **mute all**, **stop screen share**, **kick/ban from room**, and **End Meeting for All**.
5. **Session History Access Control (ACL)** so users can only view/delete sessions they own or participated in when auth is enabled.

### 1.2 Explicit Non-Goals
- Organization/tenant RBAC hierarchies or custom enterprise SAML XML IdPs (standard OIDC/OAuth2 is targeted).
- Password-based local user registration (OAuth2/OIDC + signed guest sessions avoid password database liability).
- End-to-end media encryption (E2EE / Insertable Streams) — transport encryption remains DTLS-SRTP via MediaSoup.

---

## 2. Architecture & Module Touchpoints

- **Backend:**
  - `backend/src/config/env.ts` — add `AUTH_ENABLED`, `JWT_SECRET`, `APP_PUBLIC_URL`, `OAUTH_GOOGLE_CLIENT_ID/SECRET`, `OAUTH_GITHUB_CLIENT_ID/SECRET`, `ALLOW_GUEST_JOIN`.
  - `backend/src/auth/AuthService.ts` *(new)* — JWT signing/verification (HS256 via Node `crypto` or `jose`), OAuth2 state/PKCE & profile exchange, HTTP-only cookie helpers.
  - `backend/src/auth/authMiddleware.ts` *(new)* — Fastify `requireAuth` / `optionalAuth` preHandlers and Socket.IO `io.use(...)` handshake authenticator.
  - `backend/src/mediasoup/RoomStore.ts` — add `RoomSettings` (`hostPeerId`, `hostUserId`, `locked`, `waitingRoomEnabled`, `passcodeHash`, `allowParticipantScreenShare`, `allowParticipantAiInvite`), `waitingPeers`, and `bannedKeys` (by `userId` / `clientId`).
  - `backend/src/mediasoup/RoomRegistry.ts` — store pending room settings for newly created room codes (with TTL for unjoined rooms) and assign host on creator join.
  - `backend/src/sessions/types.ts` & `backend/src/sessions/SessionManager.ts` — add `ownerUserId?: string`, `participantUserIds?: string[]`.
  - `backend/src/signaling/SignalingServer.ts` — add `/api/auth/*` routes, update `POST /api/rooms` & `/api/sessions*` ACLs, implement waiting-room knock/admit/deny and host moderation Socket.IO events.
- **Frontend:**
  - `frontend/src/auth/AuthContext.tsx` *(new)* — fetches `GET /api/auth/me`, manages sign-in/sign-out state.
  - `frontend/src/components/Header.tsx` — user avatar / Sign In / Sign Out slot.
  - `frontend/src/pages/LandingPage.tsx` — "Meeting Options" toggle on New Meeting (waiting room, passcode).
  - `frontend/src/pages/JoinPage.tsx` — passcode prompt, waiting-room lobby screen (*"Waiting for host to admit you..."*), host moderation UI (admit/deny toast & queue, lock toggle, mute/kick on roster, End Meeting for All, forced-mute/kick handling).
  - `frontend/src/pages/SessionsPage.tsx` — sign-in prompt when `401` is returned in auth-enabled deployments.

---

## 3. Interfaces & Data Contracts

### 3.1 Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| --- | --- | --- | --- |
| `AUTH_ENABLED` | `boolean` | `false` | When `true`, `JWT_SECRET` (>=32 chars) is required at startup |
| `JWT_SECRET` | `string \| undefined` | `undefined` | Required if `AUTH_ENABLED=true` |
| `ALLOW_GUEST_JOIN` | `boolean` | `true` | If `false` and `AUTH_ENABLED=true`, unauthenticated users cannot join rooms |
| `APP_PUBLIC_URL` | `string` | `'http://localhost:5173'` | Base redirect URL for OAuth callbacks |
| `OAUTH_GOOGLE_CLIENT_ID` / `_SECRET` | `string \| undefined` | `undefined` | Enables Google OAuth2 login when both set |
| `OAUTH_GITHUB_CLIENT_ID` / `_SECRET` | `string \| undefined` | `undefined` | Enables GitHub OAuth2 login when both set |

### 3.2 Identity & Room Settings Contracts
```ts
export interface AuthUser {
  userId: string;
  displayName: string;
  email?: string;
  avatarUrl?: string;
  provider: 'google' | 'github' | 'guest';
}

export interface RoomSettings {
  waitingRoomEnabled: boolean;
  locked: boolean;
  hasPasscode: boolean;
  allowParticipantScreenShare: boolean;
  allowParticipantAiInvite: boolean;
}
```

### 3.3 HTTP Endpoints
- `GET /api/auth/providers` -> `{ authEnabled: boolean, allowGuestJoin: boolean, providers: Array<'google' | 'github'> }`
- `GET /api/auth/login/:provider` -> `302` redirect to OAuth provider with CSRF `state` cookie.
- `GET /api/auth/callback/:provider` -> verifies `state` + exchanges code, sets `HttpOnly; SameSite=Lax; Secure` JWT cookie (`aether_session`), redirects to `/`.
- `GET /api/auth/me` -> `{ user: AuthUser | null }`.
- `POST /api/auth/logout` -> clears cookie, returns `{ ok: true }`.
- `POST /api/rooms` body:
  ```ts
  {
    waitingRoomEnabled?: boolean;
    passcode?: string; // 4..32 chars, hashed with scrypt before storage
    allowParticipantScreenShare?: boolean;
    allowParticipantAiInvite?: boolean;
  }
  // Response 201: { roomId: string, hostToken: string, settings: RoomSettings }
  ```
- `GET /api/rooms/:roomId/status` adds `{ requiresPasscode: boolean, locked: boolean, waitingRoomEnabled: boolean }`.

### 3.4 Socket.IO Moderation & Waiting Room Events
- **`room:join` request:** `{ roomId, displayName, clientId?, passcode?, hostToken? }`
  - If waiting room enabled (and caller is not host): ack returns `{ status: 'waiting', waitingId }`; emits `room:knock-received` (`{ waitingId, displayName }`) to host sockets.
  - Otherwise returns `{ status: 'joined', ..., isHost: boolean, hostPeerId: string | null, settings: RoomSettings }`.
- **Host-only commands (require `peerId === hostPeerId`, else `HOST_REQUIRED`):**
  - `room:admit` / `room:deny`: `{ waitingId: string }` -> sends `room:admitted` or `room:denied` to waiting socket.
  - `room:lock`: `{ locked: boolean }` -> broadcasts `room:settings-updated`.
  - `room:mute-peer`: `{ targetPeerId: string }` -> pauses target's mic producer (`producer:paused`) and emits `room:muted-by-host` to target.
  - `room:mute-all`: `{}` -> mutes all non-host peers' mic producers.
  - `room:stop-share`: `{ targetPeerId: string }` -> closes target's screen producer.
  - `room:kick`: `{ targetPeerId: string; ban?: boolean }` -> disconnects/removes target from room, records ban if `ban !== false`, emits `room:kicked` to target.
  - `room:end`: `{}` -> broadcasts `room:ended` to `io.to(roomId)`, removes all peers, and triggers `RoomRegistry.destroyRoom(roomId)`.

---

## 4. Behavioural Requirements

- **REQ-1 (Auth Service & OAuth2/JWT):** `AuthService` signs/verifies HS256 JWTs, enforces `JWT_SECRET` length when `AUTH_ENABLED=true`, validates OAuth CSRF state, and sets `HttpOnly` session cookies.
- **REQ-2 (Socket.IO Identity Handshake):** `io.use(...)` reads the `aether_session` cookie (or auth token), attaches `socket.data.user`, and rejects unauthenticated sockets with `AUTH_REQUIRED` when `AUTH_ENABLED=true && !ALLOW_GUEST_JOIN`.
- **REQ-3 (Host Assignment & Transfer):** Creator receives a room-bound signed `hostToken` (or `ownerUserId` match). First eligible joiner with matching `hostToken`/`ownerUserId` (or first joiner if ad-hoc) becomes `hostPeerId`. When the host leaves, host automatically transfers to the longest-present peer and `io.to(roomId).emit('room:host-changed', { hostPeerId })` fires.
- **REQ-4 (Waiting Room Queue):** When `waitingRoomEnabled` is true, non-host joiners enter `waitingPeers` (capped at 20), receive `status: 'waiting'`, and are admitted into MediaSoup + session only after the host emits `room:admit`. Disconnecting while waiting cleans up the queue entry and notifies the host.
- **REQ-5 (Room Lock & Passcode Enforcement):** Locked rooms reject new joins (`ROOM_LOCKED`), except reconnects holding a valid `reconnectToken` or host re-entry. Passcodes are stored as salted `crypto.scryptSync` hashes and compared via `crypto.timingSafeEqual`; incorrect passcodes fail with `INVALID_PASSCODE` and rate-limit after 5 attempts/minute.
- **REQ-6 (Server-Enforced Moderation Commands):** Non-host callers attempting `room:admit`, `room:deny`, `room:lock`, `room:mute-peer`, `room:mute-all`, `room:stop-share`, `room:kick`, `room:end`, or `ai:invite` (when `!allowParticipantAiInvite`) are rejected with `HOST_REQUIRED` / `PERMISSION_DENIED`. Kicked/banned peers are rejected with `BANNED_FROM_ROOM` if they attempt to rejoin the active room.
- **REQ-7 (Host & Waiting Room Frontend UX):** Lobby displays passcode input when `requiresPasscode` is true and a *"Waiting for host..."* view when `status === 'waiting'`. Active call shows a Host badge, waiting-room admit/deny controls, lock toggle, per-peer mute/kick buttons in `ParticipantsPanel`, and an **End Meeting for All** option in Leave confirmation.
- **REQ-8 (Session History ACL):** When `AUTH_ENABLED=true`, `/api/sessions` returns only sessions where `user.userId === session.ownerUserId` or `session.participantUserIds?.includes(user.userId)`, and `GET`/`DELETE /api/sessions/:id` return `403 FORBIDDEN` (or `401 AUTH_REQUIRED`) for unauthorized users.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| Guest tries to join waiting-room call while host hasn't joined yet | Queued safely in `waitingPeers`; as soon as host joins with `hostToken`, host immediately receives pending `room:knock-received` entries. |
| Passcode brute-force attempt on `room:join` | Per-socket/IP attempt counter locks out after 5 failures per 60s with `RATE_LIMITED`. |
| Host disconnects abruptly during grace window | Host role is retained during `PEER_RECONNECT_GRACE_MS`; transferred on final eviction if host does not return. |
| Non-host emits `room:kick` directly via DevTools socket | Backend rejects with `HOST_REQUIRED`; target peer is untouched. |
| `AUTH_ENABLED=false` (local dev) | All auth endpoints return `{ authEnabled: false }`, `/api/sessions*` stays accessible as today, and room creator/first peer receives host powers seamlessly. |

---

## 6. Acceptance Criteria

1. With `AUTH_ENABLED=true`, unauthenticated access to protected endpoints fails cleanly (`401`/`403`) and OAuth cookie flow populates `GET /api/auth/me`.
2. Waiting room, passcode check, room lock, host transfer, force-mute, kick/ban, and end-for-all all behave deterministically and are enforced server-side.
3. Session history endpoints enforce `ownerUserId` / `participantUserIds` ACLs when auth is enabled.
4. All `REQ-1`..`REQ-8` TDD tests pass alongside `test`, `typecheck`, and `lint` in `backend/` and `frontend/`.
