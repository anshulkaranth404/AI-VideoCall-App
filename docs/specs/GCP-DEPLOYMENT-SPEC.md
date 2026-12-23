# GCP Deployment Specification (`GCP-DEPLOYMENT-SPEC.md`)

## 1. Goal & Scope

### Goal
Make `AI-VIDCALL` ready for production deployment on a **single Google Compute Engine (GCE) VM** using Docker Compose, with:
- Automatic HTTPS via Caddy (supporting `sslip.io` / `nip.io` for IP-only setups or any custom domain).
- Same-origin reverse proxying for the React/Vite frontend, Socket.IO signaling, and REST API (`/api/*`, `/health`).
- Proper `COOP`/`COEP` headers and asset compression/caching for DeepFilterNet3 WASM / `onnxruntime-web`.
- End-to-end `ICE_SERVERS` (STUN/TURN) propagation from backend configuration to `mediasoup-client` transports for remote NAT traversal.
- Self-contained backend containerization (including `mcp-servers/`) and GCP GCE provisioning/firewall documentation.

### Explicit Non-Goals
- Multi-node horizontal scaling (Redis RoomStore, shared DB for sessions) — single GCE VM with `InMemoryRoomStore` and persistent `FileSessionStore` volume is targeted.
- Cloud Run deployment (incompatible with MediaSoup's arbitrary UDP port range `40000-40100`).
- Bundling a `coturn` container or room passcode auth in this iteration (can be added later via `ICE_SERVERS` env var or Caddy auth).

---

## 2. Interfaces & Data Contracts

### 2.1 Backend `ICE_SERVERS` Default & Transport Signaling Contract
- **Config (`backend/src/config/env.ts`)**:
  - `ICE_SERVERS`: remains `IceServerConfig[]` (`{ urls: string | string[]; username?: string; credential?: string }[]`).
  - When `ICE_SERVERS` is omitted:
    - `EXPOSURE_MODE === 'cloudflare'` -> defaults to `DEFAULT_PUBLIC_ICE_SERVERS` (`[{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }]`).
    - `EXPOSURE_MODE === 'local'` -> defaults to `[]` unless `ANNOUNCED_IP` is a non-loopback IP (Wait: keep existing `local` default `[]` so existing tests in `cloudflare-exposure.test.ts` remain green, and document setting `ICE_SERVERS` or `EXPOSURE_MODE=cloudflare` / public STUN in `.env.gcp.example`).
- **Signaling `transport:create` Response (`backend/src/signaling/SignalingServer.ts` & `frontend/src/webrtc/signaling.ts`)**:
  ```ts
  export interface TransportCreateResponse {
    id: string;
    iceParameters: mediasoupClientTypes.IceParameters;
    iceCandidates: mediasoupClientTypes.IceCandidate[];
    dtlsParameters: mediasoupClientTypes.DtlsParameters;
    iceServers?: IceServerConfig[];
  }
  ```
  - `SignalingServer` attaches `iceServers: this.deps.config.ICE_SERVERS` to the `transport:create` ack payload (when `config.ICE_SERVERS` is non-empty, or always as an array).

### 2.2 Client `MediasoupClient` Transport Options (`frontend/src/webrtc/MediasoupClient.ts`)
- `device.createSendTransport({ id, iceParameters, iceCandidates, dtlsParameters, ...(sendParams.iceServers?.length ? { iceServers: sendParams.iceServers } : {}) })`
- `device.createRecvTransport({ id, iceParameters, iceCandidates, dtlsParameters, ...(recvParams.iceServers?.length ? { iceServers: recvParams.iceServers } : {}) })`

### 2.3 Backend `/health` Readiness Field (`backend/src/signaling/SignalingServer.ts`)
- Add `geminiConfigured: boolean` (`Boolean(this.deps.config.GEMINI_API_KEY)`) to the `GET /health` JSON response.

### 2.4 Container & Reverse Proxy Files
- `frontend/Dockerfile`: Multi-stage build (`node:20-slim` builds `dist/`, `nginx:alpine` or static copy; or Caddy serves built static files directly from a shared/copied image). Using `frontend/Dockerfile` (`nginx:alpine` or `caddy:2-alpine` with `frontend/dist`) or a `proxy` service (`caddy:2-alpine`) + `frontend` builder:
  - **Recommended clean Docker Compose architecture**:
    1. `frontend` (`frontend/Dockerfile` -> `nginx:alpine` serving `/usr/share/nginx/html` with SPA fallback + `COOP`/`COEP` headers + gzip + asset caching on port 80 internal).
    2. `backend` (`backend/Dockerfile` -> Node 20 runtime on port 3001 + MediaSoup UDP/TCP `40000-40100`).
    3. `caddy` (`caddy:2-alpine` on ports `80` and `443`, terminating TLS for `${APP_DOMAIN}` and reverse-proxying `/socket.io*`, `/api/*`, `/health` -> `backend:3001`, and `/*` -> `frontend:80`).
- Root `docker-compose.yml` & `.env.gcp.example`: Orchestrates `caddy`, `frontend`, and `backend` with persistent `caddy_data`, `caddy_config`, and `./backend/data:/app/data`.
- `docs/GCP-DEPLOYMENT.md`: Step-by-step `gcloud` commands for reserving a static IP, creating the GCE VM (`e2-standard-2` / `Ubuntu 22.04/24.04`), opening VPC firewall rules (`80/tcp`, `443/tcp`, `40000-40100/udp`, `40000-40100/tcp`), configuring `APP_DOMAIN=<STATIC_IP>.sslip.io`, and starting the stack.

---

## 3. Behavioural Requirements

- **`REQ-1` (Backend `transport:create` includes `iceServers`)**: `SignalingServer`'s `transport:create` handler must include `iceServers` from `config.ICE_SERVERS` in the returned `TransportCreateResponse`.
- **`REQ-2` (Frontend `MediasoupClient` passes `iceServers`)**: `MediasoupClient.init()` must pass `iceServers` (when non-empty) from `createTransport('send' | 'recv')` into `device.createSendTransport()` and `device.createRecvTransport()`.
- **`REQ-3` (`/health` reports `geminiConfigured`)**: `GET /health` must include `geminiConfigured: Boolean(config.GEMINI_API_KEY)` so deployment verification can detect missing API keys without starting a call.
- **`REQ-4` (Self-contained Backend Docker Image)**: `backend/Dockerfile` must work cleanly both standalone and via root `docker-compose.yml` (preserving `mcp-servers` mount support and `silero_vad.onnx` download).
- **`REQ-5` (Frontend Production Dockerfile & Nginx Config)**: `frontend/Dockerfile` and `frontend/nginx.conf` must build `frontend/dist` and serve it with:
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: require-corp`
  - SPA fallback (`try_files $uri $uri/ /index.html`) for `/join`, `/sessions`, etc.
  - Gzip compression and cache headers for `/assets/*` (WASM, ONNX, JS, CSS).
- **`REQ-6` (Root `docker-compose.yml`, `Caddyfile`, `.env.gcp.example`, & `docs/GCP-DEPLOYMENT.md`)**:
  - Caddy terminates TLS for `{$APP_DOMAIN}` (supports `<IP>.sslip.io` or custom domain), proxies `/socket.io*`, `/api/*`, `/health` to `backend:3001`, and proxies `/*` to `frontend:80` (preserving `COOP`/`COEP` headers).
  - `backend` uses `ANNOUNCED_IP=${ANNOUNCED_IP:-auto}` and `CORS_ORIGIN=https://${APP_DOMAIN}`.
  - `docs/GCP-DEPLOYMENT.md` documents exact GCE VM creation, static IP, firewall rules, and deployment verification steps.

---

## 4. Edge Cases & Error Handling

- **Empty `ICE_SERVERS`**: When `config.ICE_SERVERS` is `[]` (e.g., local development), `MediasoupClient` omits `iceServers` (or passes `undefined`) to `createSendTransport`/`createRecvTransport` so local ICE behavior is unchanged.
- **TURN credentials**: `ICE_SERVERS` JSON supports optional `username` and `credential` fields for future `coturn` / managed TURN usage without code changes.
- **WebSocket & large payloads through Caddy/Nginx**: Caddy natively proxies WebSockets (`/socket.io*`) without extra upgrade directives; timeouts must not prematurely drop long-lived Socket.IO connections.
- **Missing `GEMINI_API_KEY`**: Server still boots (preserving existing tests), but `/health` reports `geminiConfigured: false` for pre-flight checks.
- **GCE Ephemeral vs Static IP**: `docs/GCP-DEPLOYMENT.md` explicitly requires a **Static External IP** so `ANNOUNCED_IP` and `<IP>.sslip.io` do not break on VM restart.

---

## 5. Acceptance Criteria

1. Unit/integration tests verify `REQ-1` (`SignalingServer` returns `iceServers` in `transport:create`), `REQ-2` (`MediasoupClient` forwards `iceServers` to `createSendTransport` and `createRecvTransport` when present and omits when empty), and `REQ-3` (`/health` returns `geminiConfigured`).
2. `npm --prefix backend test`, `npm --prefix backend run typecheck`, and `npm --prefix backend run build` all pass.
3. `npm --prefix frontend run typecheck` and `npm --prefix frontend run build` pass, and frontend Vitest tests for `MediasoupClient` (`req13-mediasoup-client.test.ts`, `req18-multiuser-audio.test.tsx`) pass.
4. `frontend/Dockerfile`, `frontend/nginx.conf`, `Caddyfile`, root `docker-compose.yml`, `.env.gcp.example`, and `docs/GCP-DEPLOYMENT.md` are created and syntactically validated (`docker compose config` if Docker is available, or config inspection).
