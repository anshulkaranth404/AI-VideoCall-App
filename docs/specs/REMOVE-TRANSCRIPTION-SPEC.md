# Remove All Transcription Functionality Spec

## 1. Goal & Scope

### Goal
Completely remove all human and AI speech transcription, transcript storage/compaction, transcript-based insights generation, and transcript UI from both backend and frontend.

### Scope
- **Backend Removal:**
  - Delete `backend/src/stt/` (`DeepgramStream.ts`, `LocalSherpaSttStream.ts`, `SttProviderFactory.ts`, `DeepgramTranscriptionManager.ts`, `PipelineLatencyTracker.ts`) and `backend/src/types/sherpa-onnx-node.d.ts`.
  - Delete `backend/src/sessions/TranscriptCompactor.ts`, `backend/src/sessions/InsightsGenerator.ts`, and `backend/src/tools/modules/TranscriptInsightsModule.ts`.
  - Remove `STT_*` and `DEEPGRAM_*` config fields from `backend/src/config/env.ts` and `backend/.env.example`.
  - Remove `'stt.deepgram-stream'`, `'stt.deepgram-manager'`, `'stt.local-stream'`, and `'session.insights'` from `BACKEND_COMPONENTS` in `backend/src/logging/logger.ts`.
  - Remove `outputAudioTranscription`, `onOutputTranscript`, `pendingOutputTranscript`, and `priorTranscriptContext` from `GeminiLiveAgent.ts` and `AiAgentManager.ts`.
  - Remove `transcript` and `insights` fields/methods from `sessions/types.ts`, `FileSessionStore.ts`, `SessionManager.ts`, `SignalingServer.ts`, and `index.ts`.
  - Remove `--stt-only` / `--with-stt` from `backend/scripts/download-models.mjs`.
  - Remove `ws`, `@types/ws`, and `sherpa-onnx-node` from `backend/package.json`.
- **Frontend Removal:**
  - Delete `frontend/src/audio/BrowserTranscriber.ts`.
  - Remove transcript/STT/insights types, events, and methods from `frontend/src/webrtc/signaling.ts`.
  - Remove `sttStatus`, `interimTranscript`, `transcript`, `insights`, and the Transcript / Summary & Ideas tabs from `CallWorkspacePanel.tsx`, `JoinPage.tsx`, `SessionsPage.tsx`, and `sessionMarkdown.ts` (preserving Artifacts).

### Explicit Non-Goals
- Removing WebRTC audio/video calling, Silero VAD turn detection (`AiAgentManager` + `AudioBridge`), `ArtifactsModule` / `session:artifact`, or `SessionsPage` artifact history.

---

## 2. Behavioural Requirements

- **REQ-1 (No Server STT or Provider Config):** `backend/src/stt/` does not exist; `loadConfig` does not expose `STT_PROVIDER`, `STT_LOCAL_MODEL_DIR`, or `DEEPGRAM_*`; `SignalingServer` does not expose `/api/latency`, `transcript:*`, or `session:generate-insights`.
- **REQ-2 (No AI Output Transcription):** `GeminiLiveAgent` does not configure `outputAudioTranscription`, emit `onOutputTranscript`, or accept `priorTranscriptContext`.
- **REQ-3 (Artifact-Only Sessions):** `SessionManager` and `FileSessionStore` persist `CallSession` with `sessionId`, `roomId`, `status`, `startedAt`, `endedAt`, `participants`, and `artifacts` (no `transcript` or `insights`).
- **REQ-4 (Frontend Cleanup):** `BrowserTranscriber.ts` is deleted; `JoinPage`, `CallWorkspacePanel`, `SessionsPage`, and `sessionMarkdown` have zero references to `SpeechRecognition`, `sttStatus`, `interimTranscript`, `transcript`, or `insights`, while preserving `Artifacts`.
- **REQ-5 (Full Verification):** Backend and frontend test suites, `tsc --noEmit`, and `eslint` pass cleanly after removal.

---

## 3. Acceptance Criteria
1. Zero transcription code, config, Socket.IO events, or UI tabs remain in `backend/src` or `frontend/src`.
2. Call audio/video, AI voice agent (Silero VAD + Gemini Live + MCP tools + Artifacts), and session artifact history continue to work.
3. All backend & frontend tests, typecheckers, and linters pass.
