import { useEffect, useRef } from 'react';
import { MicOff } from 'lucide-react';

interface ParticipantTileProps {
  peerId: string;
  displayName: string;
  isLocal?: boolean;
  isMuted?: boolean;
  isCameraOff?: boolean;
  isActiveSpeaker?: boolean;
  compact?: boolean;
  videoStream?: MediaStream | null;
  audioStream?: MediaStream | null;
  onAudioBlocked?: (peerId: string, audioEl: HTMLAudioElement) => void;
  onAudioUnblocked?: (peerId: string) => void;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 0 || !parts[0]) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function ParticipantTile({
  peerId,
  displayName,
  isLocal = false,
  isMuted = false,
  isCameraOff = false,
  isActiveSpeaker = false,
  compact = false,
  videoStream = null,
  audioStream = null,
  onAudioBlocked,
  onAudioUnblocked,
}: ParticipantTileProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const showVideo = Boolean(videoStream) && !isCameraOff;

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = videoStream;
    }
  }, [videoStream, showVideo]);

  useEffect(() => {
    if (isLocal || !audioRef.current) return;
    const audioEl = audioRef.current;
    audioEl.srcObject = audioStream;
    if (!audioStream) {
      onAudioUnblocked?.(peerId);
      return;
    }
    let cancelled = false;
    void Promise.resolve(audioEl.play?.())
      .then(() => {
        if (!cancelled) onAudioUnblocked?.(peerId);
      })
      .catch(() => {
        if (!cancelled) onAudioBlocked?.(peerId, audioEl);
      });
    return () => {
      cancelled = true;
      onAudioUnblocked?.(peerId);
    };
  }, [audioStream, isLocal, peerId, onAudioBlocked, onAudioUnblocked]);

  return (
    <div
      data-testid={`participant-tile-${peerId}`}
      data-active-speaker={isActiveSpeaker ? 'true' : 'false'}
      className={`animate-tile-in relative overflow-hidden rounded-2xl border bg-white shadow-xs transition-all duration-300 dark:bg-[#111827] dark:shadow-none ${
        compact ? 'h-28 sm:h-32 shrink-0 aspect-video' : 'h-full w-full min-h-0'
      } ${
        isActiveSpeaker
          ? 'border-emerald-500/80 shadow-[0_0_0_2px_rgba(16,185,129,0.22)] dark:border-emerald-400/70 dark:shadow-[0_0_0_1px_rgba(52,211,153,0.35)]'
          : 'border-slate-200/90 dark:border-white/[0.08]'
      }`}
    >
      {showVideo ? (
        <video
          ref={videoRef}
          autoPlay
          muted={isLocal}
          playsInline
          className={`h-full w-full object-cover ${isLocal ? '-scale-x-100' : ''}`}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-slate-100 dark:bg-[#0F1522]">
          <div
            className={`flex items-center justify-center rounded-full border border-slate-200 bg-white font-ui-display font-semibold text-slate-700 shadow-xs dark:border-white/10 dark:bg-slate-800/80 dark:text-slate-200 ${
              compact ? 'h-10 w-10 text-sm' : 'h-14 w-14 sm:h-16 sm:w-16 text-lg'
            }`}
          >
            {initialsOf(displayName)}
          </div>
        </div>
      )}

      {!isLocal && audioStream && <audio ref={audioRef} autoPlay playsInline />}

      <div
        className={`glass-pill absolute flex items-center gap-1.5 rounded-full text-xs text-slate-900 dark:text-slate-100 ${
          compact ? 'bottom-2 left-2 px-2 py-0.5' : 'bottom-3 left-3 gap-2 px-3 py-1'
        }`}
      >
        <span className="max-w-[140px] truncate font-medium">
          {displayName}
          {isLocal ? ' (You)' : ''}
        </span>
        {isMuted && <MicOff className="h-3.5 w-3.5 text-rose-500 dark:text-rose-400" />}
      </div>
    </div>
  );
}
