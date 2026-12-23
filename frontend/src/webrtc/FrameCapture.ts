import type { AiAgentState, VideoFrameMessage } from './signaling';

export const FRAME_MAX_WIDTH = 640;
export const FRAME_MAX_HEIGHT = 360;
export const FRAME_JPEG_QUALITY = 0.6;
export const FRAME_INTERVAL_MS = 1000;

export interface CapturedJpegFrame {
  jpegBase64: string;
  width: number;
  height: number;
}

export interface FrameCaptureOptions {
  intervalMs?: number;
  encodeTrackFrame?: (track: MediaStreamTrack) => Promise<CapturedJpegFrame | null>;
  onFrame: (frame: VideoFrameMessage) => void;
}

export interface FrameCaptureUpdate {
  aiState: AiAgentState;
  webcamTrack: MediaStreamTrack | null;
  screenTrack: MediaStreamTrack | null;
}

type FrameSource = 'screen' | 'webcam';

async function defaultEncodeTrackFrame(track: MediaStreamTrack): Promise<CapturedJpegFrame | null> {
  if (typeof document === 'undefined' || !isTrackActive(track)) return null;

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track]);

  try {
    await video.play();
    if (!isTrackActive(track) || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }

    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    const scale = Math.min(1, FRAME_MAX_WIDTH / srcW, FRAME_MAX_HEIGHT / srcH);
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', FRAME_JPEG_QUALITY);
    const comma = dataUrl.indexOf(',');
    if (comma === -1) return null;

    return {
      jpegBase64: dataUrl.slice(comma + 1),
      width,
      height,
    };
  } catch {
    return null;
  } finally {
    video.pause();
    video.srcObject = null;
  }
}

function isTrackActive(track: MediaStreamTrack | null): track is MediaStreamTrack {
  return Boolean(track && track.enabled && track.readyState === 'live');
}

/**
 * Captures 1 fps downscaled JPEG snapshots (640x360, quality 0.6) ONLY while
 * Gemini is listening, capturing both screen share and webcam concurrently when active
 * and dropping any in-flight frame if a track is disabled/stopped mid-capture.
 */
export class FrameCaptureController {
  private readonly intervalMs: number;
  private readonly encodeTrackFrame: (track: MediaStreamTrack) => Promise<CapturedJpegFrame | null>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeTracks: Record<FrameSource, MediaStreamTrack | null> = {
    screen: null,
    webcam: null,
  };
  private inFlight: Record<FrameSource, boolean> = {
    screen: false,
    webcam: false,
  };
  private latestState: FrameCaptureUpdate = {
    aiState: 'absent',
    webcamTrack: null,
    screenTrack: null,
  };

  constructor(private readonly options: FrameCaptureOptions) {
    this.intervalMs = options.intervalMs ?? FRAME_INTERVAL_MS;
    this.encodeTrackFrame = options.encodeTrackFrame ?? defaultEncodeTrackFrame;
  }

  update(state: FrameCaptureUpdate): void {
    this.latestState = state;

    if (state.aiState !== 'listening') {
      this.stopTimer();
      this.activeTracks = { screen: null, webcam: null };
      return;
    }

    const screenTrack = isTrackActive(state.screenTrack) ? state.screenTrack : null;
    const webcamTrack = isTrackActive(state.webcamTrack) ? state.webcamTrack : null;
    this.activeTracks = { screen: screenTrack, webcam: webcamTrack };

    if (!screenTrack && !webcamTrack) {
      this.stopTimer();
      return;
    }

    if (!this.timer) {
      this.timer = setInterval(() => {
        this.captureAllOnce();
      }, this.intervalMs);
    }
  }

  dispose(): void {
    this.stopTimer();
    this.activeTracks = { screen: null, webcam: null };
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private captureAllOnce(): void {
    if (this.latestState.aiState !== 'listening') return;
    if (!this.activeTracks.screen && !this.activeTracks.webcam) {
      this.stopTimer();
      return;
    }
    void this.captureSource('screen');
    void this.captureSource('webcam');
  }

  private async captureSource(source: FrameSource): Promise<void> {
    if (this.inFlight[source] || this.latestState.aiState !== 'listening') {
      return;
    }
    const track = this.activeTracks[source];
    if (!isTrackActive(track)) {
      this.activeTracks[source] = null;
      return;
    }

    this.inFlight[source] = true;
    try {
      const encoded = await this.encodeTrackFrame(track);
      if (
        encoded &&
        this.latestState.aiState === 'listening' &&
        this.activeTracks[source] === track &&
        isTrackActive(track)
      ) {
        this.options.onFrame({
          jpegBase64: encoded.jpegBase64,
          source,
          width: encoded.width,
          height: encoded.height,
          timestamp: Date.now(),
        });
      }
    } finally {
      this.inFlight[source] = false;
    }
  }
}
