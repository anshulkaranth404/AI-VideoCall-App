# OAuth2 Authentication, Teams, Scoped MCP Tools & RBAC — Specification (`OAUTH2-RBAC-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)  
> **Scope Note:** Supersedes and expands the identity, RBAC, and storage abstractions in [AUTH-AND-HOST-MODERATION-SPEC.md](./AUTH-AND-HOST-MODERATION-SPEC.md) with persistent, database-ready stores, team management, scoped MCP tool isolation, and a two-tier (`Global` + `Room-Scoped`) RBAC model.

---

## 1. Goal & Scope

### 1.1 Goal
Implement production-grade **OAuth2 authentication**, **Team Management**, **Scoped MCP/Tool Access Control**, and **Role-Based Access Control (RBAC)** across **AI-VIDCALL** while preserving zero-infrastructure local development and ensuring every persistence contract migrates cleanly to PostgreSQL and Redis:
1. **OAuth2 Authorization Code + PKCE** authentication (Google & GitHub) issuing opaque, revocable server-side sessions backed by `HttpOnly` cookies.
2. **Two-Tier RBAC Policy** with **Application-wide roles** (`admin`, `owner`, `member`, plus ephemeral `guest` on personal meetings only) and **Room-scoped roles** (`host`, `moderator`, `participant`, `viewer`).
3. **Team Management & Pre-Provisioning:** One team per user; `admin` creates teams and assigns each team's `owner`; `owner` performs CRUD on team members (`{ memberId, teamId, teamName, name, number, email, userId }`), and pre-provisioned emails auto-link on OAuth2 login. Unprovisioned OAuth2 users still sign in as standalone `member`s (personal meetings & personal settings only).
4. **Meeting Types & Settings:**
   - **Team Meetings:** Created only by the team's `owner` (or `admin`); joinable only by members of that team + `owner`/`admin`; uses the team's configured remote HTTP/SSE MCP servers and team meeting/AI defaults.
   - **Personal Meetings:** Created by any authenticated user (`admin`, `owner`, or `member`); uses personal meeting/AI defaults from Personal Settings; creator selects which personally configured tools to attach on the pre-call page; optional guest join allowed.
5. **Strict MCP/Tool Isolation:** Team MCPs/tools are never exposed, listed, or attachable in personal meetings (even for team members or owners). Only the team's `owner` (and `admin`) can view/manage team MCP configs and attach them to team meetings.
6. **Database-Ready Store Contracts** across all 6 stores (`UserStore`, `TeamStore`, `ToolConfigStore`, `AuthSessionStore`, `RoomStore`, `SessionStore`) for seamless future migration to PostgreSQL and Redis.

### 1.2 Explicit Non-Goals
- Local email/password registration, password hashing, or password reset flows.
- Enterprise SAML XML IdPs or multi-tenant organization/billing hierarchies.
- Multi-team membership per user (each user belongs to at most one team).
- Storing or refreshing third-party OAuth provider `access_token` / `refresh_token` values (OAuth2 is used strictly for identity verification; provider tokens are discarded immediately after fetching the verified profile).
- UI-configured `stdio` MCP commands (UI-configured MCP servers are restricted to remote HTTP/SSE transports for security isolation).
- Implementing PostgreSQL or Redis drivers in this phase (only the database-ready store contracts and file/in-memory implementations are in scope here).
- Breaking local dev or existing test suites when `AUTH_ENABLED=false`.

---

## 2. Architecture & Module Touchpoints

- **Backend:**
  - `backend/src/config/env.ts` — add `AUTH_ENABLED`, `SESSION_SECRET`, `APP_PUBLIC_URL`, `ALLOW_GUEST_JOIN`, `SESSION_TTL_MS`, `ADMIN_EMAILS`, `USER_DATA_DIR`, `TEAM_DATA_DIR`, `TOOL_CONFIG_DATA_DIR`, `AUTH_SESSION_DATA_DIR`, `OAUTH_GOOGLE_CLIENT_ID`, `OAUTH_GOOGLE_CLIENT_SECRET`, `OAUTH_GITHUB_CLIENT_ID`, `OAUTH_GITHUB_CLIENT_SECRET`.
  - `backend/src/auth/types.ts` *(new)* — `GlobalRole`, `PersistedGlobalRole`, `RoomRole`, `GlobalPermission`, `RoomPermission`, `OAuthProvider`, `UserRecord`, `OAuthAccountLink`, `AuthSessionRecord`, `AuthActor`.
  - `backend/src/auth/rbac.ts` *(new)* — centralized `GLOBAL_ROLE_PERMISSIONS`, `ROOM_ROLE_PERMISSIONS`, `hasGlobalPermission()`, `hasRoomPermission()`, `getEffectiveGlobalPermissions()`, and `getEffectiveRoomPermissions()`.
  - `backend/src/auth/UserStore.ts` *(new)* & `backend/src/auth/FileUserStore.ts` *(new)* — DB-ready `UserStore` interface and atomic JSON-backed implementation.
  - `backend/src/teams/types.ts` *(new)*, `backend/src/teams/TeamStore.ts` *(new)*, `backend/src/teams/FileTeamStore.ts` *(new)* — DB-ready `TeamStore` interface for `TeamRecord` and `TeamMemberRecord` CRUD plus OAuth email linking.
  - `backend/src/tools/ToolConfigStore.ts` *(new)* & `backend/src/tools/FileToolConfigStore.ts` *(new)* — DB-ready store for `McpToolConfigRecord` (`scope: 'team' | 'personal'`, AES-256-GCM encrypted headers) and `UserSettingsRecord` (`MeetingDefaults`).
  - `backend/src/tools/ToolRegistry.ts` — add scoped child/room registry view (`createScopedRegistry(allowedToolNames, extraModules)`) so Gemini Live only receives and executes tools authorized for that specific room.
  - `backend/src/mcp/McpClientManager.ts` — add on-demand scoped HTTP/SSE MCP connection/disconnection with SSRF URL validation and decrypted per-config headers.
  - `backend/src/auth/AuthSessionStore.ts` *(new)* & `backend/src/auth/FileAuthSessionStore.ts` *(new)* — DB/Redis-ready `AuthSessionStore` interface and atomic file-backed implementation storing SHA-256 hashed session tokens.
  - `backend/src/auth/OAuthService.ts` *(new)* — OAuth2 Authorization Code + PKCE URL builder, signed CSRF/PKCE state cookie helpers, authorization code exchange, and normalized Google/GitHub profile fetcher.
  - `backend/src/auth/AuthService.ts` *(new)* — coordinates `OAuthService`, `UserStore`, `TeamStore`, `AuthSessionStore`, session cookies, `ADMIN_EMAILS` bootstrap, and last-admin protection.
  - `backend/src/auth/authMiddleware.ts` *(new)* — Fastify `preHandler` hooks (`attachAuth`, `requireAuth`, `requireGlobalPermission`) and Socket.IO `io.use(...)` handshake authenticator.
  - `backend/src/mediasoup/RoomStore.ts` — extend `StoredPeer` (`userId?`, `roomRole`, `joinedAt`) and `RoomStore` with `RoomMeetingConfig` (`meetingType`, `teamId?`, `ownerUserId?`, `selectedToolConfigIds`, `settings`), host tracking, role updates, and `RoomBanRecord` persistence.
  - `backend/src/mediasoup/RoomRegistry.ts` — store pending room metadata (`meetingType`, `teamId`, `ownerUserId`, `selectedToolConfigIds`, `settings`), bind scoped MCP/built-in tools to each room's `AiAgentManager`, enforce creator/host assignment, and handle automatic host transfer on departure.
  - `backend/src/sessions/SessionStore.ts` *(new, re-exported from `FileSessionStore.ts`)*, `backend/src/sessions/types.ts`, `backend/src/sessions/FileSessionStore.ts`, `backend/src/sessions/SessionManager.ts` — add `meetingType`, `teamId?`, `ownerUserId?`, `participantUserIds: string[]`, and DB-ready `SessionListFilter` (`roomId?`, `teamId?`, `accessibleByUserId?`, `limit?`, `offset?`) to `SessionStore.list()`.
  - `backend/src/signaling/SignalingServer.ts` — register `/api/auth/*`, `/api/admin/*`, `/api/teams/*`, and `/api/me/*` routes, protect `/api/rooms` & `/api/sessions*`, and enforce RBAC + team membership on Socket.IO handlers (`room:join`, `producer:create`, `ai:*`, `session:dismiss-artifact`, `room:set-role`, `room:transfer-host`, `room:update-settings`, `room:mute-peer`, `room:mute-all`, `room:stop-share`, `room:kick`, `room:end`).
- **Frontend:**
  - `frontend/src/auth/AuthContext.tsx` *(new)* — loads `GET /api/auth/providers` and `GET /api/auth/me`, exposes `user`, `globalRole`, `team`, `canGlobal()`, `authModalOpen`/`openAuthModal`/`closeAuthModal`, renders `<AuthModal />`, full-page redirect `login(provider)`, and `logout()`.
  - `frontend/src/components/UserAvatar.tsx` *(new)* — circular avatar image (`referrerPolicy="no-referrer"`) with initials fallback and role-colored ring.
  - `frontend/src/components/AuthModal.tsx` *(new)* — accessible Sign In / Sign Up OAuth2 dialog (`Google` & `GitHub`) with Escape/backdrop dismissal and provider setup guidance.
  - `frontend/src/components/Header.tsx` — clickable `UserAvatar` account menu (displayName, email, role/team badges, `/admin`, `/team`, `/settings`, Sign Out) when signed in, and Sign In / Sign Up modal triggers when logged out.
  - `frontend/src/pages/AdminPage.tsx` *(new)* — `/admin` route for `admin` users to manage users (`globalRole`, `teamId`, `isActive`) and create/delete teams + assign team `owner`s.
  - `frontend/src/pages/TeamSettingsPage.tsx` *(new)* — `/team` route for `owner` (and `admin`) to perform team member CRUD (`name`, `number`, `email`, `teamName`), configure Team Settings (`MeetingDefaults`), and manage Team HTTP/SSE MCP servers.
  - `frontend/src/pages/PersonalSettingsPage.tsx` *(new)* — `/settings` route for any authenticated user to configure Personal Settings (`MeetingDefaults`) and manage Personal HTTP/SSE MCP servers.
  - `frontend/src/pages/LandingPage.tsx` — Create Personal Meeting vs. Create Team Meeting (for `owner`/`admin`), pre-filled from respective settings.
  - `frontend/src/pages/JoinPage.tsx` — Pre-call personal tool selector for Personal Meetings (for the meeting creator from their personal tools), role/settings awareness, and in-call handlers for `room:role-changed`, `room:settings-updated`, `room:muted-by-host`, `room:kicked`, and `room:ended`.
  - `frontend/src/pages/SessionsPage.tsx`, `frontend/src/components/ControlDock.tsx`, `frontend/src/components/CallWorkspacePanel.tsx` — mirror global and room permissions in UI controls.

---

## 3. Role & Permission Taxonomy & Tool Isolation Rules

### 3.1 Application-Wide (Global) Roles

| Role | Persistence | How Assigned | Description & Responsibilities |
| :--- | :--- | :--- | :--- |
| **`admin`** | Persisted (`UserStore`) | Email listed in `ADMIN_EMAILS` on OAuth login, or promoted by another `admin` | Full system administrator. Can manage all users and global roles, create/delete teams and assign team `owner`s, view/edit any team's MCPs/settings/members, create/join any Team or Personal Meeting, and read/delete any call session. |
| **`owner`** | Persisted (`UserStore`) | Assigned as the owner of a specific team by `admin` (via `/api/admin/teams`) | Team administrator for their assigned `teamId`. Full CRUD over their team's members (`name`, `number`, `email`, `teamName`), full CRUD over their team's remote MCP servers & team `MeetingDefaults`, can create and host Team Meetings for their team, can create and host Personal Meetings (using only their personal tools/settings), and can view/delete team sessions and their own personal sessions. |
| **`member`** | Persisted (`UserStore`) | Default role for OAuth2 users; auto-linked to a team if their email matches a pre-provisioned `TeamMemberRecord` | Standard user. If linked to a team, can join Team Meetings for that team (experiencing team MCPs/settings through the AI agent without viewing or editing team MCP configs). Can configure their own Personal Settings and Personal MCP servers, create/host Personal Meetings, select personal tools on the pre-call page, view/delete their own personal sessions, and view team sessions they participated in. |
| **`guest`** | Ephemeral (not in `UserStore`) | Unauthenticated visitor when `ALLOW_GUEST_JOIN=true` (or `AUTH_ENABLED=false`) | Allowed **only** to join Personal Meetings via invite link. Explicitly blocked from Team Meetings, Settings, MCP configs, and Session history. |

### 3.2 Room-Scoped Roles (Per Active Room)

| Role | How Assigned | Description |
| :--- | :--- | :--- |
| **`host`** | Room creator (`ownerUserId` match or valid `hostToken`), or first eligible joiner in ad-hoc rooms; auto-transferred on departure | Room leader with full in-call moderation, role assignment (`room:set-role`, `room:transfer-host`), room settings control, AI control, and ability to end the meeting for all. |
| **`moderator`** | Promoted from `participant`/`viewer` by `host` via `room:set-role` | Co-host who can mute peers, mute all, stop screen shares, kick/ban non-host peers, control the AI agent, and dismiss workspace artifacts. Cannot assign roles, change room settings, target `host`, or end the meeting. |
| **`participant`** | Default role for non-host joiners (unless room `defaultJoinRole` is `'viewer'`) | Active attendee who can consume all streams and publish mic/webcam (plus screen share when `allowParticipantScreenShare` is enabled). AI control and artifact dismissal require `allowParticipantAiControl`. |
| **`viewer`** | Assigned by `host` via `room:set-role` or when room `defaultJoinRole === 'viewer'` | Read-only observer who can consume audio, video, transcripts, and artifacts, but is blocked server-side from publishing media (`producer:create`), sending AI video frames, controlling the AI, or dismissing artifacts. |

### 3.3 Permission Matrix

#### Global Permissions
| Permission | `admin` | `owner` | `member` | `guest` |
| :--- | :---: | :---: | :---: | :---: |
| `admin:manage_users` / `admin:manage_teams` | Yes | No | No | No |
| `team:manage_members` | Yes (any) | Yes (own `teamId`) | No | No |
| `team:manage_tools` / `team:manage_settings` | Yes (any) | Yes (own `teamId`) | No | No |
| `rooms:create_team` | Yes (any) | Yes (own `teamId`) | No | No |
| `rooms:join_team` | Yes (any) | Yes (own `teamId`) | Yes (own `teamId` only) | No |
| `personal:manage_tools` / `personal:manage_settings` | Yes | Yes | Yes | No |
| `rooms:create_personal` | Yes | Yes | Yes | Only if `AUTH_ENABLED=false` |
| `rooms:join_personal` | Yes | Yes | Yes | If `ALLOW_GUEST_JOIN=true` or `AUTH_ENABLED=false` |
| `sessions:read_all` / `sessions:delete_any` | Yes | No | No | No |
| `sessions:read_team` / `sessions:delete_team` | Yes | Yes (own `teamId`) | Read only if participated | No |
| `sessions:read_own` / `sessions:delete_own` | Yes | Yes | Yes | No |

#### Room-Scoped Permissions
| Permission | `host` | `moderator` | `participant` | `viewer` |
| :--- | :---: | :---: | :---: | :---: |
| `media:consume` | Yes | Yes | Yes | Yes |
| `media:publish_audio` / `media:publish_video` | Yes | Yes | Yes | No |
| `media:publish_screen` | Yes | Yes | If `settings.allowParticipantScreenShare` | No |
| `ai:video_frame` | Yes | Yes | Yes | No |
| `ai:invite` / `ai:remove` / `ai:configure` | Yes | Yes | If `settings.allowParticipantAiControl` | No |
| `artifacts:dismiss` | Yes | Yes | If `settings.allowParticipantAiControl` | No |
| `room:mute_peer` / `room:mute_all` / `room:stop_share` / `room:kick` | Yes | Yes (non-host) | No | No |
| `room:assign_role` / `room:transfer_host` / `room:manage_settings` / `room:end` | Yes | No | No | No |

### 3.4 Strict MCP & Tool Access Control Rules
1. **Zero Team-to-Personal Leakage:** Personal Meetings (`meetingType === 'personal'`) ONLY accept and bind `McpToolConfigRecord` entries where `scope === 'personal' && ownerId === creator.userId`. Passing a `team`-scoped `configId` (even by a team `member` or `owner`) MUST fail with `403 FORBIDDEN`.
2. **Owner-Only Team Tool Exposure:** Team MCP configurations (`/api/teams/:teamId/tools*`) are readable, writable, and selectable ONLY by the `owner` of that `teamId` and `admin`. Team `member`s receive `403 FORBIDDEN` on those endpoints and never see team MCP URLs, headers, or config lists in the UI.
3. **Team Meetings Bind Team Tools Only:** Team Meetings (`meetingType === 'team'`) bind enabled `scope === 'team' && ownerId === room.teamId` MCP servers and team `enabledBuiltInTools` automatically. Personal tools are never bound to a Team Meeting.
4. **Per-Room Scoped `ToolRegistry`:** Each active room constructs an isolated `ScopedToolRegistry` containing only the authorized built-in tools and that room's connected MCP modules. Gemini Live only receives `FunctionDeclaration`s from that room's scoped view, and `executeTool()` rejects any tool name outside that room's allowlist.

---

## 4. Database-Ready Store Interfaces & Data Contracts

All six stores MUST obey the following **database-migration invariants** so future `Postgres*Store` or `Redis*Store` implementations drop in with zero caller changes:
- **100% `async` methods** returning `Promise<T>`.
- **Plain JSON-serializable DTOs only** (no `Map`, `Set`, class instances, or closures across store boundaries).
- **Explicit IDs, normalized keys, and epoch-ms timestamps** managed consistently.
- **Store-level filtering & pagination** (`limit`, `offset`, `query`, `accessibleByUserId`, `teamId`, `scope`, `ownerId`) instead of loading unbounded collections for caller-side filtering.
- **Typed store errors** (`StoreError` / `SessionStoreError`) with stable error codes (`USER_NOT_FOUND`, `TEAM_NOT_FOUND`, `MEMBER_EMAIL_CONFLICT`, `TOOL_NOT_FOUND`, `INVALID_SESSION_ID`, etc.).

### 4.1 `UserStore` (`backend/src/auth/UserStore.ts`)
```ts
export type OAuthProvider = 'google' | 'github';
export type PersistedGlobalRole = 'admin' | 'owner' | 'member';
export type GlobalRole = PersistedGlobalRole | 'guest';

export interface UserRecord {
  userId: string;
  email: string; // normalized: trim().toLowerCase()
  displayName: string;
  avatarUrl?: string;
  globalRole: PersistedGlobalRole;
  teamId: string | null; // at most one team per user
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number;
}

export interface OAuthAccountLink {
  provider: OAuthProvider;
  providerAccountId: string;
  userId: string;
  email?: string;
  linkedAt: number;
}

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

export interface UserListFilter {
  role?: PersistedGlobalRole;
  teamId?: string;
  isActive?: boolean;
  query?: string; // case-insensitive substring on email or displayName
  limit?: number; // default 50, max 200
  offset?: number; // default 0
}

export interface UserStore {
  getById(userId: string): Promise<UserRecord | null>;
  getByEmail(email: string): Promise<UserRecord | null>;
  getByOAuthAccount(provider: OAuthProvider, providerAccountId: string): Promise<UserRecord | null>;
  upsertFromOAuth(input: UpsertOAuthUserInput): Promise<{ user: UserRecord; isNew: boolean }>;
  ensureBootstrapAdmin(email: string, now?: number): Promise<UserRecord>;
  list(filter?: UserListFilter): Promise<{ users: UserRecord[]; total: number }>;
  countActiveAdmins(): Promise<number>;
  updateGlobalRole(userId: string, role: PersistedGlobalRole, now?: number): Promise<UserRecord>;
  assignTeam(userId: string, teamId: string | null, now?: number): Promise<UserRecord>;
  setActive(userId: string, isActive: boolean, now?: number): Promise<UserRecord>;
}
```
- **Future PostgreSQL mapping:** `users` table (`user_id` PK, unique normalized `email`, `global_role`, `team_id` FK -> `teams.team_id` ON DELETE SET NULL, `is_active`, timestamps) + `oauth_accounts` table (`user_id` FK, `UNIQUE(provider, provider_account_id)`).

### 4.2 `TeamStore` (`backend/src/teams/TeamStore.ts`)
```ts
export type BuiltInToolId = 'generate_card' | 'summarize_transcript';

export interface MeetingDefaults {
  enabledBuiltInTools: BuiltInToolId[];
  aiBargeInEnabled: boolean;
  aiStandbyOnJoin: boolean;
  allowParticipantScreenShare: boolean;
  allowParticipantAiControl: boolean;
  defaultJoinRole: 'participant' | 'viewer';
  locked: boolean;
}

export interface TeamRecord {
  teamId: string;
  name: string;
  ownerUserId: string | null;
  settings: MeetingDefaults;
  createdAt: number;
  updatedAt: number;
}

export interface TeamMemberRecord {
  memberId: string;
  teamId: string;
  teamName: string;
  name: string;
  number: string;
  email: string; // normalized: trim().toLowerCase()
  userId: string | null; // populated when user logs in via OAuth2 (or already exists)
  createdAt: number;
  updatedAt: number;
}

export interface CreateTeamMemberInput {
  teamId: string;
  teamName: string;
  name: string;
  number: string;
  email: string;
  userId?: string | null;
  now: number;
}

export interface TeamMemberFilter {
  teamId: string;
  query?: string; // matches name, number, or email
  limit?: number;
  offset?: number;
}

export interface TeamStore {
  createTeam(input: { name: string; ownerUserId?: string | null; settings?: Partial<MeetingDefaults>; now: number }): Promise<TeamRecord>;
  getTeamById(teamId: string): Promise<TeamRecord | null>;
  getTeamByName(name: string): Promise<TeamRecord | null>;
  listTeams(filter?: { query?: string; limit?: number; offset?: number }): Promise<{ teams: TeamRecord[]; total: number }>;
  updateTeam(teamId: string, patch: { name?: string; ownerUserId?: string | null; settings?: Partial<MeetingDefaults>; now: number }): Promise<TeamRecord>;
  deleteTeam(teamId: string): Promise<boolean>;

  createMember(input: CreateTeamMemberInput): Promise<TeamMemberRecord>;
  getMemberById(teamId: string, memberId: string): Promise<TeamMemberRecord | null>;
  getMemberByEmail(email: string): Promise<TeamMemberRecord | null>;
  listMembers(filter: TeamMemberFilter): Promise<{ members: TeamMemberRecord[]; total: number }>;
  updateMember(
    teamId: string,
    memberId: string,
    patch: { name?: string; number?: string; email?: string; now: number },
  ): Promise<TeamMemberRecord>;
  deleteMember(teamId: string, memberId: string): Promise<boolean>;
  linkUserToMemberByEmail(email: string, userId: string, now: number): Promise<TeamMemberRecord | null>;
}
```
- **Future PostgreSQL mapping:** `teams` table (`team_id` PK, unique lower `name`, `owner_user_id` FK, `settings` JSONB) + `team_members` table (`member_id` PK, `team_id` FK ON DELETE CASCADE, `team_name`, `name`, `number`, unique normalized `email` enforcing 1 team per user, `user_id` FK ON DELETE SET NULL).

### 4.3 `ToolConfigStore` (`backend/src/tools/ToolConfigStore.ts`)
```ts
export type ToolConfigScope = 'team' | 'personal';

export interface McpToolConfigRecord {
  configId: string;
  scope: ToolConfigScope;
  ownerId: string; // teamId when scope === 'team'; userId when scope === 'personal'
  name: string;
  transport: 'http'; // remote HTTP/SSE MCP only
  url: string;
  encryptedHeaders?: string; // AES-256-GCM envelope over JSON Record<string, string>
  enabled: boolean;
  instructionsHint?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UserSettingsRecord {
  userId: string;
  settings: MeetingDefaults;
  updatedAt: number;
}

export interface ToolConfigStore {
  createToolConfig(
    input: Omit<McpToolConfigRecord, 'configId' | 'createdAt' | 'updatedAt'> & { now: number },
  ): Promise<McpToolConfigRecord>;
  getToolConfigForScope(scope: ToolConfigScope, ownerId: string, configId: string): Promise<McpToolConfigRecord | null>;
  listToolConfigsForScope(
    scope: ToolConfigScope,
    ownerId: string,
    filter?: { enabledOnly?: boolean },
  ): Promise<McpToolConfigRecord[]>;
  updateToolConfigForScope(
    scope: ToolConfigScope,
    ownerId: string,
    configId: string,
    patch: Partial<Pick<McpToolConfigRecord, 'name' | 'url' | 'encryptedHeaders' | 'enabled' | 'instructionsHint'>> & { now: number },
  ): Promise<McpToolConfigRecord>;
  deleteToolConfigForScope(scope: ToolConfigScope, ownerId: string, configId: string): Promise<boolean>;

  getUserSettings(userId: string): Promise<UserSettingsRecord | null>;
  saveUserSettings(userId: string, settings: MeetingDefaults, now: number): Promise<UserSettingsRecord>;
}
```
- **Future PostgreSQL mapping:** `mcp_tool_configs` table (`config_id` PK, `(scope, owner_id)` composite index, `name`, `transport`, `url`, `encrypted_headers`, `enabled`, `instructions_hint`) + `user_settings` table (`user_id` PK FK -> `users.user_id`, `settings` JSONB, `updated_at`).

### 4.4 `AuthSessionStore` (`backend/src/auth/AuthSessionStore.ts`)
```ts
export interface AuthSessionRecord {
  sessionId: string;
  tokenHash: string; // SHA-256 hex digest of raw cookie token; raw token is never persisted
  userId: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  userAgent?: string;
  ipAddress?: string;
}

export interface AuthSessionStore {
  create(session: AuthSessionRecord): Promise<void>;
  getByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null>;
  touch(sessionId: string, lastSeenAt: number): Promise<void>;
  revokeById(sessionId: string, revokedAt: number): Promise<boolean>;
  revokeAllForUser(userId: string, revokedAt: number): Promise<number>;
  pruneExpired(now: number): Promise<number>;
}
```
- **Future PostgreSQL/Redis mapping:** `auth_sessions` table (`session_id` PK, `UNIQUE(token_hash)`, indexed `(user_id, revoked_at)` and `expires_at`) or Redis hash keys with TTL + per-user session ID set for O(1) revocation.

### 4.5 `RoomStore` (`backend/src/mediasoup/RoomStore.ts`)
```ts
export type RoomRole = 'host' | 'moderator' | 'participant' | 'viewer';
export type MeetingType = 'team' | 'personal';

export interface StoredPeer {
  peerId: string;
  displayName: string;
  clientId?: string;
  userId?: string;
  roomRole: RoomRole;
  joinedAt: number;
}

export interface RoomMeetingConfig {
  meetingType: MeetingType;
  teamId?: string;
  ownerUserId?: string;
  selectedToolConfigIds: string[]; // validated against scope before persisting
  settings: MeetingDefaults;
}

export interface RoomBanRecord {
  key: string; // `user:${userId}` or `client:${clientId}`
  reason?: string;
  bannedByPeerId: string;
  bannedAt: number;
}

// Additions to existing RoomStore interface:
export interface RoomStore {
  // ...existing peer, producer, aiState, and bargeIn methods...
  updatePeerRole(peerId: string, roomRole: RoomRole): Promise<StoredPeer | undefined>;
  getHostPeerId(): Promise<string | null>;
  setHostPeerId(peerId: string | null): Promise<void>;
  getMeetingConfig(): Promise<RoomMeetingConfig>;
  setMeetingConfig(config: RoomMeetingConfig): Promise<void>;
  updateSettings(patch: Partial<MeetingDefaults>): Promise<MeetingDefaults>;
  addBan(ban: RoomBanRecord): Promise<void>;
  isBanned(keys: string[]): Promise<boolean>;
  removeBan(key: string): Promise<boolean>;
  listBans(): Promise<RoomBanRecord[]>;
}
```
- **Future Redis mapping:** Per-room Redis hashes/sets (`room:{id}:peers`, `room:{id}:config`, `room:{id}:bans`, `room:{id}:host`) using plain JSON payloads.

### 4.6 `SessionStore` (`backend/src/sessions/SessionStore.ts` & `types.ts`)
```ts
// CallSession & CallSessionSummary additions in backend/src/sessions/types.ts:
export interface CallSession {
  // ...existing fields...
  meetingType: 'team' | 'personal';
  teamId?: string;
  ownerUserId?: string;
  participantUserIds: string[];
}

export interface CallSessionSummary {
  // ...existing fields...
  meetingType: 'team' | 'personal';
  teamId?: string;
  ownerUserId?: string;
  participantUserIds: string[];
}

export interface SessionListFilter {
  roomId?: string;
  teamId?: string;
  accessibleByUserId?: string; // matches ownerUserId === id || participantUserIds.includes(id)
  limit?: number;
  offset?: number;
}

export interface SessionStore {
  save(session: CallSession): Promise<void>;
  get(sessionId: string): Promise<CallSession | null>;
  list(filter?: SessionListFilter): Promise<CallSessionSummary[]>;
  delete(sessionId: string): Promise<boolean>;
}
```
- **Future PostgreSQL mapping:** `SessionListFilter` translates directly to SQL `WHERE` clauses (`owner_user_id = $1 OR team_id = $2 OR EXISTS (...)`) with `ORDER BY started_at DESC LIMIT $3 OFFSET $4`. `FileSessionStore` defaults legacy JSON files missing `meetingType` / `participantUserIds` to `'personal'` and `[]`.

---

## 5. Environment, HTTP & Socket.IO Contracts

### 5.1 Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `AUTH_ENABLED` | `boolean` | `false` | When `true`, `SESSION_SECRET` (>= 32 chars) is required at startup |
| `SESSION_SECRET` | `string \| undefined` | `undefined` | Required if `AUTH_ENABLED=true`; used to HMAC-sign OAuth state cookies and derive AES-256-GCM key for MCP header encryption |
| `ALLOW_GUEST_JOIN` | `boolean` | `true` | Applies to **Personal Meetings only**; Team Meetings always require an authenticated team member |
| `APP_PUBLIC_URL` | `string` | `'http://localhost:5173'` | Base URL for OAuth callback redirects |
| `SESSION_TTL_MS` | `number` | `604800000` (7d) | Integer `60000..2592000000` |
| `ADMIN_EMAILS` | `string[] \| undefined` | `undefined` | Comma-separated emails automatically granted `admin` global role on OAuth login |
| `USER_DATA_DIR` | `string` | `'./data/users'` | Directory for `FileUserStore` |
| `TEAM_DATA_DIR` | `string` | `'./data/teams'` | Directory for `FileTeamStore` |
| `TOOL_CONFIG_DATA_DIR` | `string` | `'./data/tool-configs'` | Directory for `FileToolConfigStore` |
| `AUTH_SESSION_DATA_DIR` | `string` | `'./data/auth-sessions'` | Directory for `FileAuthSessionStore` |
| `OAUTH_GOOGLE_CLIENT_ID` / `_SECRET` | `string \| undefined` | `undefined` | Enables Google OAuth2 when both are set |
| `OAUTH_GITHUB_CLIENT_ID` / `_SECRET` | `string \| undefined` | `undefined` | Enables GitHub OAuth2 when both are set |

### 5.2 HTTP Endpoints
- **Auth Endpoints:**
  - `GET /api/auth/providers` -> `200 { authEnabled: boolean, allowGuestJoin: boolean, providers: OAuthProvider[] }`
  - `GET /api/auth/login/:provider` -> sets HMAC-signed `HttpOnly; SameSite=Lax` cookie (`aether_oauth_state`, 10 min TTL) containing `{ state, codeVerifier }`, returns `302` redirect to provider authorization URL.
  - `GET /api/auth/callback/:provider` -> validates `state`, exchanges `code` + `code_verifier`, fetches verified profile (+ `/user/emails` for GitHub private emails), calls `AuthService.completeOAuthLogin(...)` (which links any matching pre-provisioned `TeamMemberRecord` by email), creates `AuthSessionStore` record, sets `aether_sid` cookie (`HttpOnly; SameSite=Lax; Path=/`; `Secure` when `https://`), redirects `302` to `APP_PUBLIC_URL`.
  - `GET /api/auth/me` -> `200 { user: UserRecord | null, globalRole: GlobalRole, team: { teamId: string; name: string } | null, permissions: GlobalPermission[] }`
  - `POST /api/auth/logout` -> revokes current session in `AuthSessionStore`, clears `aether_sid`, returns `200 { ok: true }`.
- **Admin Endpoints (`admin` global role required; `401` / `403`):**
  - `GET /api/admin/users?role=&teamId=&isActive=&q=&limit=&offset=` -> `{ users, total }`
  - `PATCH /api/admin/users/:userId/role` (`{ globalRole: 'admin' | 'owner' | 'member' }`) -> `{ user }` (`409 LAST_ADMIN_PROTECTED` if demoting final active admin)
  - `PATCH /api/admin/users/:userId/status` (`{ isActive: boolean }`) -> `{ user }` (revokes all auth sessions & disconnects active sockets on deactivation; `409 LAST_ADMIN_PROTECTED` if final active admin)
  - `GET /api/admin/teams`, `POST /api/admin/teams` (`{ name, ownerUserId? }`), `PATCH /api/admin/teams/:teamId` (`{ name?, ownerUserId? }`), `DELETE /api/admin/teams/:teamId`. Assigning `ownerUserId` promotes that user's `globalRole` to `'owner'` and sets `user.teamId = teamId` (demoting previous owner to `'member'` unless `'admin'`).
- **Team Owner Endpoints (`owner` of `:teamId` or `admin` required; `member` and non-team users receive `403 FORBIDDEN`):**
  - `GET /api/teams/:teamId` -> `{ team: TeamRecord }`
  - `GET /api/teams/:teamId/settings` & `PATCH /api/teams/:teamId/settings` -> `{ settings: MeetingDefaults }`
  - `GET /api/teams/:teamId/members?q=&limit=&offset=` -> `{ members: TeamMemberRecord[], total: number }`
  - `POST /api/teams/:teamId/members` (`{ name, number, email }`) -> `201 { member: TeamMemberRecord }` (auto-links if a `UserRecord` with that `email` already exists; rejects `409 MEMBER_EMAIL_CONFLICT` if email belongs to another team)
  - `PATCH /api/teams/:teamId/members/:memberId` (`{ name?, number?, email? }`) -> `{ member: TeamMemberRecord }`
  - `DELETE /api/teams/:teamId/members/:memberId` -> `{ deleted: true }` (clears `user.teamId = null` if linked)
  - `GET /api/teams/:teamId/tools` -> `{ tools: MaskedMcpToolConfig[] }` (headers masked to key names only; never returned to `member`)
  - `POST /api/teams/:teamId/tools` (`{ name, url, headers?, enabled?, instructionsHint? }`), `PATCH /api/teams/:teamId/tools/:configId`, `DELETE /api/teams/:teamId/tools/:configId`.
- **Personal Account Settings & Tools Endpoints (authenticated user scoped to `req.actor.userId`):**
  - `GET /api/me/settings` & `PATCH /api/me/settings` -> `{ settings: MeetingDefaults }`
  - `GET /api/me/tools` -> `{ tools: MaskedMcpToolConfig[] }` (returns ONLY `scope === 'personal' && ownerId === req.actor.userId`)
  - `POST /api/me/tools`, `PATCH /api/me/tools/:configId`, `DELETE /api/me/tools/:configId`.
- **Room & Pre-Call Endpoints:**
  - `POST /api/rooms` (`{ meetingType?: 'team' | 'personal', teamId?, selectedToolConfigIds?, settingsOverride? }`):
    - If `meetingType === 'team'`: requires `rooms:create_team` (`owner` of `teamId` or `admin`); ignores/rejects any personal `selectedToolConfigIds`; loads team `MeetingDefaults` and enabled team MCP tools.
    - If `meetingType === 'personal'` (default): requires `rooms:create_personal`; validates every ID in `selectedToolConfigIds` belongs to `scope === 'personal' && ownerId === actor.userId` (rejects `403 FORBIDDEN` on any team/foreign tool ID); merges personal `MeetingDefaults`.
    - Returns `201 { roomId, hostToken, meetingType, teamId, settings, selectedToolConfigIds }`.
  - `PATCH /api/rooms/:roomId/precall-tools` (`{ selectedToolConfigIds: string[] }`):
    - Callable by the Personal Meeting creator (`ownerUserId === actor.userId`) before the AI agent starts; strictly validates `scope === 'personal' && ownerId === actor.userId` (`403 FORBIDDEN` otherwise) and updates the room's scoped tools.
  - `GET /api/rooms/:roomId/status` -> adds `{ meetingType, teamId, locked }` (never leaks MCP configs/URLs).
- **Session History Endpoints (`/api/sessions*`):**
  - `GET /api/sessions`: `admin` sees all; `owner` sees `teamId === user.teamId` + own personal sessions; `member` sees sessions where `ownerUserId === user.userId` or `participantUserIds.includes(user.userId)`.
  - `GET / DELETE /api/sessions/:sessionId`: `admin` allowed on all; `owner` allowed on own team's sessions (GET/DELETE) and own personal sessions; `member` allowed to `GET` sessions they participated in and `DELETE` only sessions where `ownerUserId === user.userId`. `guest` receives `401 AUTH_REQUIRED`.

### 5.3 Socket.IO Handshake & Events
- **Handshake (`io.use`):** Reads `aether_sid` cookie, validates via `AuthSessionStore` + `UserStore`, attaches `socket.data.actor`. Rejects deactivated accounts (`ACCOUNT_DISABLED`). Allows unauthenticated sockets as `guest` only if `ALLOW_GUEST_JOIN=true || !AUTH_ENABLED`.
- **`room:join` (`{ roomId, displayName, clientId?, hostToken? }`):**
  - If `meetingConfig.meetingType === 'team'`: rejects `guest` with `AUTH_REQUIRED` and rejects non-team users (`actor.teamId !== meetingConfig.teamId && actor.globalRole !== 'admin'`) with `TEAM_MEMBERSHIP_REQUIRED`.
  - Enforces `RoomStore.isBanned(...)` (`BANNED_FROM_ROOM`) and `settings.locked` (`ROOM_LOCKED` except host/reconnect).
  - Assigns `roomRole` (`host` for matching `hostToken`/`ownerUserId` or first ad-hoc joiner; else `settings.defaultJoinRole`).
  - Records `actor.userId` on `CallSession.participantUserIds` (and `ownerUserId` on creation).
  - Ack returns `{ ..., roomRole, permissions, hostPeerId, meetingType, teamId, settings }`.
- **RBAC-Guarded & Moderation Events:**
  - `producer:create`, `ai:invite`, `ai:remove`, `ai:set-standby`, `ai:set-barge-in`, `session:dismiss-artifact`, `ai:videoFrame` — checked against `hasRoomPermission(peer.roomRole, ..., settings)`.
  - `room:set-role` (`{ targetPeerId, roomRole: 'moderator' | 'participant' | 'viewer' }`), `room:transfer-host` (`{ targetPeerId }`), `room:update-settings` (`Partial<MeetingDefaults>`), `room:end` (`{}`) — `host` only.
  - `room:mute-peer` (`{ targetPeerId }`), `room:mute-all`, `room:stop-share` (`{ targetPeerId }`), `room:kick` (`{ targetPeerId, ban?: boolean }`) — `host` or `moderator` (cannot target `host`).

---

## 6. Behavioural Requirements

- **REQ-1 (Auth & Storage Config Validation):** `loadConfig()` validates `AUTH_ENABLED`, requires `SESSION_SECRET` (>= 32 chars) when enabled, validates paired Google/GitHub OAuth credentials, parses `ADMIN_EMAILS`, and resolves `USER_DATA_DIR`, `TEAM_DATA_DIR`, `TOOL_CONFIG_DATA_DIR`, and `AUTH_SESSION_DATA_DIR`.
- **REQ-2 (Centralized RBAC Policy Engine):** `rbac.ts` implements pure `hasGlobalPermission()`, `hasRoomPermission()`, `getEffectiveGlobalPermissions()`, and `getEffectiveRoomPermissions()` across `admin`/`owner`/`member`/`guest` and `host`/`moderator`/`participant`/`viewer`.
- **REQ-3 (Database-Ready `UserStore` & `FileUserStore`):** `FileUserStore` implements `UserStore` with serialized queues, atomic temp-file writes, normalized emails, `(provider, providerAccountId)` linking, `teamId` assignment, pagination/filtering, and `countActiveAdmins()`.
- **REQ-4 (Database-Ready `TeamStore` & `FileTeamStore`):** `FileTeamStore` implements `TeamStore` with Team CRUD (`TeamRecord`) and simple Team Member CRUD (`TeamMemberRecord`: `memberId`, `teamId`, `teamName`, `name`, `number`, `email`, `userId`), enforcing 1 team per email (`MEMBER_EMAIL_CONFLICT`) and OAuth email auto-linking.
- **REQ-5 (Database-Ready `ToolConfigStore` & `FileToolConfigStore`):** `FileToolConfigStore` stores scoped remote HTTP/SSE MCP configurations (`team` vs `personal`), encrypts custom headers at rest (AES-256-GCM), validates HTTP(S) URLs against SSRF targets (loopback/link-local/metadata IPs), and persists per-user `UserSettingsRecord`.
- **REQ-6 (Database-Ready `AuthSessionStore` & `FileAuthSessionStore`):** `FileAuthSessionStore` persists SHA-256 token hashes only, enforces TTLs, and supports `revokeById`, `revokeAllForUser`, and `pruneExpired`.
- **REQ-7 (OAuth2 Authorization Code + PKCE Flow & Team Linking):** `OAuthService` + `AuthService` implement `/api/auth/providers`, `/login/:provider`, `/callback/:provider`, `/me`, and `/logout`, setting `HttpOnly` session cookies and auto-linking pre-provisioned `TeamMemberRecord`s by email (leaving unprovisioned users as standalone `member`s).
- **REQ-8 (Admin Users & Teams API):** `/api/admin/users*` and `/api/admin/teams*` enforce `admin` role, prevent demoting/deactivating the last active admin (`LAST_ADMIN_PROTECTED`), sync `owner` role when assigning team ownership, and revoke sessions + disconnect sockets upon user deactivation.
- **REQ-9 (Team Owner & Personal Settings APIs):** `/api/teams/:teamId/{settings,members,tools}*` enforce `owner` of `:teamId` (or `admin`) and reject `member`s with `403 FORBIDDEN`; `/api/me/{settings,tools}*` scope strictly to `req.actor.userId`.
- **REQ-10 (Per-Room Scoped `ToolRegistry` & Isolated MCP Execution):** `RoomRegistry` + `ToolRegistry` + `McpClientManager` bind only authorized tools per room (`team` tools for Team Meetings; creator-selected `personal` tools for Personal Meetings), preventing team tools from appearing in or executing inside personal meetings.
- **REQ-11 (Room Creation, Pre-Call Tool Selection & Socket.IO Join Guards):** `POST /api/rooms` and `PATCH /api/rooms/:roomId/precall-tools` validate tool ownership/scope; `io.use` authenticates sockets; `room:join` enforces team membership and bans guests on Team Meetings (`TEAM_MEMBERSHIP_REQUIRED` / `AUTH_REQUIRED`).
- **REQ-12 (Server-Enforced In-Room RBAC):** Media publishing, AI controls, artifact dismissal, and moderation Socket.IO handlers enforce `RoomRole` permissions server-side and auto-transfer `host` on disconnect.
- **REQ-13 (Database-Ready `SessionStore` ACLs):** `CallSession` records `meetingType`, `teamId`, `ownerUserId`, and `participantUserIds`; `/api/sessions*` filters and guards access via `SessionStore.list(filter)` according to `admin` / `owner` / `member` rules.
- **REQ-14 (Frontend Auth, Admin, Team, Personal & Pre-Call UX + Backward Compatibility):** `AuthContext`, `Header`, `AdminPage`, `TeamSettingsPage`, `PersonalSettingsPage`, `LandingPage`, `JoinPage` (pre-call personal tool selector + moderation controls), and `SessionsPage` implement the full UX while keeping `AUTH_ENABLED=false` 100% backward-compatible.

---

## 7. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| :--- | :--- |
| User attempts to attach a Team MCP `configId` to a Personal Meeting via `POST /api/rooms` or `PATCH /api/rooms/:roomId/precall-tools` | Backend checks `scope === 'personal' && ownerId === actor.userId`, rejects with `403 FORBIDDEN`, and logs a security audit warning. |
| Team `member` calls `GET /api/teams/:teamId/tools` or `PATCH /api/teams/:teamId/settings` | Backend rejects with `403 FORBIDDEN`; team MCP URLs/headers are never returned to members. |
| Guest or member of Team B tries to join a Team A meeting via `/room/:roomId` | Socket `room:join` rejects guest with `AUTH_REQUIRED` and Team B member with `TEAM_MEMBERSHIP_REQUIRED`. |
| Owner adds a team member whose email already exists in `UserStore` | `TeamStore.createMember` + `UserStore.assignTeam` immediately link the existing user's `teamId` and populate `member.userId`. |
| Owner adds an email already belonging to another team | `TeamStore.createMember` / `updateMember` rejects with `409 MEMBER_EMAIL_CONFLICT` (one team per user invariant). |
| Owner removes a team member who is currently inside an active Team Meeting | `user.teamId` is cleared to `null`; active socket in that team's room is disconnected with `TEAM_MEMBERSHIP_REVOKED`. |
| Admin tries to demote or deactivate the only active `admin` | Backend checks `UserStore.countActiveAdmins() <= 1` and rejects with `409 LAST_ADMIN_PROTECTED`. |
| Deactivated user sends HTTP request or Socket.IO event | `AuthService` revokes all sessions on deactivation and disconnects sockets; requests fail with `401 ACCOUNT_DISABLED`. |
| `host` disconnects mid-call | If other peers remain, `RoomRegistry` promotes the earliest-joined `moderator` (else `participant`, else `viewer`) to `host` and emits `room:host-changed`. |
| `AUTH_ENABLED=false` (local dev & existing unit tests) | Auth endpoints report `{ authEnabled: false }`, ad-hoc rooms behave identically to baseline, and all existing tests stay green. |

---

## 8. Acceptance Criteria

1. All 6 store interfaces (`UserStore`, `TeamStore`, `ToolConfigStore`, `AuthSessionStore`, `RoomStore`, `SessionStore`) use exclusively `async` methods, plain JSON DTOs, and store-level filtering/pagination ready for PostgreSQL/Redis adapters.
2. OAuth2 PKCE login links pre-provisioned team members by email (`{ name, number, email, teamName }`), assigns standalone `member` to unprovisioned users, and persists hashed `HttpOnly` sessions.
3. Team MCP servers and team settings are strictly isolated: `member`s cannot view/edit team MCPs, team tools never appear in personal meetings, and each room's `ToolRegistry` enforces its allowlist at runtime.
4. Every global role (`admin`, `owner`, `member`, `guest`) and room role (`host`, `moderator`, `participant`, `viewer`) is verified server-side with positive and negative (`401`/`403`/`FORBIDDEN`) tests.
5. `AdminPage`, `TeamSettingsPage`, `PersonalSettingsPage`, and `JoinPage` pre-call tool selector + in-call role UI pass frontend tests, and `npm test`, `npm run typecheck`, and `npm run lint` pass in both `backend/` and `frontend/`.
