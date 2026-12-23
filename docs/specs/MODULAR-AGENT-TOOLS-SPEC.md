# Modular Agent Tools, Drop-In MCP Discovery, Live Transcript & Session Insights — Specification

> **Status:** Approved  
> **Target Models:** Live Voice/Vision (`GEMINI_MODEL`, default `gemini-3.8-live`), Transcript Evaluation & Key Ideas (`GEMINI_TEXT_MODEL`, default `gemini-4-hydrogen`)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
1. **Domain-Agnostic Modular Tool & Drop-In MCP Platform (`backend/`):**
   - Unified `ToolRegistry` combining built-in call-level tool modules and dynamically discovered MCP servers (`@modelcontextprotocol/sdk` over `stdio` and `Streamable HTTP/SSE`).
   - Automatic folder discovery from `MCP_MODULES_DIR` (default `../mcp-servers`): dropping a folder containing `mcp.json` surfaces its MCP tools, optional `autoDisplayTools`, and optional `instructionsHint` to Gemini Live; deleting the folder removes them cleanly with zero impact on backend/frontend operation or tests.
   - Optional secondary config file (`MCP_CONFIG_PATH`) for remote HTTP/SSE MCP endpoints without local folders.
2. **Self-Contained Drop-In Example Module (`mcp-servers/it-incidents/`):**
   - Zero-dependency Node ESM standard MCP JSON-RPC 2.0 `stdio` server + `data.mjs` + `mcp.json` + standalone `server.test.mjs`, completely isolated outside `backend/` and `frontend/`.
3. **Generic Shared Call Workspace & Artifact Surfacing (`frontend/` + `backend/`):**
   - Collapsible side panel with 3 generic tabs (**Transcript**, **Summary & Ideas**, **Artifacts**) synced via Socket.IO.
   - Completely domain-agnostic `CallArtifact` contract & card renderer (badges, key-value fields, summary, markdown body) populated either deterministically via configured `autoDisplayTools` or ad-hoc via the built-in `present_artifact` tool.
4. **Always-On Hybrid Transcript, Efficient `gemini-4-hydrogen` Insights & Local Persistence:**
   - Browser Web Speech API (`SpeechRecognition`) captures per-participant human speech from call start (even before AI joins); Gemini Live `outputAudioTranscription` captures AI speech into the same room transcript.
   - Mid-call AI invite seeds a bounded snapshot of prior transcript lines into the agent's initial context.
   - On-demand **Summary & Key Ideas** (UI button + agent voice tool) AND **automatic transcript finalization + Summary & Key Ideas generation on call end** using `gemini-4-hydrogen` with pre-compaction, single-pass JSON schema, and incremental delta evaluation.
   - Atomic JSON session persistence (`backend/data/sessions/`) + REST API + `/sessions` history page with Markdown export.

### 1.2 Explicit Non-Goals
- Any domain-specific (e.g., IT Incident) code, types, labels, fixtures, or files inside `backend/` or `frontend/`.
- Multiple simultaneous AI participants or selectable personas/profiles.
- In-call UI for toggling tools or adding MCP endpoints at runtime.
- External DB containers (persistence uses atomic local JSON files behind a `SessionStore` interface).

---

## 2. Architecture & Folder Layout

### 2.1 Repository Layout (Strict Separation of Concerns)

```text
AI-VIDCALL/
├── mcp-servers/                              # Drop-in modular MCP root (delete any subfolder or entire folder safely)
│   └── it-incidents/                         # 100% self-contained MCP module (ONLY place IT incidents exist)
│       ├── mcp.json                          # Manifest: id, name, enabled, stdio command/args, autoDisplayTools, instructionsHint
│       ├── data.mjs                          # Sample past IT incidents & resolutions
│       ├── server.mjs                        # Zero-dependency standard MCP JSON-RPC 2.0 stdio server
│       └── server.test.mjs                   # Standalone Node test verifying the MCP server independently
├── backend/                                  # 100% domain-agnostic
│   ├── src/
│   │   ├── config/env.ts                     # + GEMINI_TEXT_MODEL, MCP_MODULES_DIR, MCP_CONFIG_PATH, SESSION_DATA_DIR, AI_TOOL_TIMEOUT_MS
│   │   ├── logging/logger.ts                 # + 'ai.tools', 'ai.mcp', 'session.store', 'session.insights'
│   │   ├── tools/
│   │   │   ├── types.ts                      # AgentToolDefinition, AgentToolModule, ToolExecutionContext, ToolStatusEvent
│   │   │   ├── ArtifactMapper.ts             # Generic MCP JSON/envelope -> CallArtifact mapper
│   │   │   ├── ToolRegistry.ts               # Unified module registry, Gemini FunctionDeclarations, timeout/cancel, autoDisplay
│   │   │   └── modules/
│   │   │       ├── TranscriptInsightsModule.ts # get_conversation_transcript, generate_summary_and_ideas
│   │   │       └── ArtifactsModule.ts        # present_artifact
│   │   ├── mcp/
│   │   │   ├── McpConfig.ts                  # Scans MCP_MODULES_DIR/*/mcp.json + optional MCP_CONFIG_PATH, ${ENV} substitution
│   │   │   └── McpClientManager.ts           # @modelcontextprotocol/sdk Client (stdio + Streamable HTTP/SSE), graceful degradation
│   │   ├── sessions/
│   │   │   ├── types.ts                      # Generic TranscriptEntry, SessionInsights, CallArtifact, CallSession
│   │   │   ├── FileSessionStore.ts           # SessionStore interface + atomic temp->rename JSON store
│   │   │   ├── TranscriptCompactor.ts        # Turn merging, noise dedup, compact serialization, delta slicing
│   │   │   ├── InsightsGenerator.ts          # gemini-4-hydrogen single-pass structured JSON + incremental delta evaluator
│   │   │   └── SessionManager.ts             # Active session lifecycle, mid-call context seed, end-of-call finalize & auto-insights
│   │   ├── ai/GeminiLiveAgent.ts             # tools, outputAudioTranscription, toolCall/Cancellation loop, instructionsHint injection
│   │   ├── ai/AiAgentManager.ts              # Wires ToolRegistry, prompt hints, mid-call transcript seed, tool/transcript callbacks
│   │   ├── signaling/SignalingServer.ts      # Session sync in room:join, transcript/insights/artifact events, /api/sessions REST routes
│   │   └── index.ts                          # Bootstraps stores, MCP discovery, ToolRegistry, graceful shutdown
│   └── tests/                                # All MCP tests use temporary synthetic fixtures in os.tmpdir() (zero dependency on mcp-servers/)
└── frontend/                                 # 100% domain-agnostic
    ├── vite.config.ts                        # + '/api' proxy -> backendTarget
    └── src/
        ├── App.tsx                           # + '/sessions' route
        ├── audio/BrowserTranscriber.ts       # Web Speech API continuous per-peer STT + mute-aware pause/resume
        ├── webrtc/signaling.ts               # Generic session/transcript/insights/artifact/tool-status types & events
        ├── utils/sessionMarkdown.ts          # Deterministic Markdown formatter + copy/download export
        ├── components/
        │   ├── CallWorkspacePanel.tsx        # Collapsible Transcript | Summary & Ideas | Artifacts drawer
        │   ├── AiAgentTile.tsx               # Subtle tool-running status pill
        │   ├── ControlDock.tsx               # Workspace drawer button + unread badge
        │   └── Header.tsx                    # Link to /sessions
        └── pages/
            ├── JoinPage.tsx                  # BrowserTranscriber + workspace sync + auto-open Artifacts on arrival
            └── SessionsPage.tsx              # Past sessions browser, live finalizing indicator, Markdown export, delete
```

---

## 3. Interfaces & Data Contracts

### 3.1 New Backend Environment Configuration (`AppConfig`)

| Variable | Type | Default | Constraints / Notes |
| --- | --- | --- | --- |
| `GEMINI_TEXT_MODEL` | `string` | `'gemini-4-hydrogen'` | Non-empty Gemini model for transcript evaluation & key ideas |
| `MCP_MODULES_DIR` | `string` | `'../mcp-servers'` | Directory scanned for `<subdir>/mcp.json` modules (missing directory is a clean no-op) |
| `MCP_CONFIG_PATH` | `string \| undefined` | `undefined` | Optional JSON file listing additional remote HTTP/SSE MCP servers |
| `SESSION_DATA_DIR` | `string` | `'./data/sessions'` | Directory for persisted session JSON files |
| `AI_TOOL_TIMEOUT_MS` | `number` | `15000` | Integer `1000..120000`; per-tool execution timeout |

### 3.2 Drop-In Module Manifest (`<MCP_MODULES_DIR>/<folder>/mcp.json`)

```json
{
  "id": "example_module",
  "name": "Example Knowledge Base",
  "enabled": true,
  "transport": "stdio",
  "command": "node",
  "args": ["./server.mjs"],
  "autoDisplayTools": ["get_record"],
  "instructionsHint": "Optional instructions appended to the agent prompt when connected."
}
```

- Relative `args` paths (starting with `./` or `../`) and `cwd` resolve automatically against the module's own directory (`<MCP_MODULES_DIR>/<folder>`).
- Remote HTTP/SSE manifests are also supported (`transport: "http"`, `url`, optional `headers` with `${ENV_VAR}` substitution).
- All `instructionsHint` strings from **connected** MCP modules are appended dynamically to Gemini Live's `systemInstruction`—if a module folder is deleted or disabled, its hint and tools disappear completely.

### 3.3 Generic Domain Types (Backend & Frontend Shared Contract)

```ts
export interface TranscriptEntry {
  id: string;
  speakerId: string;        // peerId or 'ai-agent'
  speakerName: string;      // human displayName or 'Gemini'
  speakerRole: 'human' | 'ai';
  text: string;
  timestamp: number;        // Unix ms
}

export interface SessionInsights {
  summary: string;
  keyTopics: string[];
  decisions: string[];
  actionItems: Array<{ owner?: string; task: string }>;
  ideas: string[];
  generatedAt: number;
  basedOnEntryCount: number;
  lastEntryId: string | null;
}

export interface ArtifactBadge {
  label: string;
  tone?: 'neutral' | 'info' | 'warning' | 'danger' | 'success';
}

export interface CallArtifact {
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  badges?: ArtifactBadge[];
  sourceTool: string;
  summary?: string;
  fields?: Array<{ label: string; value: string }>;
  bodyMarkdown?: string;
  rawData?: Record<string, unknown>;
  createdAt: number;
}

export interface CallSession {
  sessionId: string;
  roomId: string;
  status: 'active' | 'finalizing' | 'ended';
  startedAt: number;
  endedAt: number | null;
  participants: string[];
  transcript: TranscriptEntry[];
  insights: SessionInsights | null;
  artifacts: CallArtifact[];
}

export interface ToolStatusEvent {
  callId: string;
  toolName: string;
  displayName: string;
  status: 'running' | 'completed' | 'error' | 'cancelled';
  message?: string;
}
```

### 3.4 Generic Artifact Auto-Mapping (`ArtifactMapper`)
When a tool configured in `autoDisplayTools` returns JSON (via MCP `content[].text` or `structuredContent`):
1. If the payload contains a generic `_artifact` object (`{ kind, title, subtitle, badges, summary, fields, bodyMarkdown }`), `ArtifactMapper` maps it directly into a `CallArtifact` (stripping `_artifact` or preserving clean `rawData`).
2. Otherwise, `ArtifactMapper` generically derives `title` (`title ?? name ?? id ?? toolDisplayName`), maps top-level primitive properties into `fields`, and renders nested objects/arrays cleanly as `bodyMarkdown`.

### 3.5 Efficient `gemini-4-hydrogen` Transcript Evaluation Strategy (`TranscriptCompactor` + `InsightsGenerator`)
1. **Deterministic Pre-Compaction (`TranscriptCompactor`):**
   - Drops empty/whitespace entries, deduplicates identical consecutive lines from the same speaker, merges consecutive turns by the same speaker within 5 seconds, and encodes lines compactly as `[HH:MM] Speaker (AI?): text`.
2. **Single-Pass Structured Output (`InsightsGenerator`):**
   - Calls `ai.models.generateContent` with `model: config.GEMINI_TEXT_MODEL` (`gemini-4-hydrogen`), `responseMimeType: 'application/json'`, explicit `responseSchema` for `{ summary, keyTopics, decisions, actionItems, ideas }`, and `maxOutputTokens: 1024`.
3. **Incremental Delta Evaluation:**
   - When `existingInsights` exists and `transcript.length > existingInsights.basedOnEntryCount` (and `lastEntryId` matches), sends only the compact `existingInsights` JSON + newly added delta lines (`basedOnEntryCount..end`) rather than re-processing the full call history.
4. **Skip-When-Clean & Concurrency Mutex:**
   - If `existingInsights` already covers the latest `lastEntryId`, returns cached insights immediately with zero API calls.
   - Concurrent triggers share one in-flight promise.

### 3.6 End-of-Call Finalization Flow (`SessionManager.finalizeActiveSession`)
When the last human participant leaves (`onRoomEmpty`):
1. Immediately transitions the active session to `status: 'finalizing'`, sets `endedAt`, and persists the complete transcript + artifacts atomically to disk first.
2. If `transcript.length > 0` and insights are missing or stale relative to the final transcript, invokes `InsightsGenerator` (using incremental delta if partial insights already exist) to produce the final Summary & Key Ideas.
3. Persists the updated `insights` and sets `status: 'ended'` atomically on disk.
4. `/sessions` automatically polls/refreshes any session currently in `status: 'finalizing'` until it transitions to `'ended'`.

### 3.7 Socket.IO & REST Additions
- **Socket.IO Client -> Server:**
  - `room:join` ack adds `{ sessionId, transcript, insights, artifacts }`.
  - `transcript:entry` (ack) `{ text: string, timestamp?: number }` -> `{ entry: TranscriptEntry }`.
  - `session:generate-insights` (ack) `{}` -> `{ insights: SessionInsights }`.
  - `session:dismiss-artifact` (ack) `{ artifactId: string }` -> `{ artifactId: string }`.
- **Socket.IO Server -> Client Broadcasts:**
  - `transcript:entry`, `session:insights`, `session:artifact`, `session:artifact-removed`, `ai:tool-status`.
- **REST (`SignalingServer`):**
  - `GET /api/sessions` -> `{ sessions: CallSessionSummary[] }` (newest first).
  - `GET /api/sessions/:sessionId` -> `{ session: CallSession }` (`400` invalid ID, `404` missing).
  - `DELETE /api/sessions/:sessionId` -> `{ deleted: true }` (`409` if active/finalizing, `404` missing).
  - `GET /health` adds `loadedTools`, `mcpServers: Array<{ id, name, connected, toolCount }>`.

---

## 4. Behavioural Requirements (`REQ-1` – `REQ-12`)

### Backend Requirements (100% Domain-Agnostic)
- **`REQ-1` — Config & Logger Extensions:** `loadConfig` validates `GEMINI_TEXT_MODEL` (default `'gemini-4-hydrogen'`), `MCP_MODULES_DIR` (default `'../mcp-servers'`), optional `MCP_CONFIG_PATH`, `SESSION_DATA_DIR` (default `'./data/sessions'`), and `AI_TOOL_TIMEOUT_MS` (default `15000`). Adds `'ai.tools'`, `'ai.mcp'`, `'session.store'`, `'session.insights'` to `BACKEND_COMPONENTS` with zero `console.*` in `backend/src/`.
- **`REQ-2` — Modular `ToolRegistry` & Generic `ArtifactMapper`:** Registers `AgentToolModule`s, collects `instructionsHint`s, converts schemas to Gemini `FunctionDeclaration[]`, executes calls with `AI_TOOL_TIMEOUT_MS` & `AbortSignal`, catches/formats errors cleanly, and auto-maps `autoDisplay` tool results into generic `CallArtifact`s.
- **`REQ-3` — Drop-In Folder MCP Discovery & `McpClientManager`:** Scans `MCP_MODULES_DIR` for `<subdir>/mcp.json` (plus optional `MCP_CONFIG_PATH`), validates manifests with Zod & `${ENV_VAR}` substitution, connects via `@modelcontextprotocol/sdk` (`stdio` and `Streamable HTTP/SSE`), namespaces tools (`<serverId>__<toolName>`), flags `autoDisplayTools`, degrades gracefully when `MCP_MODULES_DIR` is missing/empty or a server fails to connect, and cleans up transports on shutdown. Tested strictly with synthetic temporary MCP folders in `os.tmpdir()`.
- **`REQ-4` — Atomic `FileSessionStore` & `SessionManager`:** Persists `CallSession` atomically (`*.tmp -> rename`), validates UUID `sessionId` against traversal, creates active session on first peer join, appends human/AI transcripts & artifacts, creates bounded mid-call context snapshots (last 30 entries / 6,000 chars), coalesces concurrent insights calls, and runs `finalizeActiveSession()` on `onRoomEmpty` (persisting transcript immediately, auto-generating final insights via delta evaluation, then marking `'ended'`).
- **`REQ-5` — `TranscriptCompactor`, `InsightsGenerator` (`gemini-4-hydrogen`) & Built-In Modules:**
  - `TranscriptCompactor` merges consecutive same-speaker utterances, deduplicates noise, and builds compact full or incremental delta prompts.
  - `InsightsGenerator` calls `gemini-4-hydrogen` (`config.GEMINI_TEXT_MODEL`) in a single structured JSON pass (`summary`, `keyTopics`, `decisions`, `actionItems`, `ideas`), supports incremental delta updates, and returns cached insights when clean.
  - Built-in `TranscriptInsightsModule` (`get_conversation_transcript`, `generate_summary_and_ideas`) and `ArtifactsModule` (`present_artifact`).
- **`REQ-6` — `GeminiLiveAgent` Tool Calling & AI Output Transcription:** Passes registered `FunctionDeclaration[]`, enables `outputAudioTranscription: {}`, appends active MCP `instructionsHint`s + optional mid-call transcript seed to `systemInstruction`, executes `toolCall` with watchdog pause & `sendToolResponse`, honors `toolCallCancellation` via `AbortController`, and emits finalized AI transcript lines per turn.
- **`REQ-7` — `AiAgentManager`, `SignalingServer` & `index.ts` Wiring:** Connects `ToolRegistry`, `McpClientManager`, and `SessionManager` into `AiAgentManager` and `SignalingServer` (Socket.IO events, `room:join` state sync, `/api/sessions*` REST routes, extended `/health`, and graceful shutdown).

### Drop-In Standalone MCP Module Requirement (Strictly Isolated Outside `backend/` & `frontend/`)
- **`REQ-8` — Self-Contained `mcp-servers/it-incidents/` Module:** Ships `mcp.json`, `data.mjs`, `server.mjs` (zero-dependency Node ESM standard MCP JSON-RPC 2.0 `stdio` server exposing `list_incidents`, `search_incidents`, `get_incident` with generic `_artifact` payload hints), and `server.test.mjs`. Verified end-to-end with `@modelcontextprotocol/sdk` client AND verified that removing/omitting `mcp-servers/it-incidents/` leaves `backend/` and `frontend/` completely unaffected.

### Frontend Requirements (100% Domain-Agnostic)
- **`REQ-9` — `BrowserTranscriber` (Web Speech API):** Captures continuous human speech per peer (`lang: 'en-IN'`, `continuous: true`, `interimResults: true`), auto-restarts on `onend`, pauses while local mic is muted, emits finalized non-empty lines to `SignalingClient.sendTranscriptEntry`, and degrades cleanly on unsupported browsers.
- **`REQ-10` — `CallWorkspacePanel`, `AiAgentTile` Tool Pill & `ControlDock`:** Collapsible right drawer with **Transcript**, **Summary & Ideas**, and generic **Artifacts** tabs + Copy/Download Markdown export; subtle tool-running indicator on `AiAgentTile`; workspace toggle with unread badge on `ControlDock`; full Socket.IO sync and auto-open Artifacts tab in `JoinPage`.
- **`REQ-11` — `/sessions` History Page, Vite `/api` Proxy & Navigation:** Proxies `'/api'` in `vite.config.ts`, routes `/sessions` in `App.tsx`, renders `SessionsPage` (list, detail tabs for Transcript / Summary & Ideas / Artifacts, auto-refresh while `'finalizing'`, Markdown export, delete ended sessions), and links from `Header` / `LandingPage` & `JoinPage` lobby.
- **`REQ-12` — Full Verification Gate, Zero-Coupling Audit & Docker Packaging:**
  - Verify zero occurrences of domain-specific incident identifiers/files inside `backend/` and `frontend/`.
  - All `backend/`, `frontend/`, and `mcp-servers/it-incidents/` tests pass with `REQ-N` traceability; `typecheck`, `lint`, and `build` pass cleanly.
  - `backend/Dockerfile` prepares `/app/data/sessions` (owned by `node:node`) and supports optional volume mount of `/app/mcp-servers` without bundling any domain-specific MCP module.

---

## 5. Edge Cases & Error Handling

| Area | Edge Case / Failure Mode | Required Handling |
| --- | --- | --- |
| **Deleted MCP Folder** | `mcp-servers/it-incidents/` or entire `mcp-servers/` is deleted | Backend logs `info`, boots cleanly with built-in modules only, zero errors in runtime or backend/frontend tests. |
| **Failing External MCP** | An MCP module's process crashes, times out, or HTTP endpoint is down | Logged under `ai.mcp`, marked `connected: false` in `/health`, skipped without blocking startup or other MCPs. |
| **Tool Timeout / Error** | Tool throws or exceeds `AI_TOOL_TIMEOUT_MS` | Aborted cleanly, emits `ai:tool-status` (`error`), returns `{ error }` via `sendToolResponse` so Gemini Live informs participants without hanging turn lock. |
| **Barge-In Mid-Tool** | User barges in (`toolCallCancellation` or local barge-in) while a tool runs | `AbortController` cancels in-flight call, stale response is discarded, turn unlocks cleanly to `listening`. |
| **Call End Evaluation** | User leaves and immediately opens `/sessions` while `gemini-4-hydrogen` is still evaluating | Transcript is persisted immediately under `status: 'finalizing'`; `/sessions` displays transcript right away + a subtle "Generating summary & key ideas..." indicator and refreshes automatically once `status: 'ended'`. |
| **Call End API Error** | `GEMINI_API_KEY` missing or `gemini-4-hydrogen` fails on call end | Transcript & artifacts remain safely saved on disk; session still transitions to `status: 'ended'` with error logged cleanly. |
| **Browser STT Unsupported / Muted** | Firefox/denied mic recognition or local mic muted | Non-blocking notice in Transcript tab when unsupported; paused cleanly while muted; AI & remote transcripts continue unaffected. |
| **Path Traversal / Partial Writes** | Malformed `:sessionId` or crash mid-write | Strict UUID validation (`400`); atomic temp-file + `rename` prevents corrupt JSON files. |

---

## 6. Acceptance Criteria

1. Approved specification saved to `docs/specs/MODULAR-AGENT-TOOLS-SPEC.md`.
2. Strict one-requirement-at-a-time **Red -> Green -> Refactor** TDD covering `REQ-1`..`REQ-12`.
3. Deleting `mcp-servers/it-incidents/` removes IT Incident tools and prompt hints completely with **zero** errors in backend startup, frontend rendering, or `backend`/`frontend` test suites.
4. With `mcp-servers/it-incidents/` present, the backend discovers it automatically, connects over standard MCP `stdio`, answers past-incident questions, and deterministically pushes a rich card into all participants' Artifacts panel when asked to bring up a specific incident.
5. Human speech (browser Web Speech API) and AI speech (Gemini Live `outputAudioTranscription`) stream into the unified transcript; ending a call persists the transcript and automatically generates Summary & Key Ideas using `gemini-4-hydrogen` with compaction + single-pass JSON + incremental delta optimization; past sessions are viewable and exportable at `/sessions`.
6. Full `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build` pass in both `backend/` and `frontend/`, plus `node --test mcp-servers/it-incidents/server.test.mjs`.
