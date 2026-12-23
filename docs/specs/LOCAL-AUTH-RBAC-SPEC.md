# Local Email/Password RBAC Auth Specification

**Status:** Approved  
**Scope:** Backend & Frontend Authentication Replacement + OAuth2 Archival Documentation  
**Related Docs:**
- [OAUTH2-IMPLEMENTATION-GUIDE.md](../OAUTH2-IMPLEMENTATION-GUIDE.md) — Archived complete OAuth2 Authorization Code + PKCE implementation reference.
- [OAUTH2-RBAC-SPEC.md](./OAUTH2-RBAC-SPEC.md) — Core RBAC permission matrix, team structure, tool isolation, and room moderation spec.

---

## 1. Goal & Scope

### Goals
1. **Archive & Document OAuth2 Properly:** Capture the complete existing OAuth2 Authorization Code + PKCE implementation (Google & GitHub flows, endpoints, HMAC-signed state cookie, `OAuthService`, provider console setup, env vars, account linking, and security checklist) in `docs/OAUTH2-IMPLEMENTATION-GUIDE.md` so it can be restored later without rework.
2. **Remove Runtime OAuth2 Code:** Remove `OAuthService`, OAuth HTTP routes, OAuth env variables/validations, OAuth account links from `UserStore`, and Google/GitHub buttons from `AuthModal`.
3. **Local Email + Password Auth (For Testing):** Replace OAuth login/signup with local email + password sign-up and sign-in (`POST /api/auth/signup`, `POST /api/auth/login`), with **no email format validation and no email verification**.
4. **One Local JSON File Per User:** Refactor `FileUserStore` to store each user in an individual file under `USER_DATA_DIR` (`<userId>.json`) while preserving the async, DB-ready `UserStore` interface.
5. **Preserve Full RBAC System:** Keep all roles (`admin`, `owner`, `member`, `guest`), `UserAvatar`, `Header` account menu, `AdminPage`, `TeamSettingsPage`, `PersonalSettingsPage`, pre-call tool selector, team/personal tool isolation, in-room moderation, and session ACLs intact.

### Non-Goals
- Email format validation, verification emails, or password reset/recovery flows.
- Changing any RBAC permission matrices, team member CRUD, tool scoping, or session ACL behavior.
- Migrating `TeamStore`, `ToolConfigStore`, `AuthSessionStore`, or `SessionStore` storage formats.

---

## 2. Interfaces & Data Contracts

### 2.1 Per-User JSON File Format (`backend/data/users/<userId>.json`)
Each user is stored as an individual atomically written JSON file (`<userId>.json` avoids filesystem-unsafe characters when arbitrary non-validated email strings are entered):

```json
{
  "userId": "78f78d95-4366-4928-9400-3c5e8eb4f92b",
  "email": "anshul.karanth@stl.tech",
  "displayName": "anshul.karanth",
  "passwordHash": "scrypt:<32-char-salt-hex>:<128-char-key-hex>",
  "globalRole": "admin",
  "teamId": null,
  "isActive": true,
  "createdAt": 1797335019736,
  "updatedAt": 1797335019736,
  "lastLoginAt": 0
}
```

- `passwordHash` uses Node's built-in `crypto.scrypt` with a per-user random 16-byte salt (64-byte key length) and `crypto.timingSafeEqual` verification, and is stripped from all public `UserRecord` objects and API responses.

### 2.2 Updated `UserStore` Interface (`backend/src/auth/UserStore.ts`)
- Removed: `getByOAuthAccount`, `upsertFromOAuth`, `UpsertOAuthUserInput`.
- Added / Updated:
  - `createLocalUser(input: CreateLocalUserInput): Promise<UserRecord>`
  - `getStoredByEmail(email: string): Promise<StoredUserRecord | null>`
  - `setPasswordHash(userId: string, passwordHash: string, now?: number): Promise<UserRecord>`
  - `recordLogin(userId: string, now?: number): Promise<UserRecord>`
  - `ensureBootstrapAdmin(email: string, options?: EnsureBootstrapAdminOptions): Promise<UserRecord>`
- Retained unchanged: `getById`, `getByEmail`, `list`, `countActiveAdmins`, `updateGlobalRole`, `assignTeam`, `setActive`.

### 2.3 HTTP Auth API (`backend/src/signaling/SignalingServer.ts`)
- Removed: `GET /api/auth/providers`, `GET /api/auth/login/:provider`, `GET /api/auth/callback/:provider`.
- Added:
  - `GET /api/auth/config` → `200 { authEnabled: boolean, allowGuestJoin: boolean, authMode: 'local' }`
  - `POST /api/auth/signup` → `201 { user, globalRole, team, permissions }` + `Set-Cookie: aether_sid=...; HttpOnly; SameSite=Lax; Path=/`
  - `POST /api/auth/login` → `200 { user, globalRole, team, permissions }` + `Set-Cookie: aether_sid=...; HttpOnly; SameSite=Lax; Path=/`
- Retained: `GET /api/auth/me`, `POST /api/auth/logout`.

### 2.4 Environment Configuration (`backend/src/config/env.ts`)
- Removed: `OAUTH_GOOGLE_CLIENT_ID`, `OAUTH_GOOGLE_CLIENT_SECRET`, `OAUTH_GITHUB_CLIENT_ID`, `OAUTH_GITHUB_CLIENT_SECRET`.
- Added: `ADMIN_DEFAULT_PASSWORD` (optional trimmed string, never logged in plain text).

### 2.5 Frontend Auth Context & Modal
- `AuthContextValue` exposes `authMode: 'local'`, `login({ email, password })`, `signup({ email, password, displayName? })`, `logout()`, and `refresh()`.
- `AuthModal` renders `<form noValidate>` with Email/Username (`type="text"`), Password (`type="password"`), and optional Display Name on Sign Up, showing backend errors inline and closing on success.

---

## 3. Behavioural Requirements

- **`REQ-1` OAuth2 Reference Documentation:** `docs/OAUTH2-IMPLEMENTATION-GUIDE.md` documents the complete OAuth2 + PKCE architecture, endpoints, `OAuthService` design, Google/GitHub setup, env vars, account linking, and security invariants prior to removal.
- **`REQ-2` OAuth2 Removal:** `backend/src/auth/OAuthService.ts` and all OAuth routes, env vars, types (`OAuthProvider`, `OAuthAccountLink`), and frontend OAuth buttons are cleanly removed with zero dangling references.
- **`REQ-3` Per-User Local JSON File Store:** `FileUserStore` stores each user in `<USER_DATA_DIR>/<userId>.json`, uses atomic temp-file writes with Windows retry, enforces case-insensitive email uniqueness, ignores `.tmp`/legacy files, and strips `passwordHash` from public `UserRecord` results.
- **`REQ-4` Local Sign-Up Without Email Validation:** `POST /api/auth/signup` accepts any non-empty `email` string (trimmed & lowercased, no regex/format check) and non-empty `password`, creates `<userId>.json`, promotes `ADMIN_EMAILS` to `admin`, auto-links matching `TeamStore` member records, creates an `AuthSessionRecord`, and sets the `HttpOnly` `aether_sid` cookie.
- **`REQ-5` Local Sign-In & Bootstrap Admin Claim:** `POST /api/auth/login` verifies credentials via `scrypt` + `timingSafeEqual`, updates `lastLoginAt`, syncs `ADMIN_EMAILS` / `TeamStore` membership, creates an `AuthSessionRecord`, and sets `aether_sid`. If a bootstrap admin has `passwordHash: null`, signing up with that email sets their password while keeping `globalRole: 'admin'`.
- **`REQ-6` Frontend Email/Password Modal & Context:** `AuthContext` loads `/api/auth/config` + `/api/auth/me`; `AuthModal` submits to `/api/auth/login` or `/api/auth/signup` without HTML5 email validation, displays errors inline, refreshes auth state, and closes on success.
- **`REQ-7` RBAC Regression Integrity:** All existing RBAC backend and frontend suites pass against the local auth backend.

---

## 4. Edge Cases & Error Handling

- Empty email or password → `400 VALIDATION_ERROR`.
- Duplicate email on signup (with existing passwordHash) → `409 EMAIL_ALREADY_EXISTS`.
- Wrong password or unknown email on login → `401 INVALID_CREDENTIALS`.
- Disabled account (`isActive: false`) → `403 ACCOUNT_DISABLED`.
- `AUTH_ENABLED=false` → `400 AUTH_DISABLED` on `/api/auth/signup` and `/api/auth/login`.
- Arbitrary test identifiers (`alice`, `test/user:1`) → allowed without causing invalid filenames because files are keyed by `userId`.

---

## 5. Acceptance Criteria

- [x] User selected salted `scrypt` hashing (`passwordHash`) and approved specification.
- [ ] `docs/OAUTH2-IMPLEMENTATION-GUIDE.md` exists and documents the removed OAuth2 implementation.
- [ ] Zero runtime references to OAuth remain in `backend/src/` and `frontend/src/`.
- [ ] Per-user `<userId>.json` files are written under `backend/data/users/`, and `anshul.karanth@stl.tech` is seeded as `admin`.
- [ ] Full backend tests, typecheck, lint, and targeted frontend RBAC/landing/join/sessions tests, typecheck, and lint all pass.
