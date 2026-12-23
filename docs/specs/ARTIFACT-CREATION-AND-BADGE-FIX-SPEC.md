# Explicit-Only Artifact Creation & Workspace Badge Fixes — Specification

> **Status:** Approved & Implemented  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Resolve three issues with Workspace artifact creation and the collapsed Workspace button UI:
1. **Explicit-Only Artifact Creation:** Ensure the AI agent narrates answers aloud (e.g., conversation summaries, ticket/incident details) by default and **only** calls `generate_card` to create a Workspace artifact/card when the user explicitly requests creating/generating/displaying a card or artifact in the Workspace.
2. **Accurate Single-Increment Badge Count (`1`, not `2`):** Fix the bug in `JoinPage` where a single incoming `session:artifact` event increments `workspaceBadgeCount` by `2` in React `<StrictMode>` because `setWorkspaceBadgeCount` is invoked inside the `setArtifacts` state updater function.
3. **Unclipped Badge UI on Right Workspace Button:** Prevent the right side of the unread count badge (`-top-1 -right-1`) on `workspace-collapsed-panel` from being clipped by `call-stage`'s `overflow-hidden` container boundary.

### 1.2 Explicit Non-Goals
- Changing the `CallArtifact` schema, `SessionManager` persistence/deduplication rules, or `CallWorkspacePanel` card layout.
- Blocking `generate_card` server-side via heuristic transcription keyword matching (audio turns go directly to Gemini Live; tool-call gating is governed by model instructions, tool descriptions, and module `instructionsHint`s).
- Changing `call-stage`'s `overflow-hidden` viewport-lock invariant or the circular `h-10 w-10 rounded-full` dimensions of the sidebar toggle buttons.

---

## 2. Interfaces & Data Contracts

No wire-protocol, Socket.IO event, or `CallArtifact` schema changes are introduced. Affected modules:

1. **Backend AI Prompt & Tool Guidance:**
   - `backend/src/tools/modules/CardGenerationModule.ts`
     - `instructionsHint`
     - `generate_card` tool `description`
   - `backend/src/tools/modules/TranscriptSummaryModule.ts`
     - `instructionsHint`
     - `summarize_transcript` tool `description`
   - `backend/src/ai/GeminiLiveAgent.ts`
     - `buildSystemInstruction(hasTools)` (`toolGuidance`)
   - `backend/mcp-servers/it-incidents/mcp.json`
     - `instructionsHint`

2. **Frontend Call Stage & Artifact Event Handling (`frontend/src/pages/JoinPage.tsx`):**
   - `knownArtifactIdsRef: React.MutableRefObject<Set<string>>` — tracks artifact IDs already present in the current call session (populated on `room:join`, updated on `session:artifact`, `session:artifact-removed`, `handleDismissArtifact`, and cleared on `handleLeaveCall`).
   - `signaling.on('session:artifact', ({ artifact }) => ...)` — deduplicates via `knownArtifactIdsRef` outside state updaters, keeps `setArtifacts` pure, and invokes `setWorkspaceBadgeCount((c) => c + 1)` outside any state updater.
   - `workspace-collapsed-panel` button and its badge `<span>` inside `call-stage` — given right-edge clearance (`mr-2` on the collapsed button) and crisp badge sizing (`leading-none tabular-nums`) so `-right-1` never clips against `call-stage`'s `overflow-hidden` edge.

---

## 3. Behavioural Requirements

- **REQ-1 (Explicit-Only Artifact Creation Guidance):**
  `GeminiLiveAgent`'s system instruction (`toolGuidance`), `CardGenerationModule`'s `instructionsHint` and `generate_card` description, `TranscriptSummaryModule`'s `instructionsHint`, and `it-incidents/mcp.json`'s `instructionsHint` must all explicitly instruct the model to:
  - Narrate/speak results aloud without calling `generate_card` when the user asks for a summary, ticket/incident lookup, or general information without asking for a card or artifact.
  - Call `generate_card` (and chain `summarize_transcript` / MCP lookups -> `generate_card`) **only** when the user explicitly asks to create, generate, display, or save an artifact or card in the Workspace.
  - Never use phrasing encouraging proactive/unsolicited card creation (such as *"whenever you want to create and display a card"* or *"Multi-step tool chaining is supported and expected"*).

- **REQ-2 (StrictMode-Safe Single Badge Increment):**
  In `JoinPage`, receiving a single new `session:artifact` event while `activeSidebar !== 'workspace'` must increment `workspaceBadgeCount` by **exactly `1`** (including when `<JoinPage>` is mounted inside `<React.StrictMode>`). Duplicate `session:artifact` deliveries with the same `artifact.id` must be ignored and must not increment the badge.

- **REQ-3 (Badge Count Lifecycle on Join, Dismiss, Open, and Leave):**
  - Initial `artifacts` received from `room:join` populate `knownArtifactIdsRef` and start `workspaceBadgeCount` at `0`.
  - Dismissing an artifact locally (`handleDismissArtifact`) or via `session:artifact-removed` removes its ID from `knownArtifactIdsRef`.
  - Opening the Workspace sidebar resets `workspaceBadgeCount` to `0`.
  - Leaving the call clears `knownArtifactIdsRef` and resets `workspaceBadgeCount` to `0`.

- **REQ-4 (Unclipped Workspace Badge Button UI):**
  Inside `call-stage` (`overflow-hidden`), the collapsed Workspace button (`data-testid="workspace-collapsed-panel"`) must retain `h-10 w-10 rounded-full` while having sufficient right-edge spacing (e.g., `mr-2`) so the `absolute -top-1 -right-1` badge (including single- and multi-digit counts) sits completely inside `call-stage` without right-edge clipping. The badge uses `leading-none tabular-nums` (and `pointer-events-none`) for centered, legible count rendering.

---

## 4. Edge Cases & Error Handling

- **Duplicate `session:artifact` events:** If Socket.IO delivers the same `artifact.id` more than once, `knownArtifactIdsRef` prevents both duplicate cards and extra badge increments.
- **Artifact added while Workspace is already open:** `artifacts` updates with the new card, `knownArtifactIdsRef` records its ID, and `workspaceBadgeCount` remains `0`.
- **Re-adding a previously dismissed artifact ID:** Removing the ID from `knownArtifactIdsRef` on dismiss/removal allows a genuinely re-created artifact with that ID to appear and increment the badge normally.
- **Multi-digit badge counts (e.g., `12`):** `min-w-[1.25rem] px-1` grows leftward from `-right-1`, so `mr-2` (`8px`) clearance keeps any count length inside `call-stage` (`4px` overhang < `8px` margin).
- **Existing test invariants:** `call-stage` retains `overflow-hidden`, `workspace-collapsed-panel` retains `h-10 w-10 rounded-full` without `h-full`, and `GeminiLiveAgent` system instructions still preserve `chain`, `generate_card`, `summarize_transcript`, and `Workspace` keywords while excluding `artifactDisplayed`.

---

## 5. Acceptance Criteria

1. Prompt/tool tests verify that `CardGenerationModule`, `TranscriptSummaryModule`, `GeminiLiveAgent`, and `it-incidents/mcp.json` explicitly restrict `generate_card` to explicit user requests for cards/artifacts and require spoken narration by default for summaries and ticket/incident details.
2. Frontend tests running `<JoinPage>` inside `<React.StrictMode>` verify that emitting 1 `session:artifact` event displays `'1'` (not `'2'`) on `workspace-collapsed-panel`, and emitting a duplicate ID keeps it at `'1'`.
3. Frontend tests verify that `workspace-collapsed-panel` includes right-edge margin clearance (`mr-2`) inside `call-stage` and retains `h-10 w-10 rounded-full` with an unclipped badge.
4. Full backend and frontend test suites, typecheckers, and linters pass with zero failures.
