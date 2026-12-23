export interface MicMeterHandle {
  start(stream: MediaStream, onLevel: (level: number) => void): void;
  stop(): void;
}

export function createBrowserMicMeter(): MicMeterHandle {
  let ctx: AudioContext | null = null;
  let rafId = 0;

  return {
    start(stream, onLevel) {
      this.stop();
      if (typeof AudioContext === 'undefined' || stream.getAudioTracks().length === 0) {
        onLevel(0);
        return;
      }
      ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const norm = (data[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / data.length);
        onLevel(Math.min(100, Math.round(rms * 280)));
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    },
    stop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (ctx) {
        void ctx.close().catch(() => undefined);
        ctx = null;
      }
    },
  };
}

interface MicLevelMeterProps {
  level: number;
}

export function MicLevelMeter({ level }: MicLevelMeterProps) {
  const clamped = Math.max(0, Math.min(100, level));
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs text-slate-500 dark:text-slate-400">Input level</span>
      <div
        role="progressbar"
        aria-label="Microphone input level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
        className="h-2 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
      >
        <div
          className="h-full rounded-full bg-emerald-500 transition-[width] duration-100 dark:bg-emerald-400"
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}
