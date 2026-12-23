# Agent Tools Testing & `gemini-4-hydrogen` Summary Tool — Specification

> **Status:** Approved & Implemented  
> **Target Model:** `gemini-4-hydrogen` (`GEMINI_TEXT_MODEL`, default `'gemini-4-hydrogen'`)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
1. **Verify & Ensure `gemini-4-hydrogen` Summarization in the Summary Tool (`generate_summary_and_ideas`):**
   - Ensure `generate_summary_and_ideas` in `TranscriptInsightsModule` summarizes from the active session transcript using `gemini-4-hydrogen` (`config.GEMINI_TEXT_MODEL`, default `'gemini-4-hydrogen'`).
   - Explicitly configure `GEMINI_TEXT_MODEL=gemini-4-hydrogen` in `backend/.env` (matching `backend/.env.example` and `backend/src/config/env.ts`).
2. **Comprehensive Test Coverage for All Agent Tools:**
   - Test every built-in and MCP agent tool registered in `ToolRegistry`:
     - `get_conversation_transcript` (`TranscriptInsightsModule`)
     - `generate_summary_and_ideas` (`TranscriptInsightsModule`)
     - `present_artifact` (`ArtifactsModule`)
     - `it_incidents__list_incidents`, `it_incidents__search_incidents`, `it_incidents__get_incident` (`mcp-servers/it-incidents` via `McpClientManager` + `ToolRegistry`)

### 1.2 Explicit Non-Goals
- Changing the `SessionInsights` or `CallArtifact` schemas.
- Adding new agent tools or modifying the `it-incidents` MCP server data/behavior.
- Making live network calls to Gemini API inside deterministic unit/integration Vitest runs (tests use `IGeminiTextClient` mocks unless explicitly requested otherwise).

---

## 2. Interfaces & Data Contracts

- **Built-in Tools (`ToolRegistry`):**
  - `get_conversation_transcript({ lastN?: number })` → `{ ok: true, data: { totalEntries: number, returnedEntries: number, transcript: string } }`
  - `generate_summary_and_ideas({})` → `{ ok: true, data: SessionInsights }` (or `{ ok: false, error: string }` when transcript is empty / no active session / API key missing)
  - `present_artifact({ title, kind?, subtitle?, summary?, badges?, fields?, bodyMarkdown? })` → `{ ok: true, artifactEmitted: true, data: { artifactId: string, title: string } }` (or `{ ok: false, error: string }` on missing/blank `title`)
- **MCP Tools (`it-incidents` stdio server via `McpClientManager`):**
  - `it_incidents__list_incidents({ status?, severity? })`
  - `it_incidents__search_incidents({ query })`
  - `it_incidents__get_incident({ id })` (`autoDisplay: true` → emits `CallArtifact` via `ArtifactMapper`)

---

## 3. Behavioural Requirements

- **REQ-1 (`generate_summary_and_ideas` uses `gemini-4-hydrogen` from transcript):**
  Calling `generate_summary_and_ideas` via `ToolRegistry` reads the active session's transcript entries, compacts them, and invokes `InsightsGenerator` with `model: 'gemini-4-hydrogen'`, returning structured `SessionInsights` (`summary`, `keyTopics`, `decisions`, `actionItems`, `ideas`, `basedOnEntryCount`, `lastEntryId`) and persisting/broadcasting them.
- **REQ-2 (`get_conversation_transcript`):**
  Returns formatted, compacted transcript lines for both `human` and `ai` speakers, respects `lastN` slicing (clamped to `[1..100]`), and handles empty/missing sessions cleanly (`totalEntries: 0`, `returnedEntries: 0`, `transcript: ''`).
- **REQ-3 (`present_artifact`):**
  Validates non-empty `title`, sanitizes `badges` (valid tones only) and `fields`, persists the `CallArtifact` to `SessionManager`, and emits it via `ctx.emitArtifact`.
- **REQ-4 (MCP `it-incidents` tools via `McpClientManager` + `ToolRegistry`):**
  Discovers and connects to `mcp-servers/it-incidents` over `stdio`, registers all 3 namespaced tools (`it_incidents__list_incidents`, `it_incidents__search_incidents`, `it_incidents__get_incident`), executes each tool with valid/invalid inputs, and emits an `autoDisplay` `CallArtifact` for `it_incidents__get_incident`.
- **REQ-5 (Environment configuration):**
  `backend/.env` explicitly specifies `GEMINI_TEXT_MODEL=gemini-4-hydrogen`.

---

## 4. Edge Cases & Error Handling

- `generate_summary_and_ideas` with no active session or empty transcript returns `{ ok: false, error: ... }` without calling `IGeminiTextClient`.
- `generate_summary_and_ideas` with missing `GEMINI_API_KEY` returns `{ ok: false, error: ... }`.
- `generate_summary_and_ideas` uses incremental `delta` mode when `existingInsights` already covers a prefix of the transcript.
- `present_artifact` with blank/missing `title` returns `{ ok: false, error: ... }` and does not persist or emit an artifact.
- `it_incidents__get_incident` with unknown ID returns `{ ok: false, ... }` or error payload without crashing `ToolRegistry`.

---

## 5. Acceptance Criteria

1. `backend/.env` has `GEMINI_TEXT_MODEL=gemini-4-hydrogen`.
2. New/updated Vitest tests covering `REQ-1` through `REQ-5` fail first (RED) where assertions/wiring are missing, then pass (GREEN) after minimal changes.
3. Full backend test suite (`npm test`), typecheck (`npm run typecheck`), lint (`npm run lint`), and `node mcp-servers/it-incidents/server.test.mjs` all pass with zero failures.
