# In-Call UI & Multi-Candidate Grid Specification

## 1. Goal & Scope

### Goal
Fix `AiAgentTile` clipping out of the viewport and improve multi-candidate handling in the active call UI (`VideoGrid`, `AiAgentTile`, `ParticipantTile`) so that all human candidates and the AI Assistant fit cleanly inside the viewport-locked call stage (`h-screen overflow-hidden`) across all participant counts, sidebar states, and screen-sharing modes.

### Non-Goals
- Modifying backend signaling, Mediasoup transport logic, or AI turn/VAD state machines.
- Changing `ControlDock` actions or `CallWorkspacePanel` behavior.
- Auto-reordering participants by active speaker across pages (must preserve deterministic pagination order).

---

## 2. Root Causes Identified
1. **Unbounded `aspect-video` Grid Rows:** `VideoGrid` places `aspect-video` tiles inside a CSS Grid without constrained row tracks (`grid-rows-*` / `minmax(0, 1fr)`), wrapped in `justify-center overflow-hidden`. When 2+ rows render (e.g., 3–6 tiles, or any tiles below a `max-h-[42vh]` screen share), the grid exceeds the container height and clips the bottom row—where `AiAgentTile` is rendered last—off-screen.
2. **Orphaned Odd Tile Layouts:** 3 tiles (2 candidates + AI) use a 2-column grid, leaving `AiAgentTile` alone on a second row and doubling vertical height unnecessarily.
3. **Screen Share Cramping:** When `activeScreenShare` is active, the participant + AI grid renders as a full multi-row grid below a `42vh` stage, overflowing the remaining height.
4. **`AiAgentTile` Internal Clipping & Parity:** `AiAgentTile` uses fixed `p-5` padding without `min-h-0` on inner containers and lacks `data-active-speaker` parity with `ParticipantTile`.

---

## 3. Interfaces & Data Contracts

All existing component props and `data-testid` attributes remain backward-compatible:
- `VideoGrid` (`VideoGridProps`): unchanged external API; adds `data-testid="participant-grid"` on the tile container.
- `ParticipantTile` (`ParticipantTileProps`): adds optional `compact?: boolean` for screen-share filmstrip sizing.
- `AiAgentTile` (`AiAgentTileProps`): adds optional `compact?: boolean`; exposes `data-active-speaker="true" | "false"`.

---

## 4. Behavioural Requirements

- **REQ-1 (Viewport-Bounded Grid — Zero Clipping):**
  When no screen share is active, `VideoGrid` renders the tile grid as `flex-1 min-h-0 h-full` with explicit `grid-rows-*` (`minmax(0, 1fr)`) tracks and removes `justify-center` vertical overflow clipping. Every tile on the active page—including `AiAgentTile`—uses `h-full w-full min-h-0` so it scales to fit within the available stage height without clipping.

- **REQ-2 (Balanced Multi-Candidate Grid Layouts):**
  `VideoGrid` selects column and row counts based on `totalTiles` (1–6 per page):
  - `1` tile: `grid-cols-1 grid-rows-1`
  - `2` tiles: `grid-cols-1 md:grid-cols-2 grid-rows-2 md:grid-rows-1`
  - `3` tiles (e.g., 2 candidates + AI): `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 grid-rows-3 sm:grid-rows-2 lg:grid-rows-1`
  - `4` tiles (e.g., 3 candidates + AI): `grid-cols-2 grid-rows-2`
  - `5–6` tiles (e.g., 4–5 candidates + AI): `grid-cols-2 lg:grid-cols-3 grid-rows-3 lg:grid-rows-2`

- **REQ-3 (Screen Share + Multi-Candidate Filmstrip):**
  When `activeScreenShare` is present, `screen-share-stage` uses `flex-1 min-h-0` to occupy the primary stage, and visible human participants + `AiAgentTile` render below it in a `shrink-0` horizontal filmstrip (`flex items-stretch gap-3 overflow-x-auto`) with fixed-height compact tiles (`h-28 sm:h-32 shrink-0 aspect-video`), keeping all candidates and the AI tile visible and unclipped.

- **REQ-4 (AI Tile as First-Class Candidate & Compact Resilience):**
  `AiAgentTile` uses `min-h-0 h-full w-full` with responsive padding (`p-3 sm:p-4`, and tighter padding when `compact` is true) and `min-h-0` inner containers so its header, equalizer, `toolStatus` / `Standby` badge, and `ai-barge-in-toggle` never clip. When `aiState === 'speaking'`, `AiAgentTile` sets `data-active-speaker="true"` (otherwise `"false"`) and displays an active-speaker ring consistent with `ParticipantTile` (while preserving standby and turn-locked states).

- **REQ-5 (Pagination & Candidate Scaling):**
  When `totalPages > 1` (more than 6 tiles; max 5 humans + pinned AI when active, or 6 humans when AI is absent), `grid-pagination` remains `shrink-0` below the grid and never clips. `ParticipantTile` scales its avatar and name pill cleanly when `compact` is true.

---

## 5. Edge Cases & Error Handling
- `aiState === 'absent'` with 1–8+ participants: paginates at 6 human tiles per page without leaving an empty slot for AI.
- `aiState !== 'absent'` with 0–6+ human participants: `AiAgentTile` is pinned on every page (max 5 human tiles + 1 AI tile per page).
- Long display names or long `toolStatus.displayName`: truncated with `truncate` / `min-w-0` so tile controls are never pushed out of bounds.
- Active screen share with multiple presenters: presenter switcher pills remain accessible in `screen-share-stage` while the filmstrip below stays unclipped.

---

## 6. Acceptance Criteria
1. All existing tests in `frontend/tests/` pass without regressions.
2. New unit/component tests covering `REQ-1` through `REQ-5` pass in Vitest.
3. `npm --prefix frontend run typecheck` and `npm --prefix frontend run lint` pass cleanly.
