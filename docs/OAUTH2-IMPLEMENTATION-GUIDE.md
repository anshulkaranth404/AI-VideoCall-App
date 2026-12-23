# OAuth2 Authentication Implementation Guide (Archived Reference)

This document preserves the complete design, environment setup, backend implementation, frontend integration, and security architecture of the **OAuth2 Authorization Code + PKCE** authentication system previously implemented in AI-VIDCALL (Aether Call). Runtime OAuth2 code was replaced with local email/password JSON storage for local testing; use this guide when re-enabling OAuth2 SSO in production.

> **Related Specification:** See [docs/specs/OAUTH2-RBAC-SPEC.md](./specs/OAUTH2-RBAC-SPEC.md) for the broader RBAC permission model, team hierarchy, tool isolation, and room moderation contracts that remain active.

---

## 1. Architecture & Protocol Flow

The OAuth2 implementation uses the **OAuth 2.0 Authorization Code Grant with PKCE (`S256`)** backed by stateful server-side sessions (`AuthSessionStore`) stored in an `HttpOnly` cookie (`aether_sid`). Access tokens from Google/GitHub are used only during callback exchange to fetch the verified user profile and are never persisted or exposed to the browser.

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Browser (React AuthModal)
    participant API as Fastify Server (/api/auth/*)
    participant Auth as OAuthService & AuthService
    participant Store as UserStore & TeamStore
    participant Provider as Google / GitHub OAuth2

    Browser->>API: GET /api/auth/providers
    API-->>Browser: { authEnabled, allowGuestJoin, providers: ["google", "github"] }

    Browser->>API: GET /api/auth/login/:provider (full-page redirect)
    API->>Auth: beginLogin(provider)
    Note over Auth: Generates 24B random state + 32B PKCE code_verifier<br/>Computes S256 code_challenge<br/>Signs {state, codeVerifier, provider, issuedAt} with HMAC-SHA256
    API-->>Browser: 302 Redirect to Provider + Set-Cookie: aether_oauth_state (HttpOnly, Lax, 600s)

    Browser->>Provider: User authenticates & consents
    Provider-->>Browser: 302 Redirect to {APP_PUBLIC_URL}/api/auth/callback/:provider?code=...&state=...

    Browser->>API: GET /api/auth/callback/:provider + Cookie: aether_oauth_state
    API->>Auth: verifyStateCookie(cookie, query.state, provider)
    Auth->>Provider: POST token endpoint (code, client_id, client_secret, code_verifier, redirect_uri)
    Provider-->>Auth: { access_token }
    Auth->>Provider: GET userinfo / user profile (+ /user/emails for GitHub private emails)
    Provider-->>Auth: Verified email, sub/id, displayName, avatarUrl

    API->>Auth: completeOAuthLogin(profile, meta)
    Auth->>Store: Lookup ADMIN_EMAILS & TeamStore.getMemberByEmail(email)
    Auth->>Store: userStore.upsertFromOAuth(...) & teamStore.linkUserToMemberByEmail(...)
    Auth->>Store: authSessionStore.create(sha256(rawToken))
    API-->>Browser: 302 Redirect to {APP_PUBLIC_URL}/ + Clear aether_oauth_state + Set-Cookie: aether_sid (HttpOnly)

    Browser->>API: GET /api/auth/me (Cookie: aether_sid)
    API-->>Browser: { user, globalRole, team, permissions }
```

---

## 2. Environment Variables & Provider Console Setup

### 2.1 Environment Variables (`backend/src/config/env.ts` & `backend/.env`)

| Variable | Required When OAuth Active | Description |
|---|---|---|
| `AUTH_ENABLED` | Yes (`true`) | Enables authentication enforcement & session cookie validation |
| `SESSION_SECRET` | Yes (>= 32 chars) | Used to HMAC-SHA256 sign `aether_oauth_state` cookies (`openssl rand -hex 32`) |
| `APP_PUBLIC_URL` | Yes | Public frontend origin used to build OAuth redirect URIs & post-login redirect (default `http://localhost:5173`) |
| `ALLOW_GUEST_JOIN` | No (`true`) | Allows anonymous guests to join personal rooms if unauthenticated |
| `SESSION_TTL_MS` | No (`604800000`) | Server-side session TTL (default 7 days; min 60s, max 30d) |
| `ADMIN_EMAILS` | Recommended | Comma-separated lowercase emails automatically promoted to `admin` on login |
| `OAUTH_GOOGLE_CLIENT_ID` | For Google | Google OAuth2 Client ID (paired validation enforced with secret) |
| `OAUTH_GOOGLE_CLIENT_SECRET` | For Google | Google OAuth2 Client Secret |
| `OAUTH_GITHUB_CLIENT_ID` | For GitHub | GitHub OAuth App Client ID (paired validation enforced with secret) |
| `OAUTH_GITHUB_CLIENT_SECRET` | For GitHub | GitHub OAuth App Client Secret |

**Config validation invariants in Zod (`createEnvSchema`):**
- `AUTH_ENABLED=true` requires `SESSION_SECRET` of length `>= 32`.
- Setting either `OAUTH_GOOGLE_CLIENT_ID` or `OAUTH_GOOGLE_CLIENT_SECRET` without its pair throws `ConfigValidationError`.
- Setting either `OAUTH_GITHUB_CLIENT_ID` or `OAUTH_GITHUB_CLIENT_SECRET` without its pair throws `ConfigValidationError`.
- `logConfigSummary` logs only booleans (`oauthGoogleConfigured`, `oauthGithubConfigured`, `sessionSecretConfigured`)—never secrets.

### 2.2 Google Cloud Console Setup
1. Open [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services** → **OAuth consent screen**.
2. Configure **App name**, **Support email**, scopes (`openid`, `email`, `profile`), and add test users if app status is *Testing*.
3. Navigate to **Credentials** → **+ Create Credentials** → **OAuth client ID** → **Web application**.
4. Add **Authorized JavaScript origins**:
   - Local dev: `http://localhost:5173`
   - Production: `https://<your-domain>`
5. Add **Authorized redirect URIs** (proxied through Vite `/api` in dev or directly on backend in prod):
   - Local dev: `http://localhost:5173/api/auth/callback/google`
   - Production: `https://<your-domain>/api/auth/callback/google`

### 2.3 GitHub OAuth App Setup
1. Open **GitHub** → **Settings** → **Developer settings** → **OAuth Apps** → **New OAuth App**.
2. Set **Homepage URL**: `http://localhost:5173` (or production URL).
3. Set **Authorization callback URL**:
   - Local dev: `http://localhost:5173/api/auth/callback/github`
   - Production: `https://<your-domain>/api/auth/callback/github`
4. Generate a new **Client Secret** and copy Client ID + Secret into `backend/.env`.

---

## 3. Provider Endpoints & Profile Normalization

| Aspect | Google (`provider: 'google'`) | GitHub (`provider: 'github'`) |
|---|---|---|
| Authorization URL | `https://accounts.google.com/o/oauth2/v2/auth` | `https://github.com/login/oauth/authorize` |
| Scopes | `openid email profile` | `read:user user:email` |
| Token URL | `https://oauth2.googleapis.com/token` | `https://github.com/login/oauth/access_token` |
| Userinfo URL | `https://openidconnect.googleapis.com/v1/userinfo` | `https://api.github.com/user` |
| Private Email Fallback | Verified via `email_verified !== false` on userinfo | If `/user.email` is null, calls `GET https://api.github.com/user/emails` with `Accept: application/vnd.github+json` and picks `primary && verified` (or first `verified`) |
| Redirect URI | `${APP_PUBLIC_URL.replace(/\/+$/, '')}/api/auth/callback/google` | `${APP_PUBLIC_URL.replace(/\/+$/, '')}/api/auth/callback/github` |

All PKCE parameters use:
- `codeVerifier`: `crypto.randomBytes(32).toString('base64url')`
- `codeChallenge`: `crypto.createHash('sha256').update(codeVerifier).digest('base64url')`
- `code_challenge_method`: `'S256'`
- `state`: `crypto.randomBytes(24).toString('base64url')`

---

## 4. Backend Contracts & Reference Implementation

### 4.1 Types (`backend/src/auth/types.ts`)

```ts
export type OAuthProvider = 'google' | 'github';

export interface OAuthAccountLink {
  provider: OAuthProvider;
  providerAccountId: string;
  userId: string;
  email?: string;
  linkedAt: number;
}
```

### 4.2 `OAuthService` (`backend/src/auth/OAuthService.ts`)

Key responsibilities:
1. `listConfiguredProviders()`: returns `'google'` / `'github'` only when both client ID and secret are configured.
2. `beginLogin(provider, now)`: creates `state`, `codeVerifier`, `codeChallenge`, builds `{ authUrl, signedStateCookie }` where `signedStateCookie = "${base64url(JSON)}.${hmacSha256(base64url(JSON), SESSION_SECRET)}"`.
3. `verifyStateCookie(signedCookie, queryState, expectedProvider, now)`:
   - Verifies HMAC signature using `crypto.timingSafeEqual`.
   - Verifies `parsed.provider === expectedProvider` and `parsed.state === queryState` using `crypto.timingSafeEqual`.
   - Checks `OAUTH_STATE_TTL_MS` (`10 * 60 * 1000` ms = 10 minutes).
4. `exchangeCodeForProfile(provider, code, codeVerifier)`: exchanges authorization code + `codeVerifier` and returns `VerifiedOAuthProfile`:
   ```ts
   export interface VerifiedOAuthProfile {
     provider: OAuthProvider;
     providerAccountId: string;
     email: string;
     displayName: string;
     avatarUrl?: string;
   }
   ```
   Throws `OAuthError` (`OAUTH_STATE_INVALID`, `OAUTH_EXCHANGE_FAILED`, `OAUTH_PROFILE_FAILED`, `OAUTH_EMAIL_UNVERIFIED`, `PROVIDER_NOT_CONFIGURED`, `AUTH_MISCONFIGURED`).

### 4.3 `UserStore` OAuth Extensions

```ts
export interface UpsertOAuthUserInput {
  provider: OAuthProvider;
  providerAccountId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  defaultRole: PersistedGlobalRole;
  defaultTeamId?: string | null;
  now: number;
}

// Methods on UserStore:
getByOAuthAccount(provider: OAuthProvider, providerAccountId: string): Promise<UserRecord | null>;
upsertFromOAuth(input: UpsertOAuthUserInput): Promise<{ user: UserRecord; isNew: boolean }>;
```

**Account Linking Rules in `FileUserStore.upsertFromOAuth`:**
1. Look up existing `(provider, providerAccountId)` in `oauthAccounts`.
2. If not found, look up existing user by normalized `email` (links Google & GitHub logins sharing the same verified email to the **same** `userId`, including bootstrap admins created via `ensureBootstrapAdmin`).
3. On repeat login, updates `email`, `displayName`, `avatarUrl`, `lastLoginAt`, and preserves the existing `globalRole` and `teamId` (never overwriting admin/owner roles with `'member'`).

### 4.4 `AuthService.completeOAuthLogin`

1. Normalizes `profile.email` (`trim().toLowerCase()`).
2. Checks `config.ADMIN_EMAILS` and `teamStore.getMemberByEmail(normalizedEmail)`.
3. Calls `userStore.upsertFromOAuth(...)` with `defaultRole = adminSet.has(email) ? 'admin' : 'member'` and `defaultTeamId = teamMember?.teamId ?? null`.
4. Rejects deactivated users (`!user.isActive`) with `AuthServiceError('ACCOUNT_DISABLED', ...)`.
5. Promotes to `'admin'` if email is listed in `ADMIN_EMAILS`.
6. Links pre-provisioned `TeamMemberRecord.userId` and syncs `user.teamId` with `teamMember.teamId`.
7. Generates 32-byte `rawToken`, stores `sha256(rawToken)` in `authSessionStore`, and returns `{ user, rawToken, expiresAt }`.

### 4.5 Fastify HTTP Routes (`backend/src/signaling/SignalingServer.ts`)

| Method & Path | Behavior |
|---|---|
| `GET /api/auth/providers` | Returns `{ authEnabled, allowGuestJoin, providers: oauthService.listConfiguredProviders() }` |
| `GET /api/auth/login/:provider` | Validates `AUTH_ENABLED` and provider (`google` \| `github`), sets `aether_oauth_state` (`HttpOnly`, `SameSite=Lax`, `maxAge=600`), redirects `302` to provider URL |
| `GET /api/auth/callback/:provider` | Clears `aether_oauth_state`, verifies state cookie + PKCE, calls `exchangeCodeForProfile` + `completeOAuthLogin`, sets `aether_sid` (`HttpOnly`, `SameSite=Lax`, `maxAge=SESSION_TTL_MS/1000`), redirects `302` to `${APP_PUBLIC_URL}/` |
| `GET /api/auth/me` | Resolves `aether_sid` cookie → returns `{ user, globalRole, team, permissions }` (or guest summary if unauthenticated/disabled) |
| `POST /api/auth/logout` | Revokes session in `AuthSessionStore` and clears `aether_sid` cookie |

> **Vite Dev Proxy Requirement:** `frontend/vite.config.ts` proxies `/api/*` to `http://localhost:3001`, so browser navigation to `/api/auth/login/google` and provider callback redirects to `http://localhost:5173/api/auth/callback/google` stay first-party on origin `localhost:5173` and preserve `SameSite=Lax` cookies.

---

## 5. Frontend Integration (`AuthContext` & `AuthModal`)

1. **`AuthContext.tsx`:**
   - Called `GET /api/auth/providers` and `GET /api/auth/me` on mount in `refresh()`.
   - `login(provider)` redirected via `window.location.assign(\`/api/auth/login/\${provider}\`)`.
2. **`AuthModal.tsx`:**
   - Displayed `Sign In` / `Sign Up` mode tabs with `Continue with Google` and `Continue with GitHub` buttons whenever `providers` included `'google'` / `'github'`.
   - When `providers.length === 0`, rendered an amber configuration banner explaining how to set `OAUTH_*` variables in `backend/.env`.
3. **`UserAvatar.tsx`:**
   - Rendered `<img src={avatarUrl}>` when Google/GitHub returned a profile picture, falling back gracefully to role-colored initials if image load fails or `avatarUrl` is absent. (Note: `UserAvatar` remains active for local auth with initials fallback and optional `avatarUrl`.)

---

## 6. Security Checklist for Re-Enabling OAuth2

- [ ] Run behind HTTPS in production (`APP_PUBLIC_URL=https://...`) so cookies automatically receive the `Secure` attribute.
- [ ] Generate a cryptographically random `SESSION_SECRET` (`>= 32` bytes) and never commit `.env` secrets to source control.
- [ ] Require verified emails (`email_verified !== false` on Google; `verified: true` on GitHub `/user/emails`) before auto-linking accounts by email or `ADMIN_EMAILS`.
- [ ] Keep `aether_oauth_state` short-lived (`10m`), `HttpOnly`, HMAC-signed, and cleared immediately on callback success or failure.
- [ ] Keep `aether_sid` `HttpOnly`, `SameSite=Lax`, and store only SHA-256 hashes in `AuthSessionStore`.
