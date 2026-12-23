# Full-Fledged Conference App — Master Implementation Roadmap

> **Status:** Draft (Pending Approval)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Provide an authoritative, end-to-end engineering specification suite that evolves **AI-VIDCALL** from its current multi-room WebRTC + Gemini Live prototype into a production-ready, full-featured video conferencing platform across 6 cohesive phases (5 delivery milestones).

### 1.2 Specification Index
| Phase | Milestone | Specification | Focus |
| --- | --- | --- | --- |
| Phase 1 | **M1 — Rock-Solid Calls** | [WEBRTC-RELIABILITY-SPEC.md](./WEBRTC-RELIABILITY-SPEC.md) | ICE restart, reconnect grace period, H.264 codec, HMAC TURN credentials, in-call device switcher, `getStats()` quality, audio-only mode, test drift cleanup |
| Phase 2 | **M2 — Complete In-Call UX** | [IN-CALL-COLLABORATION-UX-SPEC.md](./IN-CALL-COLLABORATION-UX-SPEC.md) | Room-scoped chat, live participant roster, hand raise queue, emoji reactions, keyboard shortcuts, layouts/pinning/fullscreen, background blur |
| Phase 3 | **M3 — Production Ship** | [AUTH-AND-HOST-MODERATION-SPEC.md](./AUTH-AND-HOST-MODERATION-SPEC.md) | OAuth2/OIDC + guest mode, Socket.IO auth middleware, host roles, waiting room, lock/passcode, moderation (`mute`, `kick`, `end`), session ACLs |
| Phase 4 | **M4 — Durable Platform** | [PERSISTENCE-SCHEDULING-NOTES-SPEC.md](./PERSISTENCE-SCHEDULING-NOTES-SPEC.md) | PostgreSQL + Drizzle `PostgresSessionStore`, scheduled meetings, `.ics`/Google Calendar, upcoming dashboard, automated post-call notes, full-text search, shareable recaps, JSON->PG migration |
| Phase 5 | **M5 — Scale & Enterprise** | [CAPTIONS-RECORDING-A11Y-SPEC.md](./CAPTIONS-RECORDING-A11Y-SPEC.md) | Always-on streaming closed captions, opt-in FFmpeg cloud recording + consent UX, mobile bottom sheets, WCAG 2.1 AA accessibility |
| Phase 6 | **M3 & M5 — Infra & Scale** | [PRODUCTION-SCALE-OBSERVABILITY-SPEC.md](./PRODUCTION-SCALE-OBSERVABILITY-SPEC.md) | Caddy/Nginx/Docker Compose stack, rate limiting & security headers, Prometheus `/metrics` & `/healthz`/`/readyz`, `RedisRoomStore` + Socket.IO Redis adapter, sticky routing & `PipeTransport` bridging, Playwright WebRTC E2E + load test |

### 1.3 Explicit Non-Goals
- Replacing the core MediaSoup SFU engine or Gemini Live voice/vision collaborator architecture.
- Native desktop/mobile apps (scope remains modern desktop and mobile web browsers).
- Billing, invoicing, or multi-tenant organization seat management in this roadmap.

---

## 2. Milestone Dependency Graph

```mermaid
flowchart LR
  M0["Current Baseline (Multi-Room + AI)"] --> M1["M1: WebRTC Reliability (Phase 1)"]
  M1 --> M2["M2: In-Call Collaboration UX (Phase 2)"]
  M1 --> M3A["M3a: Auth & Host Moderation (Phase 3)"]
  M2 --> M3A
  M3A --> M3B["M3b: Container Stack & Hardening (Phase 6.1-6.2)"]
  M3A --> M4["M4: Postgres, Scheduling & AI Notes (Phase 4)"]
  M2 --> M5A["M5a: Captions, Recording & A11y (Phase 5)"]
  M4 --> M5A
  M3B --> M5B["M5b: Metrics, Redis Scale & E2E (Phase 6.3-6.4)"]
  M5A --> M5B
```

---

## 3. Shared Architectural Invariants

1. **Multi-Room Isolation (`RoomRegistry` + Socket.IO Rooms):** Every room allocates its own MediaSoup `Router`, `RoomStore`, `AiAgentManager`, and optional caption/recording pipelines, with Socket.IO broadcasts scoped strictly to `roomId`.
2. **Swappable Storage Contracts:**
   - `RoomStore` (`backend/src/mediasoup/RoomStore.ts`) remains the single abstraction over `InMemoryRoomStore` (single-node) and `RedisRoomStore` (multi-node).
   - `SessionStore` (`backend/src/sessions/FileSessionStore.ts`) remains the single abstraction over `FileSessionStore` (local dev/tests) and `PostgresSessionStore` (production).
3. **Backward-Compatible Feature Flags:** Auth (`AUTH_ENABLED`), PostgreSQL (`SESSION_STORE_BACKEND`), Redis (`ROOM_STORE_BACKEND`), Captions (`CAPTIONS_ENABLED`), and Cloud Recording (`RECORDING_ENABLED`) default cleanly so local development and unit tests continue to work without external infrastructure.
4. **Domain-Agnostic Platform:** Built-in tools, Workspace cards, MCP discovery, and session insights stay 100% generic.
5. **Strict Spec-Driven & TDD Execution:** Each phase is implemented strictly one `REQ-N` at a time (`Red -> Green -> Refactor`), passing `npm test`, `npm run typecheck`, and `npm run lint` in both `backend/` and `frontend/`.

---

## 4. Milestone Verification Gates

| Milestone | Specs Included | Exit Gate |
| --- | --- | --- |
| **M1** | `WEBRTC-RELIABILITY-SPEC.md` | All 9 REQs green; zero pre-existing frontend test failures; ICE restart & reconnect verified under simulated transport/socket drops |
| **M2** | `IN-CALL-COLLABORATION-UX-SPEC.md` | All 8 REQs green; chat/roster/hand-raise/reactions/layouts verified across multi-peer tests |
| **M3** | `AUTH-AND-HOST-MODERATION-SPEC.md` + `PRODUCTION-SCALE-OBSERVABILITY-SPEC.md` (`REQ-1`, `REQ-2`) | Host RBAC, waiting room, passcode, session ACLs, rate limiting, and Docker/Caddy/TURN stack verified |
| **M4** | `PERSISTENCE-SCHEDULING-NOTES-SPEC.md` | Postgres schema + store tests, `.ics` export, async meeting notes, full-text search, recap links, and migration CLI verified |
| **M5** | `CAPTIONS-RECORDING-A11Y-SPEC.md` + `PRODUCTION-SCALE-OBSERVABILITY-SPEC.md` (`REQ-3`–`REQ-8`) | Always-on CC, opt-in recording + consent flow, mobile/a11y checks, Prometheus metrics, Redis multi-node tests, Playwright E2E + load test green |

---

## 5. Acceptance Criteria

1. All 6 phase specifications exist in `docs/specs/` with explicit contracts, numbered `REQ-N` items, edge cases, and testable acceptance criteria.
2. No implementation code is written for any phase until its corresponding specification is explicitly approved.
