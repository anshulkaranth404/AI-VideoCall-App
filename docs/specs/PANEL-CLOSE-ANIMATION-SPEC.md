# Reverse Bubble-Collapse Panel Close Animations — Specification

> **Status:** Approved & Implemented  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Add closing animations to both in-call sidebars (`CallTranscriptPanel` on the left and `CallWorkspacePanel` on the right) that mirror their existing opening animations (`animate-panel-expand-left` / `animate-panel-expand-right`) in reverse—collapsing from the full panel back into the circular toggle button origin.

### 1.2 Explicit Non-Goals
- Changing the opening animation curves, durations (`0.34s cubic-bezier(0.16, 1, 0.3, 1)`), or `transform-origin` (`left center` / `right center`).
- Changing the circular toggle buttons (`h-10 w-10 rounded-full`), panel widths, or `SessionsPage`.
- Changing backend signaling or session state.

---

## 2. Interfaces & Data Contracts

### `frontend/src/styles/index.css`
- Add `@keyframes panel-collapse-to-bubble`:
  - `0%`: `opacity: 1; transform: scale(1); border-radius: 1rem;`
  - `45%`: `opacity: 1;`
  - `100%`: `opacity: 0; transform: scale(0.12); border-radius: 9999px;`
- Add `.animate-panel-collapse-left` (`transform-origin: left center; animation: panel-collapse-to-bubble 0.34s cubic-bezier(0.16, 1, 0.3, 1) forwards; pointer-events: none;`)
- Add `.animate-panel-collapse-right` (`transform-origin: right center; animation: panel-collapse-to-bubble 0.34s cubic-bezier(0.16, 1, 0.3, 1) forwards; pointer-events: none;`)
- Add `.animate-panel-collapse-left` and `.animate-panel-collapse-right` to `@media (prefers-reduced-motion: reduce)` (`animation: none !important;`).

### `CallTranscriptPanel` (`frontend/src/components/CallTranscriptPanel.tsx`)
Extend `CallTranscriptPanelProps` with optional closing support:
```ts
interface CallTranscriptPanelProps {
  open: boolean;
  closing?: boolean;
  transcript: TranscriptEntry[];
  onClose: () => void;
  onCloseAnimationEnd?: () => void;
}
```
- Uses `animate-panel-collapse-left` when `closing` is `true`, and `animate-panel-expand-left` otherwise.
- Wires `onAnimationEnd={closing ? onCloseAnimationEnd : undefined}` on `<aside data-testid="call-transcript-panel">`.

### `CallWorkspacePanel` (`frontend/src/components/CallWorkspacePanel.tsx`)
Extend `CallWorkspacePanelProps` with optional closing support:
```ts
interface CallWorkspacePanelProps {
  open: boolean;
  closing?: boolean;
  sessionId?: string | null;
  startedAt?: number;
  participants?: string[];
  artifacts: CallArtifact[];
  transcript?: TranscriptEntry[];
  onClose: () => void;
  onCloseAnimationEnd?: () => void;
  onDismissArtifact: (artifactId: string) => void;
}
```
- Uses `animate-panel-collapse-right` when `closing` is `true`, and `animate-panel-expand-right` otherwise.
- Wires `onAnimationEnd={closing ? onCloseAnimationEnd : undefined}` on `<aside data-testid="call-workspace-panel">`.

### `JoinPage` (`frontend/src/pages/JoinPage.tsx`)
- Track `closingSidebar: 'none' | 'transcript' | 'workspace'` and a queued target `pendingSidebarRef` (plus a fallback timeout matching `340ms` in case CSS `animationend` does not fire in non-browser/jsdom environments).
- When closing via `onClose` or switching via mutual exclusion:
  - If `prefers-reduced-motion: reduce` matches, transition immediately without waiting for an animation.
  - Otherwise, set `closingSidebar` to the currently open sidebar so it remains mounted with `closing={true}` until `onCloseAnimationEnd` (or the `340ms` fallback timer) completes, then finalize the transition to `'none'` (or open the queued sidebar) and restore the circular toggle button.
- Leaving the call cancels any active close timer and resets `activeSidebar` and `closingSidebar` to `'none'`.

---

## 3. Behavioural Requirements

- **REQ-1 (Reverse Collapse Keyframes & Classes):** `frontend/src/styles/index.css` defines `@keyframes panel-collapse-to-bubble` reversing `panel-expand-from-bubble`, `.animate-panel-collapse-left` (`transform-origin: left center`), `.animate-panel-collapse-right` (`transform-origin: right center`), and disables both under `@media (prefers-reduced-motion: reduce)`.
- **REQ-2 (Left Transcript Panel Close Animation):** Clicking the close button on `CallTranscriptPanel` switches `<aside data-testid="call-transcript-panel">` to `.animate-panel-collapse-left` (`closing={true}`) before unmounting and restoring `transcript-toggle-button` on `animationend` (or `340ms` fallback).
- **REQ-3 (Right Workspace Panel Close Animation):** Clicking the close button on `CallWorkspacePanel` switches `<aside data-testid="call-workspace-panel">` to `.animate-panel-collapse-right` (`closing={true}`) before unmounting and restoring `workspace-collapsed-panel` on `animationend` (or `340ms` fallback).
- **REQ-4 (Mutual Exclusion & Reduced Motion):** Switching from an open panel to the opposite panel collapses the active panel first and opens the target panel once the close completes (or switches immediately when `prefers-reduced-motion: reduce` matches).
- **REQ-5 (Clean Timer Cleanup on Leave/Unmount):** Leaving the call or unmounting `JoinPage` clears any pending close fallback timer cleanly.

---

## 4. Edge Cases & Error Handling

- **Repeated close clicks:** `.animate-panel-collapse-*` sets `pointer-events: none` and `JoinPage` ignores duplicate close requests while `closingSidebar !== 'none'`.
- **Rapid sidebar switch:** Clicking the opposite toggle while already closing updates `pendingSidebarRef` without starting a duplicate timer.
- **Artifact arrives while Workspace is closing:** `workspaceBadgeCount` increments if an unseen artifact arrives while `closingSidebar === 'workspace'`.

---

## 5. Acceptance Criteria

1. Closing either panel plays the reverse bubble-collapse animation from `1` down to `0.12` and `1rem` to `9999px` toward `left center` (Transcript) or `right center` (Workspace) before restoring the circular button.
2. Reduced-motion mode disables the CSS animation and transitions immediately.
3. Frontend typecheck, lint, and tests (including updated sidebar close assertions) pass.
