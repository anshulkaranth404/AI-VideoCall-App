import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameCaptureController, type CapturedJpegFrame } from '../src/webrtc/FrameCapture';

function makeTrack(id: string, enabled = true, readyState: MediaStreamTrackState = 'live') {
  return { id, kind: 'video', enabled, readyState } as unknown as MediaStreamTrack;
}

describe('REQ-15 (REQ-3): Client-side 1 fps video/screen-share JPEG frame capture', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-15: captures both screen and webcam concurrently at 1fps only while aiState is listening', async () => {
    vi.useFakeTimers();

    const capturedFrames: Array<{ source: 'screen' | 'webcam'; frame: CapturedJpegFrame }> = [];
    const encoder = vi.fn(async (track: MediaStreamTrack): Promise<CapturedJpegFrame | null> => ({
      jpegBase64: `encoded-${track.id}`,
      width: 640,
      height: 360,
    }));

    const controller = new FrameCaptureController({
      intervalMs: 1000,
      encodeTrackFrame: encoder,
      onFrame: (payload) => {
        capturedFrames.push({
          source: payload.source,
          frame: {
            jpegBase64: payload.jpegBase64,
            width: payload.width,
            height: payload.height,
          },
        });
      },
    });

    const webcamTrack = makeTrack('cam-1');
    const screenTrack = makeTrack('scr-1');

    // Absent AI -> zero frames captured
    controller.update({ aiState: 'absent', webcamTrack, screenTrack });
    await vi.advanceTimersByTimeAsync(2500);
    expect(capturedFrames).toHaveLength(0);

    // Listening with BOTH screen and webcam -> captures BOTH on each tick
    controller.update({ aiState: 'listening', webcamTrack, screenTrack });
    await vi.advanceTimersByTimeAsync(2100);
    expect(capturedFrames).toHaveLength(4);
    expect(capturedFrames.filter((f) => f.source === 'screen')).toHaveLength(2);
    expect(capturedFrames.filter((f) => f.source === 'webcam')).toHaveLength(2);
    expect(capturedFrames[0].frame.jpegBase64).toBe('encoded-scr-1');
    expect(capturedFrames[1].frame.jpegBase64).toBe('encoded-cam-1');

    // Transition to thinking / speaking (turn locked) -> pauses immediately
    controller.update({ aiState: 'thinking', webcamTrack, screenTrack });
    await vi.advanceTimersByTimeAsync(3000);
    expect(capturedFrames).toHaveLength(4);

    controller.update({ aiState: 'speaking', webcamTrack, screenTrack });
    await vi.advanceTimersByTimeAsync(2000);
    expect(capturedFrames).toHaveLength(4);

    // Back to listening with webcam disabled while screen stays active -> captures screen only
    controller.update({
      aiState: 'listening',
      webcamTrack: makeTrack('cam-1', false, 'live'),
      screenTrack,
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(capturedFrames).toHaveLength(5);
    expect(capturedFrames[4].source).toBe('screen');

    // Screen removed while webcam re-enabled -> captures webcam only
    controller.update({
      aiState: 'listening',
      webcamTrack: makeTrack('cam-1', true, 'live'),
      screenTrack: null,
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(capturedFrames).toHaveLength(6);
    expect(capturedFrames[5].source).toBe('webcam');
    expect(capturedFrames[5].frame.jpegBase64).toBe('encoded-cam-1');

    // Disabled/ended webcam -> stops cleanly
    controller.update({
      aiState: 'listening',
      webcamTrack: makeTrack('cam-1', false, 'live'),
      screenTrack: null,
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(capturedFrames).toHaveLength(6);

    controller.dispose();
  });

  it('REQ-3: drops in-flight encoded frame if camera turns off before encoding completes', async () => {
    vi.useFakeTimers();

    const capturedFrames: Array<{ source: 'screen' | 'webcam'; jpegBase64: string }> = [];
    let resolveCamEncode!: (val: CapturedJpegFrame | null) => void;

    const controller = new FrameCaptureController({
      intervalMs: 1000,
      encodeTrackFrame: vi.fn(
        () =>
          new Promise<CapturedJpegFrame | null>((resolve) => {
            resolveCamEncode = resolve;
          }),
      ),
      onFrame: (payload) => {
        capturedFrames.push({ source: payload.source, jpegBase64: payload.jpegBase64 });
      },
    });

    const webcamTrack = makeTrack('cam-race', true, 'live');
    controller.update({ aiState: 'listening', webcamTrack, screenTrack: null });

    // Trigger interval tick -> encode starts and is pending
    await vi.advanceTimersByTimeAsync(1000);

    // User turns camera off while encode is in-flight
    webcamTrack.enabled = false;
    controller.update({ aiState: 'listening', webcamTrack: null, screenTrack: null });

    // In-flight encode resolves late -> MUST NOT emit stale webcam frame
    resolveCamEncode({ jpegBase64: 'stale-cam-frame', width: 640, height: 360 });
    await Promise.resolve();
    await Promise.resolve();

    expect(capturedFrames).toHaveLength(0);
    controller.dispose();
  });
});
