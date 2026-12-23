# Gemini Live Language Enforcement (`en-IN`) Specification

## 1. Goal & Scope

### Goal
Ensure Gemini Live strictly understands and responds in English (`en-IN` — Indian English) for both the candidate/user and the AI model, preventing the model from switching to Spanish or other languages on accented, noisy, or short audio turns.

### Explicit Non-Goals
- Changing `responseModalities`, `realtimeInputConfig` (`NO_INTERRUPTION`), or `thinkingConfig` behavior.
- Adding UI language selectors or multi-language switching.

---

## 2. Interfaces & Data Contracts

### `AppConfig` (`backend/src/config/env.ts`)
- Add `GEMINI_LANGUAGE_CODE: string` (non-empty trimmed string, default `'en-IN'`).

### `GeminiLiveConnectParams` (`backend/src/ai/GeminiLiveAgent.ts`)
- Add `speechConfig: { languageCode: string }` to `GeminiLiveConnectParams.config` and forward it in `GoogleGenAiLiveSessionFactory.connect()`.
- Update `DEFAULT_SYSTEM_INSTRUCTION` and `GREETING_PROMPT` to explicitly mandate English (`en-IN`) for both understanding the candidate and all spoken responses, instructing the model never to switch to Spanish or any other language even when audio is noisy or unclear.

---

## 3. Behavioural Requirements

- **REQ-1 (Config Default & Override):** `loadConfig` provides `GEMINI_LANGUAGE_CODE` defaulting to `'en-IN'` and accepts valid non-empty string overrides.
- **REQ-2 (Speech Language Config):** `GeminiLiveAgent.connect()` passes `speechConfig: { languageCode: this.config.GEMINI_LANGUAGE_CODE }` (`'en-IN'` by default) to `sessionFactory.connect(...)`, and `GoogleGenAiLiveSessionFactory.connect()` forwards `speechConfig` to `ai.live.connect(...)`.
- **REQ-3 (Strict `en-IN` System & Greeting Instructions):** `GeminiLiveAgent.connect()` passes a `systemInstruction` explicitly requiring English (`en-IN`) for both the candidate and the AI (and forbidding switching to Spanish or other languages), and `sendGreeting()` includes the English (`en-IN`) requirement in the greeting prompt.

---

## 4. Edge Cases & Error Handling

- Blank/whitespace-only `GEMINI_LANGUAGE_CODE` fails validation in `loadConfig` with `ConfigValidationError`.
- Existing `REQ-6` (`GeminiLiveAgent`) and `REQ-1` (`loadConfig`) tests remain passing.

---

## 5. Acceptance Criteria

- All `REQ-1` through `REQ-3` tests pass.
- Full backend `npm test`, `npm run typecheck`, and `npm run lint` pass with zero errors.
