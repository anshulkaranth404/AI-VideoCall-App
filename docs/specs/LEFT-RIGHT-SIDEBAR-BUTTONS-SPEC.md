# Left Transcript & Right Workspace Sidebar Buttons — Specification

## 1. Goal & Scope

### Goal
Split the in-call sidebars and their triggers so that:
- A small circular **Transcript** button sits just to the **left** of the video grid and opens/closes the **Transcript** sidebar on the **left** side of the videos.
- A small circular **Workspace** button sits just to the **right** of the video grid and opens/closes the **Workspace** sidebar on the **right** side of the videos.

### Non-Goals
- No changes to backend signaling, session storage, artifact generation, or transcript streaming protocols.
- No changes to `SessionsPage` history view or `ControlDock` (bottom dock remains free of workspace/transcript buttons).
- No changes to `VideoGrid` internal tile layout beyond accommodating the flanking circular buttons / sidebars in `call-stage`.

---

## 2. Interfaces & Data Contracts

### `CallWorkspacePanel` (`frontend/src/components/CallWorkspacePanel.tsx`)
- Continues to accept `open`, `sessionId`, `startedAt`, `participants`, `artifacts`, `transcript`, `onClose`, and `onDismissArtifact`.
- Renders the **Workspace** artifacts view on the **right** side of `call-stage` (no longer needs the internal `Workspace` / `Transcript` tab switcher, as Transcript has its own dedicated left sidebar).
- Preserves Markdown copy/download export buttons (exporting full session including `artifacts` and `transcript`) and the close (`X`) button.

### `CallTranscriptPanel` (`frontend/src/components/CallTranscriptPanel.tsx`)
New dedicated sidebar component (or shared sidebar layout) for the left-side transcript view:
```ts
interface CallTranscriptPanelProps {
  open: boolean;
  transcript: TranscriptEntry[];
  onClose: () => void;
}
```
- Renders `<aside data-testid="call-transcript-panel" aria-label="Call Transcript" ...>` when `open` is `true`, and `null` when `false`.
- Contains a header ("Live Transcript" + close button `aria-label="Close transcript panel"`) and an isolated scrollable list (`data-testid="transcript-scroll"`) that auto-scrolls to the latest entry when open.

### `JoinPage` (`frontend/src/pages/JoinPage.tsx`)
- Manages independent boolean state for both sidebars:
  - `transcriptOpen` (default `false`)
  - `workspaceOpen` (default `false`)
  - `workspaceBadgeCount` (increments on new unseen artifacts while `workspaceOpen === false`, resets to `0` when opened)
- Renders inside `data-testid="call-stage"` in horizontal flex order:
  1. **Left slot**: `CallTranscriptPanel` (when `transcriptOpen` is `true`) OR the small circular Transcript button (`data-testid="transcript-toggle-button"`) when collapsed.
  2. **Center slot**: `VideoGrid` (`flex-1 min-w-0 min-h-0`).
  3. **Right slot**: `CallWorkspacePanel` (when `workspaceOpen` is `true`) OR the small circular Workspace button (`data-testid="workspace-collapsed-panel"`) when collapsed.

---

## 3. Behavioural Requirements

- **REQ-1 (Circular Transcript Button on Left):** In the active call view (`call-stage`), when the transcript sidebar is closed, a small circular button (`rounded-full`, e.g. `h-10 w-10`) with a transcript icon (`MessageSquareText` or `FileText` from `lucide-react`) is rendered immediately to the left of the video grid, vertically centered.
- **REQ-2 (Circular Workspace Button on Right):** In the active call view (`call-stage`), when the workspace sidebar is closed, a small circular button (`rounded-full`, e.g. `h-10 w-10`) with the `Layers` icon is rendered immediately to the right of the video grid, vertically centered. If `workspaceBadgeCount > 0`, a small circular count badge is displayed on the button.
- **REQ-3 (Left Button Opens Left Sidebar):** Clicking the left Transcript button opens `CallTranscriptPanel` on the **left** side of the video grid (prior to the video container in DOM/flex order). Clicking its close button closes it and restores the circular Transcript button.
- **REQ-4 (Right Button Opens Right Sidebar):** Clicking the right Workspace button opens `CallWorkspacePanel` on the **right** side of the video grid (after the video container in DOM/flex order) and clears `workspaceBadgeCount`. Clicking its close button closes it and restores the circular Workspace button.
- **REQ-5 (Independent Operation & Viewport Lock):** Both sidebars can be opened or closed independently (including both open simultaneously). `active-call-view` remains `h-screen overflow-hidden`, and scrolling remains isolated inside each sidebar's scroll container (`transcript-scroll` / `workspace-artifacts-scroll`).
- **REQ-6 (Clean Reset on Leave):** Leaving the call resets `transcriptOpen` and `workspaceOpen` to `false` and `workspaceBadgeCount` to `0`.

---

## 4. Edge Cases & Error Handling

- **Empty states:** When `transcript` is empty, `CallTranscriptPanel` displays the empty-state message ("Live speech transcription from participants and the AI assistant will appear here."). When `artifacts` is empty, `CallWorkspacePanel` displays its existing empty-state message.
- **Narrow viewports:** Sidebars use `w-[min(92vw,24rem)] shrink-0` (or `min-w-0` on the center video container) so the layout does not break or overflow vertically.
- **Badge overflow:** If `workspaceBadgeCount > 0`, the badge on the circular workspace button remains legible without distorting the circular button shape (e.g., positioned at `-top-1 -right-1`).

---

## 5. Acceptance Criteria

1. In active call view, the Transcript trigger is a small circular button just to the left of the video grid, and the Workspace trigger is a small circular button just to the right of the video grid.
2. Clicking the left button opens the Transcript sidebar on the left of the videos; clicking the right button opens the Workspace sidebar on the right of the videos.
3. Both sidebars can be open at the same time, and each closes independently back to its circular button.
4. `tsc --noEmit` and `eslint` pass cleanly, and unit/integration tests cover `REQ-1` through `REQ-6`.
