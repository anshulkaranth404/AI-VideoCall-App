# AI as a Separate Candidate in the Grid — Specification

## 1. Goal & Scope

### Goal
Treat the AI Assistant (`AiAgentTile`) as a regular, paginated candidate in `VideoGrid` rather than pinning it across every page. When active (`aiState !== 'absent'`), the AI occupies a single slot in the unified candidate list—placed **second** (immediately after the local `"You"` participant)—and paginates alongside human participants at 6 tiles per page.

### Non-Goals
- Changing `AiAgentTile` visual design, controls (standby, barge-in), or active-speaker styling.
- Modifying `aiAudioRef` playback behavior in `JoinPage.tsx` (AI audio continues playing across all pages).
- Adding the AI to `CallWorkspacePanel`'s human `participants` export list or `resolveUniquePeerLabels`.
- Changing backend signaling, Mediasoup transport, or active-speaker auto-reordering.

---

## 2. Interfaces & Data Contracts

No external prop or API changes are required:
- `VideoGridProps` in `frontend/src/components/VideoGrid.tsx` remains unchanged.
- `ParticipantTileProps` and `AiAgentTileProps` remain unchanged.
- Internal grid item representation in `VideoGrid`:
  - `type GridItem = { kind: 'participant'; participant: CallParticipant } | { kind: 'ai' }`

---

## 3. Behavioural Requirements

- **REQ-1 (Unified Candidate List with AI Placed Second):**
  When `aiState !== 'absent'`, `VideoGrid` builds a single unified `gridItems: GridItem[]` list containing all `participants` plus one `{ kind: 'ai' }` item.
  - If a participant has `isLocal === true`, `{ kind: 'ai' }` is inserted immediately after the first local participant (index `localIndex + 1`).
  - If no participant has `isLocal === true`, `{ kind: 'ai' }` is inserted at index `1` when `participants.length > 0`, or index `0` when `participants.length === 0`.
  - When `aiState === 'absent'`, `gridItems` contains only `{ kind: 'participant', participant }` items.

- **REQ-2 (Unified 6-Tile-Per-Page Pagination):**
  `VideoGrid` paginates `gridItems` uniformly using `MAX_TILES_PER_PAGE = 6`:
  - `totalPages = Math.max(1, Math.ceil(gridItems.length / MAX_TILES_PER_PAGE))`
  - `visibleItems = totalPages > 1 ? gridItems.slice(safePage * MAX_TILES_PER_PAGE, (safePage + 1) * MAX_TILES_PER_PAGE) : gridItems`
  - `totalTiles = visibleItems.length` (used by `getGridLayoutClasses(totalTiles)`).
  - Consequently, `AiAgentTile` renders **only** on the page that contains `{ kind: 'ai' }` (Page 1 in standard calls where `"You"` is at index 0 and AI is at index 1), leaving Pages 2+ with up to **6 human tiles** per page instead of 5.

- **REQ-3 (Screen-Share Filmstrip Parity):**
  When `activeScreenShare` is present, the bottom horizontal filmstrip (`data-testid="participant-grid"`) renders `visibleItems` in compact mode (`compact={true}`), preserving the same ordering and pagination rules as REQ-1 and REQ-2.

- **REQ-4 (Always-On AI Audio):**
  `JoinPage.tsx` continues to render `<audio ref={aiAudioRef} data-testid="ai-audio-player" />` outside `VideoGrid`, so AI audio continues playing normally even when the user navigates to Page 2+ where `AiAgentTile` is not mounted.

---

## 4. Edge Cases & Error Handling
- **0 human participants + active AI:** `gridItems` has length 1 (`[{ kind: 'ai' }]`), `totalPages = 1`, AI renders alone in a `1×1` grid.
- **20 human participants + active AI (21 total tiles):** `totalPages = 4` (`Math.ceil(21 / 6)`). Page 1 shows `"You"`, `AiAgentTile`, and 4 other participants (6 tiles). Pages 2 and 3 show 6 human participants each. Page 4 shows 3 human participants (`lg:grid-cols-3 lg:grid-rows-1`).
- **20 human participants + absent AI (20 total tiles):** `totalPages = 4`. Pages 1–3 show 6 human participants each; Page 4 shows 2 human participants.
- **AI toggled off while on Page 2+:** `safePage = Math.min(page, totalPages - 1)` clamps the active page index if `totalPages` shrinks (e.g., from 2 pages to 1 page when 6 humans + 1 AI becomes 6 humans).
- **Empty `participants` with `aiState === 'absent'`:** `gridItems` is empty, `totalPages = 1`, no tiles and no pagination bar render.

---

## 5. Acceptance Criteria
1. `VideoGrid` treats the AI tile as a single entry in the unified paginated grid, positioned second (after the local participant) when active.
2. With 7 human participants + active AI (8 total tiles), Page 1 renders 5 human tiles + `AiAgentTile` (6 tiles total), and Page 2 renders 2 human tiles **without** `AiAgentTile`.
3. With 20 human participants + active AI (21 total tiles), `grid-pagination` shows `Page 1 of 4`, Page 1 has `"You"` followed by `AiAgentTile` + 4 humans, Pages 2–3 have 6 humans each, and Page 4 has 3 humans.
4. `frontend/tests/in-call-multi-candidate-ui.test.tsx` (and any other affected tests) are updated and pass alongside `npm --prefix frontend run typecheck` and `npm --prefix frontend run lint`.
