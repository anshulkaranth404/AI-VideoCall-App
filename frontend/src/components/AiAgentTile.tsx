import { Loader2, Lock, Mic, Pause, Play, Sparkles, X } from 'lucide-react';
import type { AiAgentState, ToolStatusEvent } from '../webrtc/signaling';

interface AiAgentTileProps {
  aiState: AiAgentState;
  agentName?: string;
  statusMessage?: string | null;
  bargeInEnabled?: boolean;
  compact?: boolean;
  canControlAi?: boolean;
  onToggleBargeIn?: () => void;
  onToggleStandby?: () => void;
  onRemove?: () => void;
  toolStatus?: ToolStatusEvent | null;
}

const SPEAKING_BARS = [
  { heightClass: 'h-4', toneClass: 'bg-emerald-500/80 dark:bg-emerald-400/80', delay: '0ms', duration: '0.78s' },
  { heightClass: 'h-8', toneClass: 'bg-emerald-500 dark:bg-emerald-300', delay: '140ms', duration: '0.92s' },
  { heightClass: 'h-5', toneClass: 'bg-emerald-500/90 dark:bg-emerald-400/90', delay: '280ms', duration: '0.84s' },
  { heightClass: 'h-7', toneClass: 'bg-emerald-500 dark:bg-emerald-300', delay: '90ms', duration: '1.02s' },
  { heightClass: 'h-3', toneClass: 'bg-emerald-500/70 dark:bg-emerald-400/70', delay: '220ms', duration: '0.74s' },
];

export function AiAgentTile({
  aiState,
  agentName = 'AI Assistant',
  bargeInEnabled = false,
  compact = false,
  canControlAi = true,
  onToggleBargeIn,
  onToggleStandby,
  onRemove,
  toolStatus = null,
}: AiAgentTileProps) {
  if (aiState === 'absent') {
    return null;
  }

  const isStandby = aiState === 'standby';
  const isSpeaking = aiState === 'speaking';
  const isTurnLocked = !bargeInEnabled && (aiState === 'thinking' || isSpeaking);
  const standbyDisabled = aiState === 'connecting' || aiState === 'error';

  return (
    <div
      data-testid="ai-agent-tile"
      data-active-speaker={isSpeaking ? 'true' : 'false'}
      className={`animate-tile-in relative overflow-hidden rounded-2xl border bg-white shadow-xs flex flex-col justify-between transition-all duration-300 dark:bg-[#111827] dark:shadow-none ${
        compact ? 'h-28 sm:h-32 shrink-0 aspect-video p-2.5' : 'h-full w-full min-h-0 p-3 sm:p-4'
      } ${
        isStandby
          ? 'border-amber-500/40 opacity-85 dark:border-amber-400/35'
          : isTurnLocked
            ? 'border-sky-500/50 shadow-[0_0_0_2px_rgba(14,165,233,0.18)] dark:border-sky-400/50 dark:shadow-[0_0_0_1px_rgba(56,189,248,0.25)]'
            : isSpeaking
              ? 'border-emerald-500/80 shadow-[0_0_0_2px_rgba(16,185,129,0.22)] dark:border-emerald-400/70 dark:shadow-[0_0_0_1px_rgba(52,211,153,0.35)]'
              : 'border-slate-200/90 dark:border-white/[0.08]'
      }`}
    >
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <div
            className={`flex shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-100 text-slate-700 dark:border-white/10 dark:bg-slate-900 dark:text-slate-200 ${
              compact ? 'h-7 w-7' : 'h-8 w-8 sm:h-9 sm:w-9'
            }`}
          >
            <Sparkles className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          </div>
          <div className="min-w-0">
            <p className="font-ui-display truncate text-xs sm:text-sm font-semibold text-slate-900 dark:text-white">
              {agentName}
            </p>
            {!compact && (
              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                {isStandby ? 'Standby · Context preserved' : 'Live Audio + Vision'}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="ai-standby-toggle"
            disabled={standbyDisabled}
            aria-pressed={isStandby}
            aria-label={isStandby ? 'Resume AI agent from standby' : 'Put AI agent on standby'}
            onClick={onToggleStandby}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors duration-200 active:scale-95 disabled:opacity-50 ${
              isStandby
                ? 'border-amber-500/40 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25'
                : 'border-slate-200 bg-slate-100 text-slate-700 hover:bg-slate-200 dark:border-white/15 dark:bg-slate-900/80 dark:text-slate-200 dark:hover:bg-slate-800/90'
            }`}
          >
            {isStandby ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
            {!compact && (isStandby ? 'Resume' : 'Standby')}
          </button>
          {onRemove && canControlAi && (
            <button
              type="button"
              aria-label={`Remove ${agentName}`}
              title={`Remove ${agentName}`}
              onClick={onRemove}
              className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-slate-200 bg-slate-100 text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 dark:border-white/15 dark:bg-slate-900/80 dark:text-slate-300 dark:hover:border-rose-500/40 dark:hover:bg-rose-500/15 dark:hover:text-rose-300"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-1 min-h-0 items-center justify-center">
        <div
          data-testid="ai-equalizer"
          className={`flex items-end gap-1.5 ${compact ? 'h-5' : 'h-8'}`}
          aria-hidden="true"
        >
          {SPEAKING_BARS.map((bar, index) => (
            <span
              key={index}
              className={
                isSpeaking
                  ? `animate-eq-bar w-1 ${bar.heightClass} rounded-full ${bar.toneClass}`
                  : 'w-1 h-1 rounded-full bg-slate-300 transition-all duration-300 dark:bg-slate-600'
              }
              style={
                isSpeaking
                  ? { animationDelay: bar.delay, animationDuration: bar.duration }
                  : undefined
              }
            />
          ))}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
        <div className="min-w-0 truncate">
          {isStandby ? (
            <span
              data-testid="ai-standby-badge"
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200"
            >
              Standby
            </span>
          ) : (
            toolStatus?.status === 'running' && (
              <span
                data-testid="ai-tool-status"
                className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-sky-500/30 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-400/30 dark:bg-sky-500/15 dark:text-sky-200"
              >
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                <span className="truncate">{toolStatus.displayName}</span>
              </span>
            )
          )}
        </div>
        <button
          type="button"
          data-testid="ai-barge-in-toggle"
          aria-pressed={bargeInEnabled}
          aria-label={bargeInEnabled ? 'Disable barge-in' : 'Enable barge-in'}
          onClick={onToggleBargeIn}
          className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors duration-200 active:scale-95 ${
            bargeInEnabled
              ? 'border-emerald-500/40 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-400/40 dark:bg-emerald-950/60 dark:text-emerald-200 dark:hover:bg-emerald-900/70'
              : 'border-slate-200 bg-slate-100 text-slate-700 hover:bg-slate-200 dark:border-white/15 dark:bg-slate-900/80 dark:text-slate-200 dark:hover:bg-slate-800/90'
          }`}
        >
          {bargeInEnabled ? <Mic className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
          {bargeInEnabled ? 'Barge-In: On' : 'Barge-In: Off'}
        </button>
      </div>
    </div>
  );
}
