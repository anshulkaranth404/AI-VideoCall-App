import { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  X,
} from 'lucide-react';
import { copySessionMarkdown, downloadSessionMarkdown } from '../utils/sessionMarkdown';
import type {
  ArtifactBadgeTone,
  CallArtifact,
  CallSession,
  TranscriptEntry,
} from '../webrtc/signaling';
import { MarkdownContent } from './MarkdownContent';

interface CallWorkspacePanelProps {
  open: boolean;
  closing?: boolean;
  sessionId?: string | null;
  startedAt?: number;
  participants?: string[];
  artifacts: CallArtifact[];
  transcript?: TranscriptEntry[];
  canDismissArtifacts?: boolean;
  onClose: () => void;
  onCloseAnimationEnd?: () => void;
  onDismissArtifact: (artifactId: string) => void;
}

function badgeToneClass(tone?: ArtifactBadgeTone): string {
  switch (tone) {
    case 'danger':
      return 'border-rose-500/30 bg-rose-50 text-rose-700 dark:border-rose-400/30 dark:bg-rose-500/15 dark:text-rose-200';
    case 'warning':
      return 'border-amber-500/30 bg-amber-50 text-amber-800 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-200';
    case 'success':
      return 'border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-200';
    case 'info':
      return 'border-sky-500/30 bg-sky-50 text-sky-700 dark:border-sky-400/30 dark:bg-sky-500/15 dark:text-sky-200';
    default:
      return 'border-slate-200 bg-slate-100 text-slate-700 dark:border-white/10 dark:bg-slate-800 dark:text-slate-300';
  }
}

export function CallWorkspacePanel({
  open,
  closing = false,
  sessionId,
  startedAt,
  participants = [],
  artifacts,
  transcript = [],
  canDismissArtifacts = true,
  onClose,
  onCloseAnimationEnd,
  onDismissArtifact,
}: CallWorkspacePanelProps) {
  const [copied, setCopied] = useState(false);

  if (!open) {
    return null;
  }

  const exportableSession: CallSession = {
    sessionId: sessionId || 'active-session',
    roomId: 'default',
    status: 'active',
    startedAt: startedAt ?? Date.now(),
    endedAt: null,
    participants,
    artifacts,
    transcript,
  };

  const handleCopy = async () => {
    const ok = await copySessionMarkdown(exportableSession).catch(() => false);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <aside
      data-testid="call-workspace-panel"
      aria-label="Call Workspace"
      onAnimationEnd={(e) => {
        if (closing && e.target === e.currentTarget) {
          onCloseAnimationEnd?.();
        }
      }}
      className={`${
        closing ? 'animate-panel-collapse-right' : 'animate-panel-expand-right'
      } flex h-full min-h-0 w-[min(92vw,24rem)] shrink-0 flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-lg backdrop-blur-md transition-all dark:border-white/[0.1] dark:bg-[#111827]/95`}
    >
      <div className="flex items-center justify-between border-b border-slate-200/80 px-4 py-3 dark:border-white/[0.08]">
        <div>
          <h2 className="font-ui-display text-sm font-semibold text-slate-900 dark:text-white">
            Call Workspace
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Generated cards &amp; tool results ({artifacts.length})
          </p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void handleCopy()}
            aria-label="Copy session Markdown"
            title="Copy Markdown"
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-100"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => downloadSessionMarkdown(exportableSession)}
            aria-label="Download session Markdown"
            title="Download Markdown"
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-100"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close workspace panel"
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div data-testid="workspace-artifacts-scroll" className="flex-1 min-h-0 overflow-y-auto p-4">
        <div className="flex flex-col gap-3">
          {artifacts.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              Generated cards and tool results shared during the call will appear here.
            </p>
          ) : (
            artifacts.map((artifact) => {
              const isGeneratedCard =
                artifact.sourceTool === 'generate_card' || artifact.kind === 'card';
              return (
              <div
                key={artifact.id}
                data-testid={`artifact-card-${artifact.id}`}
                className="rounded-xl border border-slate-200/90 bg-slate-50/80 p-3.5 dark:border-white/[0.08] dark:bg-slate-900/70"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    {!isGeneratedCard && artifact.kind && (
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                        {artifact.kind}
                      </span>
                    )}
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      {artifact.title}
                    </h3>
                    {artifact.subtitle && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {artifact.subtitle}
                      </p>
                    )}
                  </div>
                  {canDismissArtifacts && (
                    <button
                      type="button"
                      onClick={() => onDismissArtifact(artifact.id)}
                      aria-label={`Dismiss ${artifact.title}`}
                      className="rounded-md p-1 text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-white/10 dark:hover:text-slate-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {artifact.badges && artifact.badges.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {artifact.badges.map((badge, idx) => (
                      <span
                        key={idx}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badgeToneClass(
                          badge.tone,
                        )}`}
                      >
                        {badge.label}
                      </span>
                    ))}
                  </div>
                )}

                {artifact.summary && (
                  <p className="mt-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                    {artifact.summary}
                  </p>
                )}

                {artifact.fields && artifact.fields.length > 0 && (
                  <dl className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-slate-200/70 pt-2.5 text-[11px] dark:border-white/[0.06]">
                    {artifact.fields.map((field, idx) => (
                      <div key={idx}>
                        <dt className="text-slate-400 dark:text-slate-500">{field.label}</dt>
                        <dd className="font-medium text-slate-800 dark:text-slate-200">
                          {field.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}

                {artifact.bodyMarkdown && (
                  <div className="mt-2.5 rounded-lg bg-white/80 p-2.5 dark:bg-slate-950/60">
                    <MarkdownContent markdown={artifact.bodyMarkdown} />
                  </div>
                )}
              </div>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}
