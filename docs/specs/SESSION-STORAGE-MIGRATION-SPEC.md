# Session Storage Migration Specification — Hybrid PostgreSQL + Object Storage

**Status:** Draft (Pending Approval)  
**Scope:** Backend Persistence (`SessionStore`, `ObjectStorage`, PostgreSQL Metadata Index, Migration CLI)  
**Related Specs:**
- [OAUTH2-RBAC-SPEC.md](./OAUTH2-RBAC-SPEC.md) (RBAC ownership, team ACLs, `accessibleByUserId` / `ownerTeamId` filtering, pluggable store pattern)
- [PERSISTENCE-SCHEDULING-NOTES-SPEC.md](./PERSISTENCE-SCHEDULING-NOTES-SPEC.md) (Earlier draft proposing full relational storage for transcripts/artifacts in PostgreSQL; this spec supersedes its session payload placement by offloading bulk payloads to Object Storage)

---

## 1. Goal & Scope

### 1.1 Problem Statement
Currently, past call sessions are persisted as monolithic JSON files under `backend/data/sessions/<sessionId>.json` via `FileSessionStore` (`backend/src/sessions/FileSessionStore.ts`). As usage grows, flat-file JSON storage causes four operational bottlenecks:
1. **O(N) list scans & file-descriptor overhead:** `SessionStore.list(filter)` reads and JSON-parses every `.json` file on disk (including full `transcript` arrays and `artifacts[].rawData`) just to filter by ACL and return lightweight `CallSessionSummary` records.
2. **No horizontal scalability / ephemeral disk risk:** Multi-instance deployments or container restarts cannot share local disk files safely.
3. **Database bloat if stored raw in SQL:** Storing full multi-thousand-line transcripts and rich tool `rawData` payloads directly in PostgreSQL JSONB/text rows inflates WAL volume, vacuum cost, and query I/O—problems this architecture avoids by separating hot query metadata from cold bulk payloads.
4. **No streaming or tiered lifecycle management:** S3/GCS lifecycle rules (e.g., Standard → IA/Glacier expiration after N days) cannot be applied to local JSON files.

### 1.2 Goal
Implement a **Hybrid PostgreSQL + Object Storage** backend (`HybridSessionStore`) conforming to the existing [`SessionStore`](../../backend/src/sessions/SessionStore.ts) interface so `SessionManager`, REST routes, and RBAC ACL filtering require **zero API changes**, while enabling:
- **PostgreSQL** for ACID metadata indexing, ACL filtering (`accessibleByUserId`, `ownerTeamId`, `roomId`, `teamId`), pagination, and lifecycle status tracking (`active` | `finalizing` | `ended`).
- **Object Storage (S3 / MinIO / GCS / Local FS adapter)** for compressed JSON session payloads (`transcript`, `artifacts` including `rawData`/`markdown`).
- **Coexistence & zero-downtime migration:** Keep `FileSessionStore` for local/zero-config development (`SESSION_STORE_BACKEND=file`), selectable via environment configuration, plus an idempotent CLI to migrate existing `backend/data/sessions/*.json` files.

### 1.3 Non-Goals (Out of Scope for V1)
- Modifying frontend `SessionsPage` or `/api/sessions` REST response schemas.
- Full-text search across transcript contents (can be added later via Postgres `tsvector` or an external search index over object storage payloads).
- Migrating non-session stores (`UserStore`, `TeamStore`, `ToolConfigStore`, `AuthSessionStore`) in the same PR—though the shared PostgreSQL pool/module (`backend/src/db/`) defined here is designed so those stores can implement PostgreSQL adapters cleanly in a follow-up phase.
- Real-time append-only streaming to S3 on every transcript line (active sessions continue buffering in memory + periodic local/object checkpoints, finalizing cleanly on call end).

---

## 2. High-Level Architecture

```
                         ┌───────────────────────────┐
                         │      SessionManager       │
                         │  (unchanged public API)   │
                         └─────────────┬─────────────┘
                                       │ SessionStore interface
                         ┌─────────────▼─────────────┐
                         │    HybridSessionStore     │
                         └──────┬─────────────┬──────┘
                                │             │
        Hot metadata, ACLs,     │             │  Gzipped full CallSession payload
        pagination & pointers   │             │  (transcript + artifacts + checksum)
                                ▼             ▼
               ┌────────────────────┐     ┌───────────────────────────────┐
               │     PostgreSQL     │     │     ObjectStorage Adapter     │
               │                    │     │  (S3 / MinIO / GCS / Local)   │
               │ • call_sessions    │     │  Key: sessions/{scope}/       │
               │ • call_session_    │     │       {sessionId}/payload.    │
               │   participants     │     │       json.gz                 │
               └────────────────────┘     └───────────────────────────────┘
```

### Design Rationale (Why Hybrid vs. Postgres-Only)
- `SessionStore.list()` only needs summary fields (`sessionId`, `roomId`, `status`, `startedAt`, `endedAt`, `participants`, `meetingType`, `teamId`, `ownerUserId`, `participantUserIds`, `artifactCount`, `transcriptCount`). Serving `list()` strictly from PostgreSQL makes RBAC-filtered listing an indexed `O(log N)` query with zero object-storage reads.
- `SessionStore.get(sessionId)` fetches the PostgreSQL row (verifying existence & extracting `payload_object_key` + `payload_sha256`), then fetches, decompresses (`gunzip`), and verifies the checksum of the object-storage blob.
- Writing the compressed blob **before** committing the PostgreSQL pointer/checksum ensures PostgreSQL never points to a missing object, and orphan sweep handles cleanup on failed writes or deletes.

---

## 3. Module Touchpoints

| Module Path | Action | Responsibility |
|---|---|---|
| `backend/src/storage/ObjectStorage.ts` | Create | Provider-agnostic `ObjectStorage` interface & `StoredObjectMetadata` types |
| `backend/src/storage/LocalObjectStorage.ts` | Create | Filesystem-backed `ObjectStorage` implementation (for dev/CI parity & testing without cloud credentials) |
| `backend/src/storage/S3ObjectStorage.ts` | Create | AWS S3 & S3-compatible (MinIO, Cloudflare R2, DigitalOcean Spaces) implementation using `@aws-sdk/client-s3` |
| `backend/src/storage/GcsObjectStorage.ts` | Create | Google Cloud Storage implementation using `@google-cloud/storage` |
| `backend/src/db/pool.ts` | Create | PostgreSQL connection pool lifecycle (`pg` / Drizzle), health check (`SELECT 1`), and graceful shutdown |
| `backend/src/db/schema.ts` | Create | PostgreSQL DDL / Drizzle schema (`call_sessions`, `call_session_participants`) + migration runner |
| `backend/src/sessions/SessionStore.ts` | Update (additive/compatible) | Preserve `SessionStore` & `SessionListFilter`; optionally add `close?(): Promise<void>` and `healthCheck?(): Promise<boolean>` |
| `backend/src/sessions/HybridSessionStore.ts` | Create | Implements `SessionStore` combining PostgreSQL + `ObjectStorage` |
| `backend/src/config/env.ts` | Update | Add `SESSION_STORE_BACKEND`, `DATABASE_URL`, `OBJECT_STORAGE_*` configuration validation |
| `backend/src/index.ts` | Update | Wire `FileSessionStore` vs `HybridSessionStore` factory and graceful DB pool drain on SIGTERM/SIGINT |
| `backend/scripts/migrate-sessions.ts` | Create | Idempotent CLI tool to migrate `backend/data/sessions/*.json` into PostgreSQL + Object Storage |

---

## 4. Interfaces & Data Contracts

### 4.1 `ObjectStorage` Interface (`backend/src/storage/ObjectStorage.ts`)

```ts
export interface PutObjectOptions {
  contentType: string;
  contentEncoding?: 'gzip' | 'identity';
  metadata?: Record<string, string>;
}

export interface StoredObject {
  body: Buffer;
  contentType: string;
  contentEncoding?: string;
  etag?: string;
  sizeBytes: number;
}

export interface ObjectStorage {
  putObject(key: string, body: Buffer, options: PutObjectOptions): Promise<{ etag?: string; sizeBytes: number }>;
  getObject(key: string): Promise<StoredObject | null>;
  deleteObject(key: string): Promise<boolean>;
  headObject(key: string): Promise<{ exists: boolean; sizeBytes?: number; etag?: string }>;
  listObjects(prefix: string, maxKeys?: number): Promise<string[]>;
}
```

### 4.2 Object Key Layout
- Canonical key path:
  - Team sessions: `sessions/team/{teamId}/{sessionId}/payload.json.gz`
  - Personal / unauthenticated sessions: `sessions/personal/{ownerUserId || 'anonymous'}/{sessionId}/payload.json.gz`
- Payload schema stored inside `payload.json.gz`:
  - Versioned wrapper to support future schema evolution:
    ```json
    {
      "schemaVersion": 1,
      "session": { /* exact CallSession object */ }
    }
    ```
- Compression & Integrity:
  - Serialized with UTF-8 JSON and compressed via `zlib.gzipSync` (or async `zlib.gzip`).
  - SHA-256 hex digest computed over the **uncompressed canonical JSON bytes** (or compressed bytes—Spec standardizes on **uncompressed UTF-8 JSON bytes** so re-compression differences never invalidate checksums).

### 4.3 PostgreSQL Schema (`backend/src/db/schema.ts`)

```sql
CREATE TABLE IF NOT EXISTS call_sessions (
  session_id             TEXT PRIMARY KEY,
  room_id                TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('active', 'finalizing', 'ended')),
  started_at             BIGINT NOT NULL,
  ended_at               BIGINT NULL,
  meeting_type           TEXT NULL CHECK (meeting_type IN ('team', 'personal')),
  team_id                TEXT NULL,
  owner_user_id          TEXT NULL,
  participants_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  participant_count      INTEGER NOT NULL DEFAULT 0,
  artifact_count         INTEGER NOT NULL DEFAULT 0,
  transcript_count       INTEGER NOT NULL DEFAULT 0,
  payload_object_key     TEXT NOT NULL,
  payload_sha256         TEXT NOT NULL,
  payload_size_bytes     INTEGER NOT NULL,
  schema_version         INTEGER NOT NULL DEFAULT 1,
  deleted_at             TIMESTAMPTZ NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fast RBAC-filtered listing without reading Object Storage
CREATE TABLE IF NOT EXISTS call_session_participants (
  session_id             TEXT NOT NULL REFERENCES call_sessions(session_id) ON DELETE CASCADE,
  user_id                TEXT NOT NULL,
  PRIMARY KEY (session_id, user_id)
);

-- Indexes for SessionStore.list(filter)
CREATE INDEX IF NOT EXISTS idx_call_sessions_started_at
  ON call_sessions (started_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_room_started
  ON call_sessions (room_id, started_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_team_started
  ON call_sessions (team_id, started_at DESC)
  WHERE deleted_at IS NULL AND team_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_owner_started
  ON call_sessions (owner_user_id, started_at DESC)
  WHERE deleted_at IS NULL AND owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_call_session_participants_user
  ON call_session_participants (user_id, session_id);
```

### 4.4 Environment Configuration (`backend/src/config/env.ts`)

| Variable | Default | Description |
|---|---|---|
| `SESSION_STORE_BACKEND` | `file` | `'file'` (existing `FileSessionStore`) or `'hybrid'` (`HybridSessionStore`) |
| `DATABASE_URL` | `undefined` | Required when `SESSION_STORE_BACKEND=hybrid` (Postgres connection string) |
| `DATABASE_POOL_MAX` | `10` | Max concurrent PostgreSQL client connections |
| `OBJECT_STORAGE_PROVIDER` | `local` | `'local'` \| `'s3'` \| `'gcs'` (required when `hybrid`) |
| `OBJECT_STORAGE_BUCKET` | `undefined` | Bucket name for `s3` or `gcs` |
| `OBJECT_STORAGE_PREFIX` | `""` | Optional key prefix (e.g., `prod/` or `staging/`) |
| `OBJECT_STORAGE_REGION` | `us-east-1` | AWS region (used by `s3`) |
| `OBJECT_STORAGE_ENDPOINT` | `undefined` | Custom S3 endpoint for MinIO / R2 / LocalStack |
| `OBJECT_STORAGE_FORCE_PATH_STYLE` | `false` | Set `true` for MinIO / LocalStack |
| `OBJECT_STORAGE_LOCAL_DIR` | `./data/object-storage` | Root directory for `LocalObjectStorage` |
| `SESSION_CHECKPOINT_INTERVAL_MS` | `30000` | Minimum interval between object-storage writes for active sessions |

*(Note: `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` or IAM Role / Workload Identity are picked up automatically by the official AWS & Google Cloud SDK credential chains.)*

---

## 5. Behavioural Requirements

- **`REQ-1` Pluggable Backend Selection & Backward Compatibility:**
  - When `SESSION_STORE_BACKEND=file` (default), `backend/src/index.ts` continues instantiating `FileSessionStore` with zero dependency on PostgreSQL or Object Storage.
  - When `SESSION_STORE_BACKEND=hybrid`, `index.ts` validates `DATABASE_URL` and `OBJECT_STORAGE_*` at startup, fails fast on missing credentials or unreachable DB/bucket if configured strictly, and wires `HybridSessionStore`.
  - All existing callers (`SessionManager`, REST API routes, unit tests) interact exclusively through `SessionStore`.

- **`REQ-2` Dual-Write Ordering & Integrity Verification (`save`):**
  - Given `CallSession`, `HybridSessionStore.save(session)`:
    1. Wraps `{ schemaVersion: 1, session }` in JSON, computes SHA-256 (`payload_sha256`), and gzips the buffer.
    2. Uploads the gzipped object via `objectStorage.putObject(key, gzBuffer, { contentType: 'application/json', contentEncoding: 'gzip', metadata: { sessionId, sha256 } })`.
    3. Inside a single PostgreSQL transaction:
       - Upserts `call_sessions` row (updating counts, `ended_at`, `status`, `payload_object_key`, `payload_sha256`, `payload_size_bytes`, `updated_at`).
       - Syncs `call_session_participants` with `session.participantUserIds ?? []`.
  - If the PostgreSQL transaction fails after `putObject`, `save()` rejects and cleans up newly created unreferenced objects best-effort (never committing a DB row pointing to a missing object).

- **`REQ-3` Active Session Write Throttling:**
  - During an ongoing call (`status === 'active'`), `SessionManager.addTranscriptEntry` and `addArtifact` call `store.save()` frequently.
  - To avoid excessive S3/GCS `PUT` requests, `HybridSessionStore` (or `SessionManager` checkpointing) may update metadata or batch `putObject` uploads at most once per `SESSION_CHECKPOINT_INTERVAL_MS`, **always flushing immediately** when `status` transitions to `'finalizing'` or `'ended'` (and via `finalizeAllActiveSessions()` during graceful shutdown).

- **`REQ-4` High-Performance ACL-Filtered Listing (`list`):**
  - `HybridSessionStore.list(filter)` executes **strictly against PostgreSQL** (never reads Object Storage).
  - Supports all existing `SessionListFilter` predicates identically to `FileSessionStore`:
    - `roomId`: exact match `room_id = $roomId`
    - `teamId`: exact match `team_id = $teamId`
    - `accessibleByUserId` + `ownerTeamId` RBAC rule: matches rows where `owner_user_id = $userId` OR `EXISTS (SELECT 1 FROM call_session_participants p WHERE p.session_id = call_sessions.session_id AND p.user_id = $userId)` OR (`$ownerTeamId IS NOT NULL AND team_id = $ownerTeamId`)
    - Sorting & pagination: `ORDER BY started_at DESC LIMIT $limit OFFSET $offset`
  - Returns `CallSessionSummary[]` mapped directly from SQL columns (`participants_json`, `artifact_count`, `transcript_count`, etc.).

- **`REQ-5` Hydrated Fetch & Checksum Verification (`get`):**
  - `HybridSessionStore.get(sessionId)` queries `call_sessions` where `session_id = $1 AND deleted_at IS NULL`.
  - If absent, returns `null`.
  - Fetches `payload_object_key` from `ObjectStorage`, gunzips if `contentEncoding === 'gzip'`, parses JSON, verifies SHA-256 against `payload_sha256`, and returns the typed `CallSession`.
  - If checksum fails or the object is missing while DB row exists, throws a descriptive `SessionIntegrityError` (surfaced as HTTP 500 and logged with `sessionId` and `payload_object_key`).

- **`REQ-6` Safe Deletion & Orphan Cleanup (`delete`):**
  - `HybridSessionStore.delete(sessionId)` reads `payload_object_key`, deletes (or soft-marks `deleted_at`) the `call_sessions` row inside a DB transaction (cascading `call_session_participants`), then deletes the object from `ObjectStorage`.
  - Returns `true` if a row existed and was deleted, `false` if no active row existed.
  - If `objectStorage.deleteObject` fails transiently after DB delete, logs a structured warning (`orphan_object_key`) for background/cron reconciliation rather than resurrecting a deleted session.

- **`REQ-7` ObjectStorage Provider Parity:**
  - `LocalObjectStorage`, `S3ObjectStorage`, and `GcsObjectStorage` pass a shared contract test suite covering: round-trip binary/gzip `putObject` -> `getObject`, `null` on missing key (`NoSuchKey` / `404`), `headObject`, prefix `listObjects`, and idempotent `deleteObject`.

- **`REQ-8` Idempotent Migration CLI (`backend/scripts/migrate-sessions.ts`):**
  - Reads `*.json` from `SESSION_STORAGE_DIR` (skipping `.tmp-*` files).
  - Supports flags: `--dry-run`, `--verify` (re-fetches and validates checksum after upload), `--batch-size=<N>`, and `--delete-source` (disabled by default; keeps original JSON files intact unless explicitly requested).
  - Idempotency: checks if `session_id` already exists in `call_sessions` with matching `payload_sha256`; skips re-upload if identical, or updates if changed (`ON CONFLICT (session_id) DO NOTHING` / `--overwrite`).
  - Emits a structured final summary: `{ scanned, migrated, skippedExisting, verified, failed }`, exiting non-zero if `failed > 0`.

---

## 6. Edge Cases & Error Handling

1. **Corrupted or partial legacy JSON files during migration:** Skip `.tmp-*` files; if a `.json` file fails `JSON.parse` or lacks `sessionId`, log error, increment `failed`, continue migrating remaining sessions, and exit non-zero at the end.
2. **Legacy sessions missing RBAC fields (`meetingType`, `ownerUserId`, `participantUserIds`):** Preserve `null`/`[]` faithfully so existing RBAC visibility rules (e.g., admin-only visibility for unowned legacy records) remain unchanged.
3. **Database connection transient drops:** Use bounded connection pool timeouts (`connectionTimeoutMillis: 5000`) and retry-safe idempotent `list`/`get` operations.
4. **Object Storage eventual consistency / `404` vs `503`:** Only map explicit NotFound (`NoSuchKey` / HTTP 404) to `null`; propagate network/auth/permission errors (`403`, `500`, timeouts) so outages are never mistaken for missing sessions.
5. **Graceful shutdown:** `SessionManager.finalizeAllActiveSessions()` must complete before `ObjectStorage` / `pg.Pool` teardown (`pool.end()`) so active in-memory transcripts are never lost during container restarts.

---

## 7. Phased Rollout Plan

1. **Phase A — `ObjectStorage` Abstraction & Local/S3/GCS Adapters:** Build `ObjectStorage.ts`, `LocalObjectStorage.ts`, `S3ObjectStorage.ts`, `GcsObjectStorage.ts` + shared contract tests (using `LocalObjectStorage` and mocked S3/GCS clients or MinIO).
2. **Phase B — PostgreSQL Schema & Pool:** Build `backend/src/db/pool.ts`, `backend/src/db/schema.ts`, and `HybridSessionStore.ts` + integration/contract tests against `SessionStore` semantics (matching `FileSessionStore` behavior 1:1).
3. **Phase C — Wiring & Migration CLI:** Update `env.ts` + `index.ts` factory, implement `backend/scripts/migrate-sessions.ts` with `--dry-run` and `--verify` tests.
4. **Phase D (Future Follow-up) — Unify RBAC Stores:** Reuse `backend/src/db/pool.ts` to add PostgreSQL adapters for `UserStore`, `TeamStore`, `ToolConfigStore`, and `AuthSessionStore` (completing full stateless backend scaling).

---

## 8. Acceptance Criteria

- [ ] `SESSION_STORE_BACKEND=file` remains default and 100% of existing tests pass unmodified.
- [ ] `HybridSessionStore` satisfies every test case in a shared `SessionStore` behavioral contract suite (CRUD, `limit`/`offset`, `roomId`, `teamId`, `accessibleByUserId`, `ownerTeamId`, checksum verification).
- [ ] `HybridSessionStore.list()` executes zero calls to `ObjectStorage.getObject()`.
- [ ] `ObjectStorage` contract tests pass for `LocalObjectStorage`, `S3ObjectStorage`, and `GcsObjectStorage`.
- [ ] `migrate-sessions.ts --dry-run` accurately reports migration counts without mutating Postgres or Object Storage; re-running migration twice is idempotent (`skippedExisting` on run 2).
- [ ] `npm --prefix backend test`, `npm --prefix backend run typecheck`, and `npm --prefix backend run lint` all pass with zero warnings/errors.
