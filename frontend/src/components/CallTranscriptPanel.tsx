import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { TranscriptEntry } from '../webrtc/signaling';

interface CallTranscriptPanelProps {
  open: boolean;
  closing?: boolean;
  transcript: TranscriptEntry[];
  onClose: () => void;
  onCloseAnimationEnd?: () => void;
}

/**
 * Left-hand in-call sidebar displaying the live speech transcript.
 */
export function CallTranscriptPanel({
  open,
  closing = false,
  transcript,
  onClose,
  onCloseAnimationEnd,
}: CallTranscriptPanelProps) {
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      transcriptEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
    }
  }, [open, transcript]);

  if (!open) {
    return null;
  }

  const sortedTranscript = [...transcript].sort((a, b) => a.timestamp - b.timestamp);

  return (
    <aside
      data-testid="call-transcript-panel"
      aria-label="Call Transcript"
      onAnimationEnd={(e) => {
        if (closing && e.target === e.currentTarget) {
          onCloseAnimationEnd?.();
        }
      }}
      className={`${
        closing ? 'animate-panel-collapse-left' : 'animate-panel-expand-left'
      } flex h-full min-h-0 w-[min(92vw,24rem)] shrink-0 flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-lg backdrop-blur-md transition-all dark:border-white/[0.1] dark:bg-[#111827]/95`}
    >
      <div className="flex items-center justify-between border-b border-slate-200/80 px-4 py-3 dark:border-white/[0.08]">
        <div>
          <h2 className="font-ui-display text-sm font-semibold text-slate-900 dark:text-white">
            Live Transcript
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Participants &amp; AI speech ({transcript.length})
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close transcript panel"
          className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div data-testid="transcript-scroll" className="flex-1 min-h-0 overflow-y-auto p-4">
        <div className="flex flex-col gap-2.5">
          {sortedTranscript.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              Live speech transcription from participants and the AI assistant will appear here.
            </p>
          ) : (
            sortedTranscript.map((entry) => {
              const isAi = entry.role === 'ai';
              return (
                <div
                  key={entry.id}
                  data-testid={`transcript-entry-${entry.id}`}
                  className={`rounded-xl border p-3 ${
                    isAi
                      ? 'border-indigo-200/80 bg-indigo-50/60 dark:border-indigo-500/20 dark:bg-indigo-950/30'
                      : 'border-slate-200/90 bg-slate-50/80 dark:border-white/[0.08] dark:bg-slate-900/70'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-xs font-semibold ${
                        isAi
                          ? 'text-indigo-700 dark:text-indigo-300'
                          : 'text-slate-900 dark:text-white'
                      }`}
                    >
                      {entry.speaker}
                    </span>
                    <span className="text-[10px] text-slate-400 dark:text-slate-500">
                      {new Date(entry.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                  </div>
                  <p
                    className={`mt-1 text-xs leading-relaxed ${
                      entry.final
                        ? 'text-slate-700 dark:text-slate-200'
                        : 'italic text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {entry.text}
                  </p>
                </div>
              );
            })
          )}
          <div ref={transcriptEndRef} />
        </div>
      </div>
    </aside>
  );
}
