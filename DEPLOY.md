# Deployment Guide

## Quick Start (Docker Compose + Nginx)

1. **Create production environment file** at the repository root:
   ```bash
   cp .env.production.example .env
   ```
   Set at minimum:
   - `GEMINI_API_KEY`
   - `SESSION_SECRET` (at least 32 characters, e.g. `openssl rand -hex 32`)
   - `APP_PUBLIC_URL` and `CORS_ORIGIN` (e.g. `https://meet.example.com`)
   - `ADMIN_EMAILS` and `ADMIN_DEFAULT_PASSWORD` (for initial admin bootstrap)
   - `ICE_SERVERS` (include a TURN server for clients behind strict NAT/firewalls)

2. **Open firewall / security group ports**:
   - `80/tcp` (and `443/tcp` on your TLS terminator / load balancer)
   - `40000-40100/udp` and `40000-40100/tcp` (MediaSoup WebRTC RTP/ICE)

3. **Build and start the stack**:
   ```bash
   docker compose up -d --build
   ```

4. **Verify**:
   - Frontend: `http://localhost/` (served by Nginx with `COOP`/`COEP` headers, gzip, and immutable `/assets/` & `/models/` caching)
   - Backend health (proxied through Nginx): `http://localhost/health`

## Notes
- `ANNOUNCED_IP` defaults to `auto` in `docker-compose.yml` and `backend/docker-compose.yml`, which auto-detects the host's public IPv4 at startup. Set an explicit IPv4 if running behind a static NAT where outbound IP lookup differs.
- Terminate TLS (`https://`) at your load balancer, Cloudflare, or host Nginx in front of port `80` and forward `X-Forwarded-Proto: https`. When `APP_PUBLIC_URL` starts with `https://`, the backend automatically marks auth session cookies as `Secure`.
- All backend state is persisted in `./backend/data` (single-instance JSON stores).
