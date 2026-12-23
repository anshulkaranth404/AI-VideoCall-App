# Phase 4: Persistent Database, Scheduling & Post-Meeting Intelligence — Specification (`PERSISTENCE-SCHEDULING-NOTES-SPEC`)

> **Status:** Draft (Pending Approval)  
> **Milestone:** M4 — Durable Platform  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Upgrade session storage and meeting workflows from ephemeral JSON files to a durable, searchable conferencing platform with:
1. **PostgreSQL + Drizzle ORM** (`PostgresSessionStore`) implementing the existing `SessionStore` contract alongside `FileSessionStore`.
2. **Scheduled Meetings** with fixed `/room/:roomId` links, start/end timestamps, default security settings, `.ics` calendar downloads, and Google Calendar deep links.
3. **Upcoming Meetings Dashboard** on `/` for authenticated users.
4. **Automated Post-Meeting AI Notes** generated asynchronously at call end via `GEMINI_TEXT_MODEL` (`executiveSummary`, `keyTopics`, `decisions`, `actionItems`).
5. **Full-Text Search**, date/room filtering, **Shareable Read-Only Recap Links** (`/recap/:shareToken`), and an idempotent JSON-to-PostgreSQL migration script.

### 1.2 Explicit Non-Goals
- Two-way Google/Outlook Calendar webhook sync (export via `.ics` and deep links only).
- Recurring RRULE series editing (single scheduled instances in V1).
- Modifying `FileSessionStore` behavior for local dev/tests when `SESSION_STORE_BACKEND=file`.

---

## 2. Architecture & Module Touchpoints

- **Backend:**
  - `backend/src/config/env.ts` — add `SESSION_STORE_BACKEND` (`'file' | 'postgres'`, default `'file'`), `DATABASE_URL`, `AUTO_GENERATE_MEETING_NOTES` (default `true`), `MEETING_NOTES_TIMEOUT_MS` (default `25000`).
  - `backend/src/db/schema.ts` *(new)* — Drizzle PostgreSQL tables (`users`, `scheduled_meetings`, `sessions`, `session_participants`, `transcript_entries`, `chat_messages`, `artifacts`, `session_notes`, `session_share_links`) + GIN `tsvector` index for full-text search.
  - `backend/src/db/client.ts` & `backend/drizzle.config.ts` *(new)* — connection pool and migrations runner.
  - `backend/src/sessions/PostgresSessionStore.ts` *(new)* — implements `SessionStore` + `searchSessions` + `ScheduledMeetingStore` + `ShareLinkStore`.
  - `backend/src/sessions/MeetingNotesGenerator.ts` *(new)* — structured JSON extraction using `GEMINI_TEXT_MODEL` (`@google/genai` `responseSchema`) over compacted transcript + chat + workspace artifacts.
  - `backend/src/sessions/SessionManager.ts` — trigger `MeetingNotesGenerator` during `finalizeActiveSession` (`finalizing` -> `ended`), persist `notes`, and support `searchSessions` + share links.
  - `backend/src/meetings/icsGenerator.ts` *(new)* — RFC 5545 `.ics` builder + Google Calendar URL helper.
  - `backend/src/signaling/SignalingServer.ts` — add `/api/meetings*`, `/api/sessions/:sessionId/share`, `/api/recap/:shareToken`, and extend `/api/sessions?q=&roomId=&from=&to=`.
  - `backend/scripts/migrate-sessions-to-pg.ts` *(new)* — idempotent CLI importer for `backend/data/sessions/*.json`.
- **Frontend:**
  - `frontend/src/App.tsx` — add `/recap/:shareToken` route.
  - `frontend/src/pages/LandingPage.tsx` — Upcoming Meetings list with Join, Copy Invite, Download `.ics`, Add to Google Calendar, and Delete.
  - `frontend/src/pages/SessionsPage.tsx` — search input (`q`), date range filter, structured AI Meeting Notes card, and Share Recap modal.
  - `frontend/src/pages/RecapPage.tsx` *(new)* — public/read-only view for `/recap/:shareToken` (shows summary, action items, decisions, artifacts, and transcript without delete/auth actions).
  - `frontend/src/utils/sessionMarkdown.ts` — include AI Meeting Notes section in Markdown exports.

---

## 3. Interfaces & Data Contracts

### 3.1 Environment Configuration (`AppConfig`)
| Variable | Type | Default | Constraints |
| --- | --- | --- | --- |
| `SESSION_STORE_BACKEND` | `'file' \| 'postgres'` | `'file'` | If `'postgres'`, `DATABASE_URL` is required |
| `DATABASE_URL` | `string \| undefined` | `undefined` | Valid PostgreSQL connection string when `SESSION_STORE_BACKEND=postgres` |
| `AUTO_GENERATE_MEETING_NOTES` | `boolean` | `true` | Enables end-of-call `GEMINI_TEXT_MODEL` summarization |
| `MEETING_NOTES_TIMEOUT_MS` | `number` | `25000` | Integer `5000..120000` |

### 3.2 Meeting Notes & Scheduled Meeting Contracts
```ts
export interface MeetingActionItem {
  text: string;
  owner?: string;
  dueDate?: string;
}

export interface SessionNotes {
  executiveSummary: string;
  keyTopics: string[];
  decisions: string[];
  actionItems: MeetingActionItem[];
  generatedAt: number;
  model: string;
  status: 'ready' | 'skipped' | 'failed';
  errorMessage?: string;
}

export interface ScheduledMeeting {
  meetingId: string;
  roomId: string;
  title: string;
  description?: string;
  hostUserId: string;
  startsAt: number;
  endsAt: number;
  waitingRoomEnabled: boolean;
  hasPasscode: boolean;
  createdAt: number;
}
```
- `CallSession.notes?: SessionNotes`

### 3.3 HTTP Endpoints
- `POST /api/meetings` -> `201 { meeting: ScheduledMeeting, inviteUrl: string, googleCalendarUrl: string }`
- `GET /api/meetings` -> `{ meetings: ScheduledMeeting[] }` (caller's upcoming & recent meetings)
- `PATCH /api/meetings/:meetingId` -> `{ meeting: ScheduledMeeting }`
- `DELETE /api/meetings/:meetingId` -> `{ deleted: true }`
- `GET /api/meetings/:meetingId/ics` -> `200 text/calendar; charset=utf-8` (`Content-Disposition: attachment; filename="meeting-<roomId>.ics"`)
- `GET /api/sessions?q=<query>&roomId=<id>&from=<epochMs>&to=<epochMs>` -> `{ sessions: CallSessionSummary[] }`
- `POST /api/sessions/:sessionId/share` (`{ expiresInHours?: number }`) -> `201 { shareToken: string, recapUrl: string, expiresAt: number | null }`
- `DELETE /api/sessions/:sessionId/share` -> `{ revoked: true }`
- `GET /api/recap/:shareToken` -> `200 { recap: Omit<CallSession, 'ownerUserId' | 'participantUserIds'> }` or `404` / `410` (expired/revoked)

---

## 4. Behavioural Requirements

- **REQ-1 (PostgreSQL Schema & `PostgresSessionStore`):** `PostgresSessionStore` implements `SessionStore` atomically using database transactions across normalized tables, preserves identical behavior to `FileSessionStore`, and indexes transcript/chat/notes text for fast search.
- **REQ-2 (Scheduled Meetings CRUD):** Authenticated hosts can create, list, update, and delete scheduled meetings (`title` 1..120 chars, `endsAt > startsAt`), allocating a valid `roomId` and storing optional hashed passcode & waiting room defaults applied when that `roomId` starts.
- **REQ-3 (Calendar Export & Deep Links):** `GET /api/meetings/:meetingId/ics` generates valid RFC 5545 `VCALENDAR` / `VEVENT` payloads with UTC timestamps, escaped special characters (`\n`, `,`, `;`), `UID`, and `/room/:roomId` `URL`/`LOCATION`; Google Calendar link helper builds a properly encoded `calendar.google.com/calendar/render` URL.
- **REQ-4 (Upcoming Meetings Dashboard):** When signed in, `LandingPage` renders scheduled upcoming meetings with one-click **Start / Join**, **Copy Invite**, **.ics Download**, and **Delete** controls.
- **REQ-5 (Automated Post-Meeting Notes):** During `SessionManager.finalizeActiveSession(roomId)`:
  - Sets `status: 'finalizing'`, persists immediately, and runs `MeetingNotesGenerator` asynchronously (non-blocking to room teardown, bounded by `MEETING_NOTES_TIMEOUT_MS`).
  - Skips cleanly (`status: 'skipped'`) if transcript + chat are empty or `GEMINI_API_KEY` is missing.
  - Stores structured `notes`, transitions session to `status: 'ended'`, and updates the store (keeping `SessionsPage` polling working smoothly).
- **REQ-6 (Full-Text Search & Filtering):** `GET /api/sessions` supports `q` (matching session title/participants/transcript/chat/notes/artifacts), `roomId`, `from`, and `to` on both `PostgresSessionStore` and `FileSessionStore` (in-memory fallback filter). `SessionsPage` adds a debounced search bar and date filter.
- **REQ-7 (Shareable Read-Only Recap Links):** Session owners can mint a high-entropy `shareToken` (32 random bytes base64url) with optional TTL, revoke it anytime, and anyone with `/recap/:shareToken` can view the read-only summary, action items, artifacts, and transcript.
- **REQ-8 (JSON-to-Postgres Migration CLI):** `backend/scripts/migrate-sessions-to-pg.ts` reads all valid `*.json` files in `SESSION_DATA_DIR`, inserts them idempotently (`ON CONFLICT DO NOTHING` / upsert), and prints migrated/skipped/error counts without deleting source JSON files.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Behaviour |
| --- | --- |
| `GEMINI_TEXT_MODEL` fails or times out during `finalizeActiveSession` | Records `notes: { status: 'failed', errorMessage, ... }` and still transitions session to `status: 'ended'` so it never hangs in `'finalizing'`. |
| Scheduled meeting `roomId` joined before `startsAt` | Allowed (participants can enter early), while still inheriting the scheduled meeting's waiting-room and passcode settings. |
| Expired or revoked `shareToken` accessed on `/recap/:shareToken` | Backend returns `404` / `410`; frontend renders a clear *"Recap link expired or unavailable"* card. |
| `SESSION_STORE_BACKEND=postgres` without `DATABASE_URL` | `loadConfig` throws `ConfigValidationError` immediately on boot. |
| Migration CLI run twice on the same directory | Second run is a clean idempotent no-op with zero duplicate rows. |

---

## 6. Acceptance Criteria

1. Switching `SESSION_STORE_BACKEND` between `file` and `postgres` passes the shared `SessionStore` contract test suite identically.
2. Ending a call with conversation history automatically produces structured `notes` and transitions the session from `finalizing` to `ended`.
3. Scheduled meetings generate valid RFC 5545 `.ics` files and enforce their security defaults when the room opens.
4. Search (`?q=`), date filters, shareable `/recap/:shareToken` pages, and the JSON migration CLI work end-to-end.
5. All `REQ-1`..`REQ-8` TDD tests pass alongside `test`, `typecheck`, and `lint` in `backend/` and `frontend/`.
