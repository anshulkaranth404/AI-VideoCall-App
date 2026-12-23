# Phase 6: Production Deployment, Security & Horizontal Scaling — Specification (`PRODUCTION-SCALE-OBSERVABILITY-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Milestone:** M3 (Container Stack & Hardening) + M5 (Observability, Scale & E2E)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Harden, package, monitor, and horizontally scale **AI-VIDCALL** for real production traffic:
1. **Complete Production Container Stack** (extending `GCP-DEPLOYMENT-SPEC.md`): `frontend/Dockerfile` + `nginx.conf`, `Caddyfile`, root `docker-compose.yml` (`caddy`, `frontend`, `backend`, `postgres`, `redis`, `coturn`), and `.env.prod.example`.
2. **HTTP & WebSocket Security Hardening:** `@fastify/helmet`, `@fastify/rate-limit`, per-socket token-bucket rate limiting, strict payload/CORS validation.
3. **Observability & Readiness Probes:** Prometheus `GET /metrics`, `/healthz` (liveness) vs. `/readyz` (readiness), and correlation-ID request tracing.
4. **Multi-Node Horizontal Scaling:** `RedisRoomStore` (implementing `RoomStore`), `@socket.io/redis-adapter`, Redis room-ownership leases for sticky routing, and cross-node `PipeTransport` media bridging for overflow rooms.
5. **Automated E2E & Load Testing:** Multi-browser Playwright WebRTC test suite and headless SFU load test script.

### 1.2 Explicit Non-Goals
- Kubernetes Helm charts / Terraform IaC modules (Docker Compose + documented multi-node setup is targeted; K8s manifests can layer directly onto these containers later).
- Custom BGP/Anycast geo-routing.

---

## 2. Architecture & Module Touchpoints

- **Infrastructure (Root & Frontend):**
  - `frontend/Dockerfile` *(new)* & `frontend/nginx.conf` *(new)* — multi-stage build + `nginx:alpine` with `COOP`/`COEP` headers, gzip/cache rules, and SPA fallback for `/room/:roomId`, `/sessions`, `/recap/:shareToken`.
  - `Caddyfile` *(new)*, `docker-compose.yml` *(new)*, `coturn/turnserver.conf` *(new)*, `.env.prod.example` *(new)*.
- **Backend:**
  - `backend/src/config/env.ts` — add `ROOM_STORE_BACKEND` (`'memory' | 'redis'`), `REDIS_URL`, `NODE_ID`, `NODE_PUBLIC_URL`, `METRICS_ENABLED`, `METRICS_TOKEN`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`.
  - `backend/src/logging/logger.ts` — add `'mediasoup.redis'`, `'metrics'`, `'security'` to `BACKEND_COMPONENTS`.
  - `backend/src/metrics/MetricsRegistry.ts` *(new)* — Prometheus metrics (`prom-client`) tracking active rooms, participants, AI agents, MediaSoup worker CPU/RSS, ICE failures, and signaling latencies.
  - `backend/src/mediasoup/RedisRoomStore.ts` *(new)* — Redis-backed `RoomStore` + room lease ownership (`room:owner:<roomId>`) + node health/load registry.
  - `backend/src/mediasoup/PipeBridge.ts` *(new)* — orchestrates cross-node `RoomManager.createPipeToRouter` / `consumePipedProducer` signaling over Redis pub/sub for overflow rooms.
  - `backend/src/signaling/rateLimiter.ts` *(new)* — lightweight per-socket sliding-window/token-bucket rate limiter.
  - `backend/src/signaling/SignalingServer.ts` — attach `@fastify/helmet`, `@fastify/rate-limit`, `@socket.io/redis-adapter` (when `REDIS_URL` set), `/healthz`, `/readyz`, `/metrics`, and per-socket rate limiting.
  - `backend/src/index.ts` — initialize Redis client/store, metrics collector, and node heartbeat loop.
- **Verification & Load Testing:**
  - `e2e/playwright.config.ts` & `e2e/tests/conference.spec.ts` *(new)* — multi-context Chromium WebRTC E2E tests.
  - `backend/scripts/load-test.ts` *(new)* — simulated multi-room Socket.IO + MediaSoup transport load generator.

---

## 3. Interfaces & Data Contracts

### 3.1 Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| --- | --- | --- | --- |
| `ROOM_STORE_BACKEND` | `'memory' \| 'redis'` | `'memory'` | Requires `REDIS_URL` when `'redis'` |
| `REDIS_URL` | `string \| undefined` | `undefined` | Redis URI for `RedisRoomStore` + Socket.IO adapter |
| `NODE_ID` | `string` | `os.hostname()` | Unique SFU node identifier |
| `NODE_PUBLIC_URL` | `string \| undefined` | `undefined` | Node URL advertised in multi-node room lease metadata |
| `METRICS_ENABLED` | `boolean` | `true` | Enables `/metrics` Prometheus endpoint |
| `METRICS_TOKEN` | `string \| undefined` | `undefined` | Optional `Authorization: Bearer <token>` protection for `/metrics` |
| `RATE_LIMIT_MAX` | `number` | `120` | HTTP requests per window per IP (`10..10000`) |
| `RATE_LIMIT_WINDOW_MS` | `number` | `60000` | HTTP rate limit window (`1000..3600000`) |

### 3.2 Health & Readiness Endpoints
- `GET /healthz` -> `200 { status: 'ok', uptimeSec: number }` (fast process liveness check; does not hit external dependencies).
- `GET /readyz` -> `200 { status: 'ready', checks: { workers: boolean, store: boolean, database?: boolean, redis?: boolean } }` or `503 { status: 'not_ready', checks }` if worker pool is empty or required DB/Redis ping fails.
- `GET /metrics` -> `200 text/plain; version=0.0.4` (Prometheus exposition format; `401` if `METRICS_TOKEN` is set and bearer header does not match).
- `GET /health` -> preserved for backward compatibility with existing deployment checks.

### 3.3 Multi-Node Room Lease & Pipe Contract
- Redis key `aether:room:owner:<roomId>` stores `{ nodeId, nodeUrl, participantCount, updatedAt }` with `TTL = 15s` (refreshed every 5s by owner node).
- Internal Redis pub/sub channel `aether:pipe:<targetNodeId>` supports `{ type: 'pipe:offer' | 'pipe:answer' | 'pipe:producer-new', roomId, sourceNodeId, producerId, ... }` wired to `RoomManager.createPipeToRouter` and `RoomManager.consumePipedProducer`.

---

## 4. Behavioural Requirements

- **REQ-1 (Production Container & Reverse Proxy Stack):**
  - `frontend/Dockerfile` + `frontend/nginx.conf` build and serve the React SPA with `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, immutable caching on `/assets/*`, and SPA fallback to `/index.html`.
  - Root `docker-compose.yml`, `Caddyfile`, `coturn/turnserver.conf`, and `.env.prod.example` wire HTTPS termination, WebSocket proxying, `coturn` REST auth (`TURN_SECRET`), Postgres, Redis, and MediaSoup ports (`40000-49999`).
- **REQ-2 (HTTP & WebSocket Security Hardening):**
  - Fastify registers `@fastify/helmet` (with `crossOriginOpenerPolicy: { policy: 'same-origin' }`, `crossOriginEmbedderPolicy: { policy: 'require-corp' }`) and `@fastify/rate-limit` (stricter limit e.g. 20 req/min on `POST /api/rooms` and `/api/auth/*`).
  - `SocketRateLimiter` enforces per-socket sliding-window limits across `room:join`, `chat:send`, `room:reaction`, `ai:invite`, and `ai:videoFrame`, rejecting bursts with `RATE_LIMITED`.
- **REQ-3 (Prometheus Metrics & Liveness/Readiness Probes):**
  - `MetricsRegistry` updates gauges/counters (`aether_active_rooms`, `aether_active_participants`, `aether_active_ai_agents`, `aether_ice_restarts_total`, `aether_signaling_errors_total`, `aether_mediasoup_workers`) and exposes `/metrics`, `/healthz`, and `/readyz`.
  - HTTP requests include a correlation `requestId` propagated into Pino component logs.
- **REQ-4 (`RedisRoomStore` & Socket.IO Redis Adapter):**
  - `RedisRoomStore` passes the exact same `RoomStore` behavioral contract suite as `InMemoryRoomStore` (scoped per `roomId` key prefix).
  - When `REDIS_URL` is configured, Socket.IO attaches `@socket.io/redis-adapter` so events and rooms work seamlessly across backend instances.
- **REQ-5 (Sticky Room Leases & Least-Loaded Allocation):**
  - `RoomRegistry` registers node load in Redis (`aether:nodes`) and acquires `aether:room:owner:<roomId>` atomically (`SET NX PX`) when creating a room, returning `ROOM_HOSTED_ELSEWHERE` with `{ nodeUrl }` if a peer attempts to create a room owned by another healthy node (when direct routing/sticky LB is used).
- **REQ-6 (Cross-Node `PipeTransport` Bridging):**
  - `PipeBridge` establishes bidirectional `PipeTransport` pairs between two `RoomManager` routers using `createPipeToRouter` and `consumePipedProducer` so overflow participants connected to Node B can consume producers originating on Node A.
- **REQ-7 (Playwright Multi-Browser WebRTC E2E Suite):**
  - Automated Playwright test launches two headless Chromium contexts with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, creates a room on `/`, joins from both browsers, verifies remote video/audio track attachment, chat delivery, mute sync, and clean room teardown on exit.
- **REQ-8 (Headless SFU Load Test Script):**
  - `backend/scripts/load-test.ts` spins up configurable rooms × peers (`--rooms`, `--peers-per-room`, `--duration-sec`), creates WebRTC transports/producers, collects P50/P95 signaling latency + `/metrics` snapshots, and exits non-zero if error rate exceeds threshold.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| Redis unavailable during `/readyz` check when `ROOM_STORE_BACKEND=redis` | `/readyz` returns `503 { status: 'not_ready', checks: { ..., redis: false } }`; `/healthz` continues returning `200` unless process is wedged. |
| `METRICS_TOKEN` set and unauthenticated scrape hits `/metrics` | Returns `401 Unauthorized` without leaking internal counters. |
| Owner node crashes and stops renewing `aether:room:owner:<roomId>` | Lease expires after 15s TTL so subsequent joins can re-claim the `roomId` cleanly on a healthy node. |
| `@fastify/helmet` conflicts with `COOP`/`COEP` headers required for `onnxruntime-web` WASM SIMD | Helmet is explicitly configured with `same-origin` COOP and `require-corp` COEP so client noise cancellation continues running with SharedArrayBuffer/SIMD. |
| Playwright E2E runs without `GEMINI_API_KEY` | Core WebRTC multi-room, chat, moderation, and media tests run deterministically; AI voice tests gracefully skip or use mock Gemini mode. |

---

## 6. Acceptance Criteria

1. `docker compose build` succeeds for `frontend` and `backend`, and `nginx.conf` serves built assets with `COOP: same-origin` and `COEP: require-corp`.
2. `/healthz`, `/readyz`, `/metrics`, rate limiting, and security headers behave as specified under automated tests.
3. `RedisRoomStore` passes the shared `RoomStore` contract tests, and cross-node `PipeBridge` forwards a producer between two independent `RoomManager` routers in automated tests.
4. Playwright E2E suite verifies two real Chromium peers in a live call end-to-end.
5. All `REQ-1`..`REQ-8` TDD tests pass alongside `test`, `typecheck`, and `lint` in `backend/` and `frontend/`.
