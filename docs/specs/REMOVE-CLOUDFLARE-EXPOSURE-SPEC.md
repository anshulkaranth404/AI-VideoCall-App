# Specification: Remove Cloudflare Tunnel Exposure (`REMOVE-CLOUDFLARE-EXPOSURE-SPEC`)

## 1. Goal & Scope

### Goal
Completely remove all Cloudflare Quick Tunnel exposure functionality (`EXPOSURE_MODE`, `*.trycloudflare.com` CORS/Vite handling, `DEFAULT_CLOUDFLARE_ICE_SERVERS`, and related templates/tests/specs) and restore local WebRTC connectivity so peers and the AI agent audio (`ai-audio`) work reliably in local/LAN mode.

### Scope
- **Backend (`backend/`)**:
  - Remove `ExposureMode`, `EXPOSURE_MODE`, and `DEFAULT_CLOUDFLARE_ICE_SERVERS` from `backend/src/config/env.ts` and `backend/.env.example`.
  - Remove `EXPOSURE_MODE=cloudflare` from `backend/.env` so `ANNOUNCED_IP=127.0.0.1` is no longer overridden to a public IPv4 at startup (which broke local WebRTC ICE and prevented hearing the AI agent).
  - Update `resolveAnnouncedIp()` in `backend/src/config/env.ts` to auto-detect public IPv4 **only** when `ANNOUNCED_IP` is `'auto'`.
  - Remove `TRYCLOUDFLARE_ORIGIN_RE`, `isAllowedCorsOrigin`, `createCorsOriginValidator`, and `trustProxy` from `backend/src/signaling/SignalingServer.ts`, restoring standard `CORS_ORIGIN` handling.
  - Delete `backend/tests/cloudflare-exposure.test.ts` (and keep generic `ICE_SERVERS` / `ANNOUNCED_IP=auto` coverage in `backend/tests/req1-config.test.ts`).
- **Frontend (`frontend/`)**:
  - Remove `readBackendExposureMode()` and `resolveViteExposureConfig()` usage from `frontend/vite.config.ts`.
  - Delete `frontend/src/utils/viteExposure.ts`, `frontend/.env.example`, and `frontend/tests/cloudflare-exposure.test.ts`.
- **Docs (`docs/`)**:
  - Delete `docs/specs/CLOUDFLARE-TUNNEL-EXPOSURE-SPEC.md`.

### Explicit Non-Goals
- Removing generic `ICE_SERVERS` (optional JSON array of STUN/TURN servers) or `ANNOUNCED_IP=auto` support, which are used by non-Cloudflare deployments (e.g., GCP).

---

## 2. Interfaces & Data Contracts

### 2.1 Backend Configuration (`backend/src/config/env.ts`)
- Remove `export type ExposureMode = 'local' | 'cloudflare';`.
- Remove `EXPOSURE_MODE: ExposureMode;` from `AppConfig` and `createEnvSchema`.
- `ICE_SERVERS` defaults to `[]` when omitted/blank.
- `resolveAnnouncedIp(config, options)` returns `config.ANNOUNCED_IP` immediately unless `config.ANNOUNCED_IP.toLowerCase() === 'auto'`.

### 2.2 Signaling CORS (`backend/src/signaling/SignalingServer.ts`)
- Fastify is initialized without `trustProxy: true`.
- Socket.IO and `@fastify/cors` use `config.CORS_ORIGIN === '*' ? true : config.CORS_ORIGIN.split(',')`.

### 2.3 Vite Config (`frontend/vite.config.ts`)
- `server` configuration contains only `port: 5173`, `headers` (COOP/COEP), and `proxy` (`/socket.io`, `/api`, `/health`) without `allowedHosts` or `hmr.clientPort` overrides.

---

## 3. Behavioural Requirements

- **`REQ-1` (Remove `EXPOSURE_MODE` from backend config):**
  `loadConfig(env)` no longer reads, validates, logs, or returns `EXPOSURE_MODE`, and defaults `ICE_SERVERS` to `[]` when omitted.
- **`REQ-2` (`resolveAnnouncedIp` only triggers on `ANNOUNCED_IP=auto`):**
  When `ANNOUNCED_IP` is `'127.0.0.1'` (default) or any explicit IP, `resolveAnnouncedIp()` returns it immediately without making network requests. It only queries public IPv4 providers when `ANNOUNCED_IP` is `'auto'`.
- **`REQ-3` (Remove Cloudflare CORS & `trustProxy` in `SignalingServer`):**
  `SignalingServer` does not accept `*.trycloudflare.com` origins unless explicitly listed in `CORS_ORIGIN` (or `CORS_ORIGIN=*`), and does not enable `trustProxy`.
- **`REQ-4` (Remove frontend Cloudflare exposure files & Vite hooks):**
  `frontend/vite.config.ts` does not read `EXPOSURE_MODE` or `../backend/.env`; `frontend/src/utils/viteExposure.ts`, `frontend/.env.example`, `frontend/tests/cloudflare-exposure.test.ts`, `backend/tests/cloudflare-exposure.test.ts`, and `docs/specs/CLOUDFLARE-TUNNEL-EXPOSURE-SPEC.md` are removed.
- **`REQ-5` (Restore local `backend/.env` for WebRTC & AI agent audio):**
  `backend/.env` has `EXPOSURE_MODE` removed while retaining `ANNOUNCED_IP=127.0.0.1`, restoring `resolveWebRtcListenInfos()` local/LAN ICE candidate discovery so `sendTransport` and `recvTransport` connect and AI agent audio (`ai-audio`) plays normally.

---

## 4. Edge Cases & Error Handling

1. **Leftover `EXPOSURE_MODE` in environment:** Since `zod` strips unknown keys by default, any stale `EXPOSURE_MODE` env var in a shell will be ignored rather than crashing startup, while `AppConfig` no longer contains `EXPOSURE_MODE`.
2. **Invalid `ICE_SERVERS` JSON:** Continues to throw `ConfigValidationError` as before.
3. **Offline `ANNOUNCED_IP=auto`:** Continues to fall back to `'127.0.0.1'` with a warning log.

---

## 5. Acceptance Criteria

- [ ] No references to `EXPOSURE_MODE`, `trycloudflare`, or `viteExposure` remain in `backend/`, `frontend/`, or `docs/`.
- [ ] `backend/.env` has `EXPOSURE_MODE` removed and `ANNOUNCED_IP=127.0.0.1`.
- [ ] Full backend and frontend test suites, typechecks, and linters pass.
