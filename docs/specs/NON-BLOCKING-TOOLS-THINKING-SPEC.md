# Specification: Non-Blocking Tool Calls & Medium Thinking Level

## 1. Goal & Scope
Enable **non-blocking tool calls** (`Behavior.NON_BLOCKING`) and set the **Gemini Live thinking level to `MEDIUM`** (`ThinkingLevel.MEDIUM`) in the backend AI agent, so that:
- The Gemini Live session (`gemini-3.8-live`) uses `thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM }`.
- All tool declarations sent to Gemini Live specify `behavior: Behavior.NON_BLOCKING`.
- In-flight tool executions run asynchronously in the background without locking the conversation turn or blocking user audio/video or interim model speech.

### Non-Goals
- Changing the Gemini Live model away from `gemini-3.8-live` (unless overridden via `GEMINI_MODEL` env var).
- Changing `GEMINI_TEXT_MODEL` (`gemini-4-hydrogen`) used by `TranscriptSummaryModule`.
- Modifying frontend UI components or WebSocket event schemas (existing `onToolStatus` events remain unchanged).

---

## 2. Interfaces & Data Contracts

### 2.1 Configuration (`backend/src/config/env.ts`)
- Add `GEMINI_THINKING_LEVEL` to `AppConfig` and `createEnvSchema`:
  - Type: `'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH'`
  - Default: `'MEDIUM'`
  - Logged in `logConfigSummary()` as `geminiThinkingLevel`.

### 2.2 Gemini Live Session Params (`backend/src/ai/GeminiLiveAgent.ts`)
- Extend `GeminiLiveConnectParams['config']` with:
  ```ts
  thinkingConfig?: ThinkingConfig;
  ```
- Forward `thinkingConfig` in `GoogleGenAiLiveSessionFactory.connect()`.

### 2.3 Tool Definitions & Declarations (`backend/src/tools/types.ts`, `backend/src/tools/ToolRegistry.ts`)
- Optionally allow `behavior?: Behavior` on `AgentToolDefinition` (defaulting to `Behavior.NON_BLOCKING`).
- `ToolRegistry.getGeminiFunctionDeclarations()` includes `behavior: tool.behavior ?? Behavior.NON_BLOCKING` on every `FunctionDeclaration`.

---

## 3. Behavioural Requirements

- **REQ-1 (Thinking Level Configuration):**
  `loadConfig()` parses `GEMINI_THINKING_LEVEL` (defaulting to `'MEDIUM'`, rejecting invalid values with `ConfigValidationError`), and `GeminiLiveAgent.connect()` passes `thinkingConfig: { thinkingLevel: ThinkingLevel[this.config.GEMINI_THINKING_LEVEL] }` to `sessionFactory.connect()`.

- **REQ-2 (Non-Blocking Tool Declarations):**
  `ToolRegistry.getGeminiFunctionDeclarations()` sets `behavior: Behavior.NON_BLOCKING` on every declared tool by default (while respecting an explicit `tool.behavior` if provided on `AgentToolDefinition`).

- **REQ-3 (Non-Blocking Turn & Audio/Video Lifecycle):**
  When `msg.toolCall?.functionCalls` is received in `GeminiLiveAgent`:
  - Executing non-blocking tools in the background must **not** force `turnLocked = true` or transition the agent to `'thinking'` solely for tool execution.
  - While non-blocking tools are in flight and the model is not actively speaking, `sendAudio16k()` and `handleVideoFrame()` continue forwarding user audio/video to the Live session.
  - If the model emits an interim spoken utterance (e.g. a conversational filler) and sends `turnComplete` + `notifyPlaybackDrained()` while non-blocking tools are still in flight, the agent unlocks back to `'listening'` instead of staying stuck in `'speaking'` waiting on `inFlightToolCalls.size === 0`.

- **REQ-4 (Tool Execution, Chaining, Cancellation & Response):**
  - In-flight non-blocking tool calls continue to be tracked in `inFlightToolCalls`, emit `onToolStatus` (`running`, `completed`, `error`, `cancelled`), respect `toolCallCancellation`, and enforce `maxToolChainSteps`.
  - When tool execution finishes (and was not cancelled or superseded by disconnect/standby), `activeSession.sendToolResponse({ functionResponses })` is called without `FunctionResponse.scheduling` (which is unsupported when `thinkingLevel` is active).

- **REQ-5 (System Instruction Alignment):**
  `GeminiLiveAgent.buildSystemInstruction()` reflects non-blocking tool execution (allowing brief natural acknowledgements while tools run in the background, while still supporting multi-step tool chaining and forbidding fabricated tool data).

---

## 4. Edge Cases & Error Handling
- **Invalid `GEMINI_THINKING_LEVEL`:** `loadConfig()` throws `ConfigValidationError`.
- **Tool Call Cancellation (`toolCallCancellation`):** Cancels only the targeted `callId`s via `AbortController` without disrupting other in-flight tools or the active listening/speaking state.
- **Disconnect / Standby While Tools In-Flight:** `disconnect()` and `setStandby(true)` abort all in-flight tool calls and prevent stale `sendToolResponse()` calls.
- **Max Tool Chain Depth Exceeded:** Returns an error `FunctionResponse` for the offending calls without locking the turn permanently.
- **Tool Failure / Timeout:** Emits `onToolStatus` with `status: 'error'` and sends `{ error: ... }` in `FunctionResponse` so the model can inform the user.

---

## 5. Acceptance Criteria
1. `loadConfig()` defaults `GEMINI_THINKING_LEVEL` to `'MEDIUM'` and validates allowed values.
2. `GeminiLiveAgent.connect()` passes `config.thinkingConfig = { thinkingLevel: ThinkingLevel.MEDIUM }` and `tools[0].functionDeclarations[*].behavior === Behavior.NON_BLOCKING`.
3. A unit test proves that while a non-blocking tool call is pending, `GeminiLiveAgent` does not lock the turn or block `sendAudio16k()` / `handleVideoFrame()`, and `turnComplete` + `notifyPlaybackDrained()` returns the agent to `'listening'` even with an in-flight tool call.
4. All existing and new backend unit tests (`npm test`), typecheck (`npm run typecheck`), and linter (`npm run lint`) pass.
