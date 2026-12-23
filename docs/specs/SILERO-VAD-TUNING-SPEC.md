# Silero VAD Latency Tuning Specification

## 1. Goal & Scope

### Goal
Reduce post-turn latency between the end of user speech and Gemini Live receiving `activityEnd` by tightening Silero VAD v5 hangover, hysteresis, and inbound RTP silence timeout defaults, and exposing these parameters via backend environment configuration.

### Explicit Non-Goals
- Replacing Silero VAD v5 with another VAD engine or enabling Gemini server-side `automaticActivityDetection`.
- Modifying frontend GTCRN noise cancellation or WebRTC client behavior.
- Changing the `NO_INTERRUPTION` turn-lock state machine in `GeminiLiveAgent`.

---

## 2. Interfaces & Data Contracts

### `AppConfig` (`backend/src/config/env.ts`)
Add the following validated environment fields to `AppConfig`:

| Env Variable | Type & Range | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `VAD_SPEECH_START_THRESHOLD` | `number` (`0`–`1`) | `0.5` | Probability threshold to enter speaking state |
| `VAD_SPEECH_END_THRESHOLD` | `number` (`0`–`1`) | `0.42` | Hysteresis threshold below which hangover frames count |
| `VAD_HANGOVER_FRAMES` | `integer` (`1`–`100`) | `6` | Consecutive 32 ms frames below `speechEndThreshold` before `speechEnd` (`6 × 32 ms = 192 ms`) |
| `VAD_PRE_ROLL_FRAMES` | `integer` (`0`–`50`) | `6` | Pre-roll ring buffer frames (`~192 ms`) |
| `VAD_INBOUND_SILENCE_TIMEOUT_MS` | `integer` (`50`–`5000`) | `220` | DTX/mute RTP silence timeout before `vad.flushSilence()` |

Validation rule: `VAD_SPEECH_END_THRESHOLD <= VAD_SPEECH_START_THRESHOLD`.

### Component Defaults
- `SileroVadProcessor` (`backend/src/ai/SileroVadProcessor.ts`):
  - `speechStartThreshold` default: `0.5`
  - `speechEndThreshold` default: `0.42`
  - `hangoverFrames` default: `6`
  - `preRollFrames` default: `6`
- `AudioBridge` (`backend/src/ai/AudioBridge.ts`):
  - `inboundSilenceTimeoutMs` default: `220`
- `AiAgentManager` (`backend/src/ai/AiAgentManager.ts`):
  - Passes `VAD_SPEECH_START_THRESHOLD`, `VAD_SPEECH_END_THRESHOLD`, `VAD_HANGOVER_FRAMES`, and `VAD_PRE_ROLL_FRAMES` from `deps.config` to `new SileroVadProcessor(...)`.
  - Passes `deps.inboundSilenceTimeoutMs ?? deps.config.VAD_INBOUND_SILENCE_TIMEOUT_MS` to `new AudioBridge(...)`.

---

## 3. Behavioural Requirements

- **REQ-1 (Config Parsing & Validation):** `loadConfig` parses `VAD_SPEECH_START_THRESHOLD`, `VAD_SPEECH_END_THRESHOLD`, `VAD_HANGOVER_FRAMES`, `VAD_PRE_ROLL_FRAMES`, and `VAD_INBOUND_SILENCE_TIMEOUT_MS` with defaults `0.5`, `0.42`, `6`, `6`, and `220`, respectively. Out-of-range values or `VAD_SPEECH_END_THRESHOLD > VAD_SPEECH_START_THRESHOLD` throw `ConfigValidationError`.
- **REQ-2 (Low-Latency Silero VAD Defaults):** `SileroVadProcessor` constructed with `{}` uses `speechEndThreshold = 0.42` and `hangoverFrames = 6`, emitting `speechEnd` after 6 consecutive frames with `probability < 0.42`.
- **REQ-3 (Low-Latency DTX Silence Timeout):** `AudioBridge` constructed without `inboundSilenceTimeoutMs` uses `220 ms` before invoking `onInboundSilenceTimeout`.
- **REQ-4 (Manager Wiring):** `AiAgentManager` wires `AppConfig` VAD settings into `SileroVadProcessor` and `AudioBridge` (while preserving `deps.inboundSilenceTimeoutMs` override precedence).

---

## 4. Edge Cases & Error Handling

- Invalid or out-of-range `VAD_*` environment variables fail fast at startup with `ConfigValidationError`.
- `VAD_SPEECH_END_THRESHOLD > VAD_SPEECH_START_THRESHOLD` fails validation with a clear error message.
- Explicit constructor overrides (`SileroVadOptions`, `AudioBridgeOptions.inboundSilenceTimeoutMs`, `AiAgentManagerDeps.inboundSilenceTimeoutMs`) continue to take precedence over defaults.

---

## 5. Acceptance Criteria

- All `REQ-1` through `REQ-4` unit/integration tests pass.
- Full backend test suite (`npm test`), typecheck (`npm run typecheck`), and linter (`npm run lint`) pass with zero errors.
