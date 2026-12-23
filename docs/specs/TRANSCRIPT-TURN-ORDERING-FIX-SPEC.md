# Transcript Turn Segmentation & Chronological Ordering Fix — Specification

## 1. Goal & Scope

### Goal
Fix two bugs causing broken live and persisted transcripts:
1. **User utterances merging into a single entry across the entire call:** Gemini Live's `inputTranscription` stream frequently omits `finished: true` at the end of a user's turn, leaving `pendingInputTranscript` open until AI teardown and concatenating every subsequent user utterance into one entry without boundaries.
2. **Out-of-order transcript rendering & persistence:** Because a pending entry keeps the `timestamp` of its first chunk while `SessionManager.addTranscriptEntry` appends newly finalized entries to the end of `session.transcript` (and the frontend does not sort by `timestamp`), an unfinalized user entry can be persisted and rendered after later `AI Assistant` entries.

### Non-Goals
- Changing the `TranscriptEntry` data schema or WebSocket event names.
- Modifying Gemini Live's audio/VAD pipeline or introducing a separate STT engine.
- Rewriting historical session JSON files on disk (chronological sorting at read/render time handles them cleanly without mutating stored files).

---

## 2. Interfaces & Data Contracts

No breaking changes to external interfaces. Internal additions:
- `PendingTranscript` in `backend/src/ai/AiAgentManager.ts`:
  - Add `lastUpdatedAt: number` to track the timestamp of the most recent chunk appended to the pending entry.
- `AiAgentManagerDeps` in `backend/src/ai/AiAgentManager.ts`:
  - Optional `inputTranscriptGapMs?: number` (defaults to `2500`) to allow deterministic testing of silence-gap turn splitting.

---

## 3. Behavioural Requirements

### `REQ-1`: Flush pending user input transcript when AI output begins
When `AiAgentManager` receives an `outputTranscription` chunk (`enqueueOutputTranscript` / `applyTranscriptChunk` for `'output'`) while `current.pendingInputTranscript` is non-null, it MUST flush `current.pendingInputTranscript` as `final: true` **before** creating or emitting the `AI Assistant` `outputTranscription` entry.

### `REQ-2`: Split pending user input transcript on speaker change or silence gap
When `AiAgentManager` receives an `inputTranscription` chunk (`kind === 'input'`) while `current.pendingInputTranscript` is non-null:
- If the resolved speaker label (`resolveCurrentUserSpeakerLabel`) differs from `existing.speaker`, it MUST flush `existing` as `final: true` first and start a new `PendingTranscript` for the new speaker.
- If `Date.now() - existing.lastUpdatedAt >= inputTranscriptGapMs` (default `2500` ms), it MUST flush `existing` as `final: true` first and start a new `PendingTranscript` for the new utterance.
- Otherwise, it appends `text` to `existing.text` and updates `existing.lastUpdatedAt = Date.now()`.

### `REQ-3`: Trim finalized transcript text
When `AiAgentManager.emitTranscriptEntry` emits a finalized entry (`final === true`), `entry.text` MUST be trimmed (`pending.text.trim()`) so leading/trailing whitespace artifacts are not persisted.

### `REQ-4`: Maintain chronological order on backend persistence
In `SessionManager.addTranscriptEntry(entry)`:
- After upserting a finalized entry into `session.transcript`, `session.transcript` MUST be sorted in ascending order by `timestamp` (`(a, b) => a.timestamp - b.timestamp`).

### `REQ-5`: Maintain chronological order on frontend state, UI rendering, and Markdown export
- `JoinPage.tsx` (`session:transcript` handler): After upserting `entry`, sort the `transcript` state array ascending by `timestamp`.
- `CallWorkspacePanel.tsx`: Render transcript entries sorted ascending by `timestamp`.
- `SessionsPage.tsx`: Render transcript entries sorted ascending by `timestamp`.
- `sessionMarkdown.ts` (`formatSessionMarkdown`): Export transcript entries sorted ascending by `timestamp`.

---

## 4. Edge Cases & Error Handling

- **Empty/whitespace-only pending input on flush:** `flushPendingTranscriptNow` already skips emitting if `pending.text.trim().length === 0`; this guard must be preserved.
- **Equal timestamps:** JavaScript's `Array.prototype.sort` is stable, so entries with identical `timestamp` values preserve their insertion order.
- **Greeting before any user speech:** When `outputTranscription` arrives and `pendingInputTranscript` is `null`, flushing `'input'` is a no-op.
- **Barge-in (`onBargeIn`):** Continues to flush `'output'` only (not `'input'`), so a user interrupting the AI does not prematurely split their own in-progress utterance.
- **Legacy/existing session JSONs:** Sorting in `CallWorkspacePanel`, `SessionsPage`, and `formatSessionMarkdown` ensures previously recorded sessions with out-of-order entries still render chronologically.

---

## 5. Acceptance Criteria

1. In a multi-turn conversation where Gemini Live sends `inputTranscription` chunks with `finished: false` (never sending `finished: true`) interleaved with `outputTranscription` and `turnComplete`, each user turn is persisted and emitted as its own finalized `TranscriptEntry` before the corresponding `AI Assistant` entry.
2. When two different participants speak sequentially or the same participant speaks after `>= inputTranscriptGapMs` without an AI response in between, separate `TranscriptEntry` items are created.
3. `SessionManager.addTranscriptEntry` keeps `session.transcript` sorted by `timestamp` even when an entry with an earlier `timestamp` is finalized after later entries.
4. `JoinPage`, `CallWorkspacePanel`, `SessionsPage`, and `formatSessionMarkdown` all display/export transcript entries in ascending `timestamp` order.
5. All existing and new unit/integration tests pass, along with linter and type-checker.
