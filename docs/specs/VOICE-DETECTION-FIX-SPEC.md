# Voice Detection & Speech Onset Continuity Fix Specification

## 1. Goal & Scope

### Goal
Eliminate voice-detection dropouts, clipped word onsets, premature turn splits, and multi-second end-of-speech hangs (e.g., `"Hi whats up"` being truncated/mis-detected as `"हैं।"`, `"hai"`, or `"WhatsApp"`) across the audio capture, denoising, WebRTC transport, RTP bridge, and Gemini Live VAD pipeline:
1. Disable `DeepFilterNet3`'s aggressive inter-word `PauseGate`, enable `postGain`, and disable redundant browser `noiseSuppression` / `autoGainControl` before `DeepFilterNet3` (keeping `echoCancellation: true`).
2. Disable WebRTC Opus DTX (`opusDtx: false`) on the client mic producer and add bounded inbound silence-keepalive generation in `AudioBridge` so Gemini Live's server-side VAD always receives a continuous 16 kHz PCM timeline across pauses and DTX/UDP gaps.
3. Tune Gemini Live's `automaticActivityDetection` (`END_SENSITIVITY_LOW`, `silenceDurationMs: 600`, `prefixPaddingMs: 40`) so short word onsets commit reliably and brief intra-utterance pauses do not prematurely lock the turn.

### Explicit Non-Goals
- Re-introducing local/client-side or Silero VAD (`automaticActivityDetection` remains Gemini Live server-side).
- Modifying `inputAudioTranscription` config with `languageCodes` (verified unsupported in the Gemini Developer API; `inputAudioTranscription: {}` and `speechConfig.languageCode: 'en-IN'` remain unchanged).
- Changing default `bargeInEnabled` (`false`), video compositing, or session transcript schemas.

---

## 2. Interfaces & Data Contracts

### `frontend/src/audio/NoiseCanceller.ts`
- Export `DEEPFILTERNET_WORKLET_OPTIONS` (or configure directly in `defaultCreateDeepFilterNetGraph`):
  - `speechAttenuationDb: 25`
  - `pauseAttenuationDb: 25` (equal to `speechAttenuationDb` so `PauseGate` is disabled)
  - `postGain: true` (enables `DEFAULT_POST_GAIN` after denoising)
  - `bypassUntilReady: false`
- Optional dependency injection hook on `NoiseCancellerDependencies`:
  - `createDeepFilterNetWorklet?: typeof createDeepFilterNetAudioWorklet` (defaults to `createDeepFilterNetAudioWorklet` from `@workadventure/noise-suppression/deepfilternet`) for deterministic unit testing of worklet options.

### `frontend/src/pages/JoinPage.tsx`
- Export helper or construct `getUserMedia` audio constraints in `initDevicesAndPreview()`:
  ```ts
  const audioConstraint: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: false,
    ...(selectedAudioId ? { deviceId: { exact: selectedAudioId } } : {}),
  };
  ```

### `frontend/src/webrtc/MediasoupClient.ts`
- `startMedia()` mic producer options:
  - `codecOptions: { opusDtx: false, opusFec: true }` (changed from `opusDtx: true`).

### `backend/src/ai/AudioBridge.ts`
- Extend `AudioBridgeOptions`:
  ```ts
  export interface AudioBridgeOptions {
    // existing fields...
    inboundSilenceThresholdMs?: number; // default: 400 ms without inbound RTP before filling silence
    inboundSilenceKeepaliveMaxMs?: number; // default: 1500 ms max continuous keepalive per silence gap
    inboundKeepaliveIntervalMs?: number; // default: 20 ms
  }
  ```
- When at least one inbound RTP packet has been received on an active (unclosed) bridge and `now - lastInboundPacketAt >= inboundSilenceThresholdMs`, `AudioBridge` emits `INBOUND_MIX_FRAME_SAMPLES` (`320` samples) of zeroed `Int16Array` PCM every `inboundKeepaliveIntervalMs` (`20 ms`) via `callbacks.onPcm16k(silence, { dominantSsrc: null, ssrcRms: new Map() })` until either a new inbound RTP packet arrives or `inboundSilenceKeepaliveMaxMs` (`1500 ms`) of keepalive silence has been emitted for that gap.

### `backend/src/ai/GeminiLiveAgent.ts`
- `connectAttempt()` `realtimeInputConfig.automaticActivityDetection`:
  ```ts
  automaticActivityDetection: {
    disabled: false,
    startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
    endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
    prefixPaddingMs: 40,
    silenceDurationMs: 600,
  }
  ```

---

## 3. Behavioural Requirements

- **`REQ-1` (Denoiser Onset Preservation & Post-Gain):** `defaultCreateDeepFilterNetGraph` initializes `createDeepFilterNetAudioWorklet` with `speechAttenuationDb: 25`, `pauseAttenuationDb: 25` (disabling `PauseGate`), `postGain: true`, and `bypassUntilReady: false`.
- **`REQ-2` (Single-Stage Microphone Capture Constraints):** `JoinPage` calls `navigator.mediaDevices.getUserMedia` with `audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, ...(selectedAudioId ? { deviceId: { exact: selectedAudioId } } : {}) }`, avoiding pre-denoiser browser NS/AGC distortion while keeping echo cancellation active.
- **`REQ-3` (Continuous Opus Transmission Without DTX Clipping):** `MediasoupClient.startMedia()` produces the microphone audio track with `codecOptions: { opusDtx: false, opusFec: true }`.
- **`REQ-4` (Bounded Inbound Silence Keepalive in `AudioBridge`):** When inbound RTP packets cease for `>= inboundSilenceThresholdMs` (default `400 ms`) after inbound audio has started, `AudioBridge` emits 20 ms (`320`-sample) zero-PCM frames at `inboundKeepaliveIntervalMs` (`20 ms`) cadence with `{ dominantSsrc: null, ssrcRms: new Map() }` up to `inboundSilenceKeepaliveMaxMs` (default `1500 ms`) per gap. Receiving a new inbound RTP packet resets the silence gap timer and keepalive counter; `inboundSilenceThresholdMs: 0` or `inboundSilenceKeepaliveMaxMs: 0` disables keepalive; `close()` stops the keepalive timer cleanly. Normal jitter/bursts under `400 ms` (such as existing `REQ-19.4` 80 ms bursts) do not trigger spurious silence frames.
- **`REQ-5` (Tuned Gemini Live Server-Side VAD):** `GeminiLiveAgent.connect()` configures `automaticActivityDetection` with `disabled: false`, `startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH`, `endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW`, `prefixPaddingMs: 40`, and `silenceDurationMs: 600`.

---

## 4. Edge Cases & Error Handling

- **No inbound audio yet / idle bridge:** Before any inbound RTP packet is received (or after `unregisterInboundSsrc` leaves zero streams if registered), `AudioBridge` must not emit keepalive silence frames.
- **Bridge teardown (`close()`):** Any active keepalive timer is cleared immediately on `close()`, and no `onPcm16k` callbacks fire after `close()`.
- **Speaker attribution during keepalive:** Keepalive frames emit `dominantSsrc: null` and an empty `ssrcRms` map, so `AiAgentManager.recordSpeakerEnergy` ignores them and `lastActiveSpeakerPeerId` / `lastSpeakerSummary` retain the active human speaker for trailing `inputTranscription` chunks.
- **Existing test contract updates:**
  - `frontend/tests/req13-mediasoup-client.test.ts` updates its `codecOptions` assertion to `{ opusDtx: false, opusFec: true }`.
  - `backend/tests/req6-gemini-agent.test.ts` updates its `realtimeInputConfig.automaticActivityDetection` assertion to match `REQ-5`.

---

## 5. Acceptance Criteria

1. Unit/integration tests covering `REQ-1` through `REQ-5` are written first (failing before implementation) and pass after implementation via Red -> Green -> Refactor TDD.
2. Live diagnostic verification against `GeminiLiveAgent` with simulated DTX gaps + `DeepFilterNet3`-processed 48 kHz audio transcribes `"Hi, what's up?"` accurately without hanging or splitting into fragments.
3. Backend (`npm test`, `npm run typecheck`, `npm run lint`) and frontend (`npm run typecheck`, `npm run lint`, and targeted/relevant `vitest` tests) pass with zero errors on all touched suites.
