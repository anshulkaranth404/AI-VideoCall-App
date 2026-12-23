# Client UI, Theming, Typography, Always-On GTCRN & Sound Effects Specification

> **Status:** Approved  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### Goal
Upgrade the client-side (`frontend/`) experience of **Aether Call** with:
1. A **Light / Dark theme toggle** defaulting to **Light mode**.
2. **Distinct typography**: expressive, unique editorial typography on `/` (`LandingPage.tsx`) and clean, professional UI typography on `/join` (`JoinPage.tsx` lobby + active call).
3. **Business-focused landing page copy** highlighting real-world collaboration outcomes rather than underlying technical architecture.
4. **Always-on, non-toggleable GTCRN noise cancellation** on the client (preserving automatic passthrough fallback on unsupported devices/errors).
5. **Unique client-side Web Audio sound effects** for joining, leaving, muting/unmuting, toggling video off/on, and starting/stopping screen sharing.
6. **Refined, GPU-composited animations** placed where they elevate polish without clutter, respecting `prefers-reduced-motion`.

### Explicit Non-Goals
- **Zero backend changes** (`backend/` signaling, MediaSoup, Silero VAD, Gemini Live remain untouched).
- Sound effects are **local playback only** (never mixed into the outbound WebRTC microphone stream).
- No new heavy third-party animation/audio libraries (pure CSS keyframes/transitions + native Web Audio API).

### Superseded Prior Spec Items (`docs/specs/AI-VIDCALL-SPEC.md`)
Approval of this spec supersedes the following prior assertions in existing frontend tests:
- `req10-landing.test.tsx` (`REQ-10`): technical terms (`GTCRN`, `Silero VAD`, `No Barge-In`) on `/` are replaced with business use-case messaging.
- `req11-gtcrn.test.ts` (`REQ-11`): `NoiseCanceller` no longer exposes user bypass toggling (`setEnabled(false)`).
- `req12-prejoin.test.tsx` (`REQ-12`): the pre-join GTCRN `role="switch"` toggle is removed in favor of a passive always-on indicator.
- `req14-call-ui.test.tsx` (`REQ-14`): the in-call GTCRN toggle button is removed from `ControlDock.tsx`.

---

## 2. Interfaces & Data Contracts

### Theme System
- **`frontend/src/theme/ThemeContext.tsx`**
  ```ts
  export type ThemeMode = 'light' | 'dark';
  export const THEME_STORAGE_KEY = 'aether-theme';

  export interface ThemeContextValue {
    theme: ThemeMode;
    setTheme: (theme: ThemeMode) => void;
    toggleTheme: () => void;
  }

  export function ThemeProvider({ children }: { children: React.ReactNode }): JSX.Element;
  export function useTheme(): ThemeContextValue;
  ```
- **`frontend/src/components/ThemeToggle.tsx`**
  - Renders a `<button type="button">` toggling between `'light'` and `'dark'` with `aria-label` (`"Switch to dark mode"` / `"Switch to light mode"`) and smooth Sun/Moon icon transition.
  - Mounted in `Header.tsx` (available on `/` and `/join` lobby) and in the active-call top bar of `JoinPage.tsx`.

### Client-Side Sound Effects
- **`frontend/src/audio/SoundEffects.ts`**
  ```ts
  export type SoundEffectType =
    | 'join'
    | 'leave'
    | 'mute'
    | 'unmute'
    | 'videoOff'
    | 'videoOn'
    | 'screenShareStart'
    | 'screenShareStop';

  export interface SoundToneStep {
    frequency: number;
    durationMs: number;
    delayMs: number;
    waveform: OscillatorType;
    gain: number;
  }

  export const SOUND_SIGNATURES: Record<SoundEffectType, readonly SoundToneStep[]>;

  export interface SoundEffectsLike {
    play(effect: SoundEffectType): void;
    dispose(): void;
  }

  export class SoundEffectsPlayer implements SoundEffectsLike {
    constructor(createAudioContext?: () => AudioContext);
    play(effect: SoundEffectType): void;
    dispose(): void;
  }
  ```
- **`JoinPageDependencies`** (`JoinPage.tsx`):
  - Add optional `createSoundEffects?: () => SoundEffectsLike`.
  - Remove `setEnabled` from `NoiseCancellerLike`; `init(inputStream: MediaStream): Promise<MediaStream>` always enables GTCRN.

### Always-On GTCRN
- **`NoiseCanceller`** (`NoiseCanceller.ts`):
  - `NoiseCancellerMode = 'idle' | 'active' | 'passthrough-fallback'` (removes `'bypassed'`).
  - `init(inputStream: MediaStream): Promise<MediaStream>` unconditionally calls `setBypass(false)` and sets `{ mode: 'active', enabled: true, fallbackReason: null }`.
  - Removes `setEnabled(...)`.
- **`ControlDockProps`** (`ControlDock.tsx`):
  - Removes `gtcrnEnabled` and `onToggleGtcrn`.

---

## 3. Behavioural Requirements

- **REQ-1 (Light/Dark Mode Toggle, Light Default):**
  - On first visit (or invalid `localStorage` value), the app renders in **light mode** (`theme === 'light'`, no `.dark` class on `<html>`, `data-theme="light"`), regardless of OS dark-mode preference.
  - Clicking the theme toggle switches between light and dark mode immediately, updates `document.documentElement.classList` (`.dark`) and `data-theme`, and persists to `localStorage['aether-theme']`.
  - `index.html` removes hardcoded `class="dark"` and dark body colors, and `index.css` enables Tailwind v4 class-based dark mode via `@custom-variant dark (&:where(.dark, .dark *));`.
  - All pages and components (`LandingPage.tsx`, `JoinPage.tsx`, `Header.tsx`, `ControlDock.tsx`, `VideoGrid.tsx`, `ParticipantTile.tsx`, `AiAgentTile.tsx`, `DeviceSelector.tsx`, `MicLevelMeter.tsx`) adapt cleanly to both themes.

- **REQ-2 (Distinct Page Typography):**
  - `index.html` loads Google Fonts: **Fraunces** (editorial optical serif, regular + italic) & **DM Sans** for the landing page, and **Plus Jakarta Sans** & **Inter** for the join/call experience.
  - `LandingPage.tsx` uses `.font-landing-display` (`Fraunces`) for display headings and `.font-landing-body` (`DM Sans`) for copy (`data-typography="editorial"`).
  - `JoinPage.tsx` (pre-join lobby & active call) uses `.font-ui-display` (`Plus Jakarta Sans`) and `.font-ui-body` (`Inter`) (`data-typography="professional"`).

- **REQ-3 (Business-Focused Landing Page):**
  - `LandingPage.tsx` frames Aether Call around business outcomes: distraction-free client & team conversations, automatic studio-clear voice, on-demand AI meeting collaborator that listens and views presentations without interrupting, and instant browser access.
  - Zero low-level technical specs appear on `/` (no `MediaSoup`, `SFU`, `GTCRN`, `AudioWorklet`, `WASM`, `SIMD`, `Silero VAD`, `VP8 simulcast`, `Opus DTX/FEC`, `PlainTransports`, or `WebRTC`).
  - Retains prominent `Join Meeting` CTAs linking to `/join`.
  - Updates `index.html` `<title>` to `Aether Call — Clear Business Video Meetings with AI`.

- **REQ-4 (Always-On, Non-Toggleable GTCRN Noise Cancellation):**
  - `NoiseCanceller.init(stream)` unconditionally activates GTCRN (`setBypass(false)`, `mode: 'active'`, `enabled: true`) with no bypass toggle API.
  - If AudioWorklet/Worker/model loading fails or times out, automatic `passthrough-fallback` still triggers gracefully without crashing the lobby or call.
  - No GTCRN switch/toggle button exists in the `/join` pre-join lobby or in `ControlDock.tsx`.
  - The pre-join lobby displays a passive, non-interactive status indicator confirming noise reduction is always active (and shows a fallback notice if passthrough fallback occurs).

- **REQ-5 (Unique Client-Side Sound Effects):**
  - Every `SoundEffectType` in `SOUND_SIGNATURES` has a unique acoustic signature (distinct pitch intervals, waveforms, and durations):
    - `join`: warm ascending triad chime (`523.25 -> 659.25 -> 783.99 Hz`, sine)
    - `leave`: gentle descending two-note chime (`587.33 -> 392.00 Hz`, sine)
    - `mute`: crisp short downward tone (`440.00 -> 311.13 Hz`, sine)
    - `unmute`: crisp short upward tone (`349.23 -> 493.88 Hz`, sine)
    - `videoOff`: soft muted-shutter descending tone (`392.00 -> 261.63 Hz`, triangle)
    - `videoOn`: soft bright-shutter ascending tone (`293.66 -> 440.00 Hz`, triangle)
    - `screenShareStart`: bright rising presentation shimmer (`659.25 -> 880.00 -> 1046.50 Hz`, triangle/sine)
    - `screenShareStop`: gentle descending presentation-end tone (`880.00 -> 587.33 Hz`, sine)
  - Triggers in `JoinPage.tsx`:
    - Entering the call (`handleEnterCall` success) and remote `peer:joined` -> `play('join')`
    - Leaving the call (`handleLeaveCall`) and remote `peer:left` -> `play('leave')`
    - Toggling mic off/on (in active call & lobby preview) -> `play('mute')` / `play('unmute')`
    - Toggling camera off/on (in active call & lobby preview) -> `play('videoOff')` / `play('videoOn')`
    - Starting screen share -> `play('screenShareStart')`; stopping screen share (via dock button or browser native `screenTrack.onended`) -> `play('screenShareStop')`

- **REQ-6 (Professional Animations & Motion Accessibility):**
  - GPU-composited keyframe animations & transitions in `index.css`:
    - Staggered `fade-up` entrances for Landing Page hero, value cards, use-case strip, and Pre-Join Lobby panels.
    - Subtle ambient hero glow motion on the Landing Page (light & dark tuned).
    - `dock-in` rise animation for `ControlDock.tsx`, `tile-in` entrance for `ParticipantTile.tsx` / `AiAgentTile.tsx` / screen share stage.
    - Fluid staggered equalizer animation (`eq-bar`) on `AiAgentTile.tsx` during `speaking` state and subtle active-speaker halo transition on `ParticipantTile.tsx`.
    - Smooth theme toggle icon rotation/crossfade and tactile button/card hover & press transitions.
  - `@media (prefers-reduced-motion: reduce)` rule disables custom keyframe animations and shortens transitions.

---

## 4. Edge Cases & Error Handling

- **`localStorage` unavailable or restricted (e.g., private browsing / SSR / tests):** `ThemeProvider` safely catches storage read/write exceptions and defaults to `'light'`.
- **Missing or suspended Web Audio `AudioContext` (e.g., JSDOM tests or autoplay-restricted browser before gesture):** `SoundEffectsPlayer.play()` degrades silently without throwing, auto-resumes a suspended `AudioContext` inside user interactions, and cleanly closes the context on `dispose()`.
- **Cancelled screen-share picker:** If `navigator.mediaDevices.getDisplayMedia` rejects (user cancels prompt), `screenShareStart` is **not** played.
- **Browser-native "Stop sharing" bar:** `screenTrack.onended` still plays `screenShareStop`.
- **GTCRN failure:** If `AudioWorklet`, Web Worker, or `/models/gtcrn.onnx` fails/times out, `NoiseCanceller` still falls back to `passthrough-fallback` without blocking call entry.

---

## 5. Acceptance Criteria

- Every requirement `REQ-1` through `REQ-6` has dedicated passing Vitest + React Testing Library tests (executed strictly one Red -> Green -> Refactor cycle per requirement).
- All frontend checks pass cleanly: `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build`.
- No files in `backend/` are modified.
