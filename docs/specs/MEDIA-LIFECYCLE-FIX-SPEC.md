# Media Lifecycle Fix Specification (Camera & Voice Persistence)

## 1. Goal & Scope
Fix two client-side media lifecycle bugs where the user loses their local (and remote) camera feed and/or voice track after toggling camera off/on or leaving a call:
1. **Camera toggle in call (`ParticipantTile`):** Toggling camera off and back on unmounts and remounts the `<video>` element without re-attaching `srcObject`, leaving the user's video tile blank even though the track is live and `FrameCaptureController` continues sending frames to the AI.
2. **Leaving a call (`MediasoupClient`):** `MediasoupClient.startMedia()` creates `micProducer` and `camProducer` with `mediasoup-client`'s default `stopTracks: true`. When `handleLeaveCall()` calls `MediasoupClient.dispose()`, closing those producers permanently stops (`readyState = 'ended'`) the underlying `localStream` video track and audio track (`processedAudioStreamRef` or `rawStreamRef`), breaking the lobby camera preview, mic level meter (in passthrough mode), and any subsequent call rejoin.

### Non-Goals
- Changing backend AI agent, MediaSoup server, or VAD/audio-bridge behavior.
- Changing UI layout, styling, or control dock behavior.

---

## 2. Interfaces & Data Contracts
- `frontend/src/webrtc/MediasoupClient.ts`:
  - `startMedia(audioTrack, videoTrack)` passes `stopTracks: false` to `sendTransport.produce(...)` for both `micProducer` and `camProducer` (and `startScreenShare(track)` passes `stopTracks: false` for `screenProducer`, as `JoinPage` manages track disposal explicitly).
- `frontend/src/components/ParticipantTile.tsx`:
  - Video attachment `useEffect` depends on `[videoStream, showVideo]` so `videoRef.current.srcObject = videoStream` runs whenever the `<video>` element remounts after `isCameraOff` transitions from `true` to `false`.

---

## 3. Behavioural Requirements

- **REQ-1 (Camera Off -> On Video Re-attachment):**
  When a participant's `isCameraOff` transitions from `true` to `false` (for either local or remote participants) while `videoStream` remains the same `MediaStream` reference, `ParticipantTile` must attach `videoStream` to the newly mounted `<video>` element's `srcObject`.

- **REQ-2 (Preserve Audio & Video Tracks on Producer Close / Call Leave):**
  `MediasoupClient.startMedia()` (and `startScreenShare()`) must pass `stopTracks: false` to `sendTransport.produce()`. Calling `MediasoupClient.dispose()` when leaving a call must close producers and transports without calling `.stop()` on the caller-owned `audioTrack` or `videoTrack`.

- **REQ-3 (Lobby Preview & Rejoin Continuity for Camera and Voice):**
  After leaving a call (`handleLeaveCall`), returning to the `'lobby'` phase must keep `localStream`'s video track and the audio track (`processedAudioStreamRef` / `rawStreamRef`) live (`readyState !== 'ended'`), so the lobby camera preview, `MicLevelMeter`, and rejoining a call all work with live media tracks.

---

## 4. Edge Cases & Error Handling
- **Remote peer camera toggle:** `REQ-1` applies equally to remote participants whose `videoStream` is retained while `isCameraOff` toggles via `producer:paused` / `producer:resumed`.
- **Screen share cleanup:** `JoinPage` already stops `localScreenRef.current` tracks explicitly in `handleToggleScreenShare`, `handleLeaveCall`, and unmount cleanup; passing `stopTracks: false` in `startScreenShare` keeps ownership consistent without leaking tracks.
- **Component unmount:** `JoinPage`'s unmount `useEffect` still stops all `rawStreamRef.current` and `localScreenRef.current` tracks when leaving the page completely.

---

## 5. Acceptance Criteria
1. Toggling camera off and back on during an active call restores the local `<video>` `srcObject` and displays the camera feed.
2. `MediasoupClient.startMedia` passes `stopTracks: false` for both mic and cam producers, and `dispose()` does not call `track.stop()` on either track.
3. Leaving an active call back to the lobby leaves the local video and audio tracks live (`stop()` not called by `MediasoupClient`), and rejoining the call produces live audio and video tracks.
4. Full frontend test suite (`npm --prefix frontend test -- --run`) and TypeScript check pass.
