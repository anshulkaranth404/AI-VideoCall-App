# Multi-Agent Setup, Configuration & Simultaneous Live Call Agents — Specification

> **Status:** Approved / Implemented  
> **Target Models:** Live Voice/Vision (`GEMINI_MODEL`)  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
1. **Profile Menu & `/agents` Configuration Workspace (`frontend/`):**
   - Add an **Agents** menu item to the profile dropdown in `Header.tsx` routing to `/agents`.
   - Provide **Personal** and **Team** top-level scope tabs, a left sidebar listing configured agents as selectable tabs (plus **+ New Agent**), and a central main configuration pane.
   - Allow configuring each agent with:
     - **Name / Designation** (single field supporting personal names like `Lydia` or role designations like `Audit Agent`).
     - **Voice** (Gemini Live prebuilt voice selector: `default`, `Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`).
     - **Custom Prompt** (layered onto core live-call system instructions).
     - **Tools & MCPs** (checkboxes across built-in tools, server-level MCPs, and scoped remote HTTP/SSE MCPs, plus an inline **+ Add MCP** flow backed by the unified Personal/Team MCP library).
2. **Scoped Agent Persistence & RBAC (`backend/`):**
   - Persist Personal agents per user (`backend/data/agents/personal/<userId>.json`) and Team agents per team (`backend/data/agents/team/<teamId>.json`) behind `AgentStore` / `FileAgentStore` using `AtomicJsonFile`.
   - Enforce strict scope isolation and RBAC: Personal agents belong to the user; Team agents can be managed by Team Owners (for their team) and Admins, viewed read-only by Team Members, and show a "No team assigned" notice when a user has no team.
3. **Simultaneous Multi-Agent Live Call Runtime (`backend/` + `frontend/`):**
   - Support inviting up to **3** agents concurrently into the same room, each running an independent `GeminiLiveAgent` session, scoped `ToolRegistry`, Mediasoup audio producer (unique `peerId` and SSRC), `AiAgentTile`, and transcript speaker attribution.
   - Enforce strict meeting-scope isolation: Personal Meetings may invite Personal agents; Team Meetings may invite Team agents. If no custom agents exist in that scope (or auth is disabled), provide the built-in **AI Assistant** fallback.
   - Coordinate multi-agent turn-taking with name-addressed responses (when 2+ agents are active), cross-agent transcript sharing in `[Meeting context]`, and a room-level speaking lock preventing simultaneous AI audio overlap.
   - Ensure each agent introduces itself naturally upon joining based on its Name/Designation (e.g., `"Hi, I'm Lydia..."` vs `"Hello, I'm your Audit Agent..."`).

### 1.2 Explicit Non-Goals
- Routing raw audio from one AI agent into another AI agent's audio input (agents observe each other via `[Meeting context]` transcript updates only).
- Agent-private MCP server storage isolated from Personal Settings / Team Control (remote MCPs added via `/agents` live in the unified Personal or Team MCP library).
- Mid-call hot-reloading of an already-active agent's prompt, voice, or tool checkboxes (edits take effect the next time that agent is invited).
- External database dependencies (persistence uses local atomic JSON files).

---

## 2. Interfaces & Data Contracts

### 2.1 Agent Config & Store (`backend/src/agents/types.ts`, `AgentStore.ts`, `FileAgentStore.ts`)

```ts
export type AgentScope = 'personal' | 'team';

export const AGENT_VOICES = ['default', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'] as const;
export type AgentVoice = (typeof AGENT_VOICES)[number];

export const MAX_AGENTS_PER_OWNER = 20;
export const MAX_SIMULTANEOUS_AGENTS_PER_ROOM = 3;
export const FALLBACK_AGENT_ID = 'default-assistant';

export interface AgentConfigRecord {
  agentId: string;
  scope: AgentScope;
  ownerId: string; // userId for 'personal', teamId for 'team'
  name: string; // Name / Designation (1..80 trimmed chars)
  customPrompt: string; // 0..8000 chars
  voice: AgentVoice;
  enabledBuiltInTools: BuiltInToolId[];
  enabledServerMcpIds: string[];
  enabledToolConfigIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentSummary {
  agentId: string;
  scope: AgentScope;
  name: string;
  voice: AgentVoice;
  isFallback?: boolean;
}
```

- `AgentStore` interface:
  - `listAgents(scope: AgentScope, ownerId: string): Promise<AgentConfigRecord[]>`
  - `getAgent(scope: AgentScope, ownerId: string, agentId: string): Promise<AgentConfigRecord | null>`
  - `createAgent(input: Omit<AgentConfigRecord, 'agentId' | 'createdAt' | 'updatedAt'> & { now: number }): Promise<AgentConfigRecord>`
  - `updateAgent(scope: AgentScope, ownerId: string, agentId: string, patch: Partial<Pick<AgentConfigRecord, 'name' | 'customPrompt' | 'voice' | 'enabledBuiltInTools' | 'enabledServerMcpIds' | 'enabledToolConfigIds'>> & { now: number }): Promise<AgentConfigRecord>`
  - `deleteAgent(scope: AgentScope, ownerId: string, agentId: string): Promise<boolean>`
- `FileAgentStore` persists `<AGENT_DATA_DIR>/personal/<userId>.json` and `<AGENT_DATA_DIR>/team/<teamId>.json` via `AtomicJsonFile`.

### 2.2 REST API Endpoints (`backend/src/signaling/SignalingServer.ts`)

1. **`GET /api/agents/catalog`** (authenticated or open when auth disabled):
   - Response `200`:
     ```json
     {
       "builtInTools": [
         { "id": "generate_card", "name": "Card Generation", "description": "..." },
         { "id": "summarize_transcript", "name": "Transcript Summary", "description": "..." }
       ],
       "serverMcps": [
         { "id": "it-incidents", "name": "IT Incidents", "connected": true, "toolCount": 3 }
       ],
       "voices": ["default", "Puck", "Charon", "Kore", "Fenrir", "Aoede"]
     }
     ```
2. **Personal Agents (requires authenticated user + `personal:manage_settings`)**:
   - `GET /api/me/agents` -> `{ agents: AgentConfigRecord[] }`
   - `POST /api/me/agents` -> `{ agent: AgentConfigRecord }` (`201`)
   - `PATCH /api/me/agents/:agentId` -> `{ agent: AgentConfigRecord }` (`200`)
   - `DELETE /api/me/agents/:agentId` -> `{ ok: true }` (`200`)
3. **Team Agents**:
   - `GET /api/teams/:teamId/agents` -> `{ agents: AgentConfigRecord[], canEdit: boolean }`
     - Allowed for `admin`, `owner` of `:teamId`, or `member` of `:teamId`. `canEdit` is `true` for `admin` and `owner` of `:teamId`, `false` for `member`.
   - `POST /api/teams/:teamId/agents` -> `{ agent: AgentConfigRecord }` (`201`, requires `admin` or `owner` of `:teamId` with `team:manage_tools` / `team:manage_settings`)
   - `PATCH /api/teams/:teamId/agents/:agentId` -> `{ agent: AgentConfigRecord }` (`200`, same write check)
   - `DELETE /api/teams/:teamId/agents/:agentId` -> `{ ok: true }` (`200`, same write check)
4. **Room Available & Active Agents**:
   - `GET /api/rooms/:roomId/agents` -> `{ scope: 'personal' | 'team', maxSimultaneous: 3, available: AgentSummary[], active: ActiveAiAgentInfo[] }`
   - Resolves the room's `meetingType` and `teamId` / `ownerUserId` from `RoomRegistry`.
   - Strictly returns only Personal agents (for `personal` rooms) or Team agents (for `team` rooms). If no custom agents exist in that scope (or auth is disabled), `available` contains `[ { agentId: 'default-assistant', scope, name: 'AI Assistant', voice: 'default', isFallback: true } ]`.

### 2.3 Multi-Agent Runtime & Signaling (`RoomStore.ts`, `AiAgentManager.ts`, `GeminiLiveAgent.ts`, `RoomRegistry.ts`, `SignalingServer.ts`, `frontend/src/webrtc/signaling.ts`)

```ts
export interface ActiveAiAgentInfo {
  agentId: string;
  peerId: string; // e.g. 'ai-agent' for single fallback or 'ai-agent:<agentId>'
  name: string;
  voice: AgentVoice;
  state: AiAgentState;
  message?: string;
}
```

- **Socket.IO Events (backward-compatible with existing single-agent payloads)**:
  - `ai:invite` (`payload?: { agentId?: string }`):
    - Requires room permission `ai:invite`.
    - Ack: `{ state: AiAgentState, agent: ActiveAiAgentInfo, agents: ActiveAiAgentInfo[] }`.
  - `ai:remove` (`payload?: { agentId?: string }`):
    - Requires room permission `ai:remove`.
    - If `agentId` is omitted and multiple agents are active, removes all active agents (or the targeted agent when `agentId` is provided).
    - Ack: `{ state: AiAgentState, agents: ActiveAiAgentInfo[] }`.
  - `ai:set-standby` (`payload: { standby: boolean; agentId?: string }`):
    - Requires room permission `ai:configure`.
    - Targets the specified `agentId` (or the sole active agent if omitted; or all active agents if omitted when multiple).
    - Ack: `{ state: AiAgentState, agentId?: string, agents: ActiveAiAgentInfo[] }`.
  - Server broadcast `ai:state`:
    - `{ state: AiAgentState, message?: string, agentId?: string, name?: string, agents: ActiveAiAgentInfo[] }`.
  - Server broadcast `ai:tool-status`:
    - Existing `ToolStatusEvent` plus optional `agentId?: string` and `agentName?: string`.
  - `room:join` ack:
    - Keeps `aiState` (aggregate room AI state) and adds `aiAgents: ActiveAiAgentInfo[]` and `availableAgents: AgentSummary[]`.

- **`GeminiLiveAgent` additions**:
  - `GeminiLiveAgentOptions` accepts:
    - `agentId?: string`
    - `agentName?: string`
    - `customPrompt?: string`
    - `voice?: AgentVoice`
    - `otherActiveAgentNames?: string[]`
    - `speakingCoordinator?: RoomSpeakingCoordinator`
  - When `voice && voice !== 'default'`, `speechConfig` includes:
    ```ts
    speechConfig: {
      languageCode: this.config.GEMINI_LANGUAGE_CODE,
      voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
    }
    ```
  - `RoomSpeakingCoordinator`: room-scoped mutex/turn lock ensuring at most one AI agent holds the speaking floor at any moment.

---

## 3. Behavioural Requirements

- **`REQ-1` (Agent Persistence & Validation):**
  `FileAgentStore` persists Personal and Team agent configs atomically using `AtomicJsonFile`. Creating or updating an agent validates that `name` is 1–80 trimmed characters, `customPrompt` is at most 8000 characters, `voice` is in `AGENT_VOICES`, tool ID arrays contain trimmed strings, and no owner exceeds `MAX_AGENTS_PER_OWNER` (`20`).

- **`REQ-2` (Agent REST API & RBAC Enforcement):**
  `SignalingServer` exposes `/api/agents/catalog`, `/api/me/agents/*`, `/api/teams/:teamId/agents/*`, and `/api/rooms/:roomId/agents`. Personal routes require authentication (`personal:manage_settings`). Team read routes allow `admin`, team `owner`, and team `member` of that team; Team write routes allow only `admin` and team `owner` of that team. Cross-user and cross-team access returns `403`.

- **`REQ-3` (Profile Dropdown Menu & `/agents` Route):**
  `Header.tsx` renders an **Agents** menu item in the signed-in user profile dropdown linking to `/agents`. `App.tsx` registers `<Route path="/agents" element={<AgentsPage />} />`.

- **`REQ-4` (`/agents` Two-Pane Layout & Scope Tabs):**
  `AgentsPage.tsx` renders **Personal** and **Team** tabs at the top. Each scope shows a left sidebar listing saved agents as selectable tabs (with a **+ New Agent** button) and a main center area showing the selected agent's configuration form. On the **Team** tab:
  - Users without a team (`teamId === null` and role !== `'admin'`) see a clear "No team assigned" notice.
  - Team `member` users see Team agents in read-only mode (inputs disabled, save/delete/add hidden).
  - Team `owner` users can create, edit, and delete their team's agents.
  - `admin` users can select a team and manage that team's agents.

- **`REQ-5` (Agent Settings Form & Unified MCP Library):**
  The main editor pane provides:
  - **Name / Designation** input (e.g., `Lydia` or `Audit Agent`).
  - **Voice** dropdown (`default`, `Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`).
  - **Custom Prompt** textarea.
  - **Tools & MCPs** checkbox groups for:
    1. Built-in tools (`generate_card`, `summarize_transcript`).
    2. Server-level MCP servers (from `/api/agents/catalog`).
    3. Scoped remote HTTP/SSE MCPs (from `/api/me/tools` for Personal, `/api/teams/:teamId/tools` for Team).
  - An inline **+ Add MCP** panel (when user has write permission in that scope) that submits to `/api/me/tools` or `/api/teams/:teamId/tools`, refreshes the unified MCP library, and automatically checks the newly added MCP for the currently edited agent.

- **`REQ-6` (System Prompt, Name/Designation Identity & Greeting):**
  `GeminiLiveAgent` composes `systemInstruction` by layering:
  1. Core live-call instructions (strict English `en-IN`, video grid & strict camera-off rule, speaker context attribution).
  2. Agent identity block from `agentName` (instructing the agent of its exact Name/Designation).
  3. User's `customPrompt` (as role/persona/task guidance).
  4. Tool instruction hints (when tools are present).
  5. Multi-agent coordination rules (when 2+ agents are active).
  The initial `GREETING_PROMPT` instructs the agent to introduce itself naturally according to whether `agentName` is a personal name (e.g. `"Hi, I'm Lydia..."`) or a role/designation (e.g. `"Hello, I'm your Audit Agent..."`), rather than hardcoding `"Gemini"`.

- **`REQ-7` (Per-Agent Scoped Tool Registry & Strict Scope Isolation):**
  When inviting an agent, `RoomRegistry` / `AiAgentManager` builds a dedicated `ToolRegistry` containing ONLY:
  - Built-in modules whose tool IDs are in `agent.enabledBuiltInTools`
  - Server-level MCP modules whose server ID is in `agent.enabledServerMcpIds`
  - Remote HTTP/SSE MCP modules whose `configId` is in `agent.enabledToolConfigIds` AND whose `scope`/`ownerId` matches the room's scope (`personal` + room `ownerUserId`, or `team` + room `teamId`).
  For the fallback `AI Assistant`, room-level meeting defaults and room-selected tools apply as before.

- **`REQ-8` (Multi-Agent Room Runtime — Up to 3 Concurrent Agents):**
  `AiAgentManager` manages up to `MAX_SIMULTANEOUS_AGENTS_PER_ROOM = 3` concurrent agent instances per room. Each active agent has its own `GeminiLiveAgent`, `AudioBridge`, `OpusAudioCodec`, `Inbound/Outbound PlainTransport` (or isolated per-agent Mediasoup output producer with unique `peerId` and distinct SSRC), and `ActiveAiAgentInfo`. `handleRoomEmpty()` and `remove()` cleanly tear down all (or targeted) agent resources and Mediasoup producers.

- **`REQ-9` (Room Speaking Lock & Cross-Agent Context Sync):**
  - Agents subscribe only to human audio producers (never to another AI agent's `ai-audio` producer).
  - When any AI agent finishes a spoken turn, its transcript entry (with `speaker: agentName`) is recorded to `SessionManager` and pushed as a `[Meeting context]` update to the other active agents in the room.
  - A room-level `RoomSpeakingCoordinator` lock ensures only one agent transitions into active audio playback at a time; if a second agent attempts to speak while the lock is held, it waits or yields without overlapping outbound audio.
  - When 2+ agents are active in the room, each agent's context/instructions note the names of the other active agents and instruct it to respond when addressed by its own Name/Designation (and remain silent when another agent is specifically addressed).

- **`REQ-10` (Multi-Agent Socket.IO Signaling & Room Join Sync):**
  `SignalingServer` handles `ai:invite`, `ai:remove`, and `ai:set-standby` with optional `agentId`, validates scope & capacity, broadcasts `ai:state` with the updated `agents` list and aggregate `state`, forwards `agentId`/`agentName` on `ai:tool-status`, and includes `aiAgents` and `availableAgents` in `room:join` responses. Existing single-agent calls without `agentId` continue to work via the fallback/first agent.

- **`REQ-11` (In-Call `ControlDock` Agent Picker):**
  `ControlDock.tsx` displays an **Agents** control (replacing or enhancing the single `Add AI Agent` toggle) that opens an Agent Picker popover listing `availableAgents` for the room's scope, showing active vs. available status, active count (`N / 3`), and per-agent **Invite** / **Remove** buttons. Disabled when `!canControlAi`, and Invite buttons disable when `activeCount >= 3`.

- **`REQ-12` (In-Call `VideoGrid`, `AiAgentTile` & Transcript Attribution):**
  `VideoGrid.tsx` renders one `AiAgentTile` for each active agent in `aiAgents` (falling back to a single tile when legacy `aiState !== 'absent'` and `aiAgents` is empty). Each `AiAgentTile` displays the agent's `name` (instead of hardcoded `"AI Assistant"`), its live state, equalizer bars, per-agent **Standby / Resume** button, and **Remove** button (for authorized users). Transcript entries generated by an agent use that agent's `name` as `speaker`.

---

## 4. Edge Cases & Error Handling

- **Duplicate Invite:** Inviting an `agentId` that is already active/connecting in the room is idempotent and returns the existing `ActiveAiAgentInfo` without spawning a duplicate session.
- **Capacity Cap (`3`):** Attempting to invite a 4th distinct agent in a room returns ack error `{ code: 'MAX_AGENTS_REACHED', message: 'Maximum of 3 simultaneous AI agents per call reached.' }`. Also respects global `MAX_CONCURRENT_AI_AGENTS`.
- **Scope Mismatch:** Attempting to invite a Personal agent in a Team room (or vice versa, or another user's/team's agent) returns `{ code: 'AGENT_NOT_FOUND' }` / `{ code: 'AGENT_SCOPE_MISMATCH' }`.
- **Deleted Agent While Active in Call:** An already-joined agent continues running in the room until removed or the room empties; it is simply absent from future `availableAgents` lists.
- **Deleted Remote MCP Referenced by Agent:** Missing `configId` entries are ignored gracefully when resolving tools at invite time and pruned when the agent is next saved.
- **Unreachable Remote MCP:** Connecting an agent's remote MCPs uses `McpClientManager` with per-server failure isolation—failed MCPs log warnings and the agent still connects with its remaining tools.
- **Auth Disabled / Guest Mode:** `/api/rooms/:roomId/agents` returns the built-in `AI Assistant` fallback (`default-assistant`) so non-auth rooms and existing single-agent workflows operate unchanged.
- **Speaking Lock Safety:** Releasing the room speaking lock is guaranteed in `finally` / teardown / error / standby handlers so an agent disconnect or error never deadlocks remaining agents.

---

## 5. Acceptance Criteria

- [ ] `REQ-1`: Unit tests verify `FileAgentStore` CRUD, atomic persistence, field validation (name length, prompt length, voice enum), and 20-agent limit.
- [ ] `REQ-2`: API tests verify Personal CRUD, Team member read-only vs owner/admin write RBAC, `/api/agents/catalog`, and `/api/rooms/:roomId/agents` strict scope isolation & fallback.
- [ ] `REQ-3` & `REQ-4` & `REQ-5`: Frontend tests verify Profile dropdown **Agents** link, `/agents` Personal & Team tabs, read-only member mode, no-team notice, left sidebar agent tabs, Name/Designation, Voice, Custom Prompt, unified MCP checkboxes, and inline **+ Add MCP** flow.
- [ ] `REQ-6` & `REQ-7`: Backend unit tests verify `GeminiLiveAgent` `voiceConfig` wiring, Name/Designation prompt & greeting composition (personal name vs designation), custom prompt layering, and per-agent scoped `ToolRegistry` isolation.
- [ ] `REQ-8` & `REQ-9`: Backend tests verify up to 3 simultaneous agents per room (unique peerIds/SSRCs), 4th-agent rejection, room speaking lock serialization, cross-agent `[Meeting context]` sync, and clean removal/teardown.
- [ ] `REQ-10`: Signaling tests verify `ai:invite`, `ai:remove`, `ai:set-standby`, `ai:state`, `ai:tool-status`, and `room:join` multi-agent payloads + single-agent backward compatibility.
- [ ] `REQ-11` & `REQ-12`: Frontend tests verify `ControlDock` Agent Picker popover (invite/remove, `N/3` cap), `VideoGrid` rendering multiple `AiAgentTile`s with custom names and per-agent Standby/Remove actions, and transcript speaker attribution.
- [ ] Full backend & frontend test suites, TypeScript type-checking, and ESLint pass with zero errors.
