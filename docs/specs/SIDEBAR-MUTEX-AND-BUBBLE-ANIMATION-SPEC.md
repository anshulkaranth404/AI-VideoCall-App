# Mutual-Exclusion Sidebars & Bubble-to-Card Expansion Animations — Specification

## 1. Goal & Scope

### Goal
1. **Mutual Exclusion:** Ensure the left Transcript sidebar and the right Workspace sidebar cannot be open at the same time. Opening one automatically closes the other.
2. **Bubble-to-Card Opening Animations:** Add smooth CSS keyframe animations for both panels so each panel visually stems from its circular toggle bubble (vertically centered on the left or right edge) and expands outward into the full card.

### Non-Goals
- No changes to backend signaling, artifact/transcript data, or `SessionsPage`.
- No changes to the circular button sizes or positions established in `LEFT-RIGHT-SIDEBAR-BUTTONS-SPEC.md`.

---

## 2. Interfaces & Data Contracts

### `JoinPage` (`frontend/src/pages/JoinPage.tsx`)
- Replace independent `transcriptOpen` / `workspaceOpen` booleans with a single mutually exclusive state:
  ```ts
  type ActiveSidebar = 'none' | 'transcript' | 'workspace';
  const [activeSidebar, setActiveSidebar] = useState<ActiveSidebar>('none');
  ```
- `activeSidebarRef` tracks the latest value so incoming `session:artifact` events increment `workspaceBadgeCount` whenever `activeSidebarRef.current !== 'workspace'`.
- `handleOpenTranscript()`: sets `activeSidebar` to `'transcript'`.
- `handleOpenWorkspace()`: sets `activeSidebar` to `'workspace'` and resets `workspaceBadgeCount` to `0`.
- `handleCloseSidebar()`: sets `activeSidebar` to `'none'`.

### `CallTranscriptPanel` (`frontend/src/components/CallTranscriptPanel.tsx`)
- `<aside data-testid="call-transcript-panel">` includes the `.animate-panel-expand-left` class.

### `CallWorkspacePanel` (`frontend/src/components/CallWorkspacePanel.tsx`)
- `<aside data-testid="call-workspace-panel">` includes the `.animate-panel-expand-right` class.

### `frontend/src/styles/index.css`
- Defines `@keyframes panel-expand-left` and `@keyframes panel-expand-right` (or shared `@keyframes panel-expand-from-bubble` with directional `transform-origin`), plus `.animate-panel-expand-left` and `.animate-panel-expand-right`, and includes both in the `@media (prefers-reduced-motion: reduce)` rule.

---

## 3. Behavioural Requirements

- **REQ-1 (Mutual Exclusion — Left Replaces Right):** When `CallWorkspacePanel` (right) is open and the user clicks the left Transcript circular button (`transcript-toggle-button`), `CallWorkspacePanel` closes (restoring `workspace-collapsed-panel`) and `CallTranscriptPanel` opens on the left.
- **REQ-2 (Mutual Exclusion — Right Replaces Left):** When `CallTranscriptPanel` (left) is open and the user clicks the right Workspace circular button (`workspace-collapsed-panel`), `CallTranscriptPanel` closes (restoring `transcript-toggle-button`), `CallWorkspacePanel` opens on the right, and `workspaceBadgeCount` resets to `0`.
- **REQ-3 (Bubble-Origin Expansion — Left Panel):** `CallTranscriptPanel` applies `.animate-panel-expand-left` with `transform-origin: left center`, animating from a compact circular bubble state (`scale(0.12)`, `opacity: 0`, `border-radius: 9999px`) to the full card (`scale(1)`, `opacity: 1`, `border-radius: 1rem`) using `cubic-bezier(0.16, 1, 0.3, 1)`.
- **REQ-4 (Bubble-Origin Expansion — Right Panel):** `CallWorkspacePanel` applies `.animate-panel-expand-right` with `transform-origin: right center`, animating from a compact circular bubble state (`scale(0.12)`, `opacity: 0`, `border-radius: 9999px`) to the full card (`scale(1)`, `opacity: 1`, `border-radius: 1rem`) using `cubic-bezier(0.16, 1, 0.3, 1)`.
- **REQ-5 (Reduced Motion Support):** Both `.animate-panel-expand-left` and `.animate-panel-expand-right` are disabled under `@media (prefers-reduced-motion: reduce)`.

---

## 4. Edge Cases & Error Handling

- **Rapid switching:** Switching directly between left and right panels unmounts one `<aside>` and mounts the other, cleanly triggering the new panel's entry animation.
- **Leave call reset:** Leaving the call resets `activeSidebar` to `'none'` and `workspaceBadgeCount` to `0`.

---

## 5. Acceptance Criteria

1. Left and right sidebars can never be open simultaneously; opening one closes the other.
2. Left panel animates outward from `left center` (the left bubble); right panel animates outward from `right center` (the right bubble).
3. `tsc --noEmit`, `eslint`, and all unit/integration tests for `REQ-1`–`REQ-5` pass.
