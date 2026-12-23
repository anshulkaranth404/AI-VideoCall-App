import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Mic,
  MicOff,
  MonitorOff,
  MonitorUp,
  PhoneOff,
  Sparkles,
  Video,
  VideoOff,
} from 'lucide-react';
import type { ActiveAiAgentInfo, AgentSummary, AiAgentState } from '../webrtc/signaling';

interface ControlDockProps {
  micMuted: boolean;
  camOff: boolean;
  screenSharing: boolean;
  aiState: AiAgentState;
  availableAgents?: AgentSummary[];
  activeAgents?: ActiveAiAgentInfo[];
  maxSimultaneousAgents?: number;
  canPublishAudio?: boolean;
  canPublishVideo?: boolean;
  canPublishScreen?: boolean;
  canControlAi?: boolean;
  onToggleMic: () => void;
  onToggleCam: () => void;
  onToggleScreenShare: () => void;
  onToggleAiAgent: () => void;
  onInviteAgent?: (agentId: string) => void;
  onRemoveAgent?: (agentId: string) => void;
  onLeave: () => void;
  onEndMeeting?: () => void;
}

export function ControlDock({
  micMuted,
  camOff,
  screenSharing,
  aiState,
  availableAgents,
  activeAgents,
  maxSimultaneousAgents = 3,
  canPublishAudio = true,
  canPublishVideo = true,
  canPublishScreen = true,
  canControlAi = true,
  onToggleMic,
  onToggleCam,
  onToggleScreenShare,
  onToggleAiAgent,
  onInviteAgent,
  onRemoveAgent,
  onLeave,
  onEndMeeting,
}: ControlDockProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pickerOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [pickerOpen]);

  const multiAgentMode = Boolean(availableAgents && onInviteAgent);
  const currentActiveAgents = activeAgents ?? [];
  const activeIds = new Set(currentActiveAgents.map((a) => a.agentId));
  const atCapacity = currentActiveAgents.length >= maxSimultaneousAgents;

  const aiActive =
    aiState === 'listening' ||
    aiState === 'thinking' ||
    aiState === 'speaking' ||
    aiState === 'standby';
  const aiConnecting = aiState === 'connecting';

  return (
    <nav
      aria-label="Call controls"
      className="shrink-0 flex justify-center pt-3 max-w-full"
    >
      <div className="animate-dock-in glass-dock relative flex items-center gap-2 rounded-2xl px-3 py-2.5">
        <button
          type="button"
          onClick={onToggleMic}
          disabled={!canPublishAudio}
          aria-label={micMuted ? 'Unmute microphone' : 'Mute microphone'}
          className={`flex h-10 w-10 items-center justify-center rounded-xl border transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 ${
            micMuted
              ? 'border-rose-500/40 bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300'
              : 'border-slate-200 bg-slate-100/80 text-slate-700 hover:bg-slate-200/80 dark:border-white/[0.08] dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          {micMuted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
        </button>

        <button
          type="button"
          onClick={onToggleCam}
          disabled={!canPublishVideo}
          aria-label={camOff ? 'Enable camera' : 'Disable camera'}
          className={`flex h-10 w-10 items-center justify-center rounded-xl border transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 ${
            camOff
              ? 'border-rose-500/40 bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300'
              : 'border-slate-200 bg-slate-100/80 text-slate-700 hover:bg-slate-200/80 dark:border-white/[0.08] dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          {camOff ? <VideoOff className="h-4 w-4" /> : <Video className="h-4 w-4" />}
        </button>

        <button
          type="button"
          onClick={onToggleScreenShare}
          disabled={!canPublishScreen}
          aria-label={screenSharing ? 'Stop sharing screen' : 'Share screen'}
          className={`flex h-10 w-10 items-center justify-center rounded-xl border transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 ${
            screenSharing
              ? 'border-sky-500/40 bg-sky-50 text-sky-700 dark:border-sky-400/40 dark:bg-sky-500/15 dark:text-sky-200'
              : 'border-slate-200 bg-slate-100/80 text-slate-700 hover:bg-slate-200/80 dark:border-white/[0.08] dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          {screenSharing ? <MonitorOff className="h-4 w-4" /> : <MonitorUp className="h-4 w-4" />}
        </button>

        <div className="mx-1 h-6 w-px bg-slate-200 dark:bg-white/10" />

        {multiAgentMode ? (
          <div ref={pickerRef} className="relative">
            <button
              type="button"
              onClick={() => setPickerOpen((prev) => !prev)}
              disabled={!canControlAi}
              aria-expanded={pickerOpen}
              aria-haspopup="dialog"
              aria-label={`Agents (${currentActiveAgents.length}/${maxSimultaneousAgents})`}
              className={`flex h-10 items-center gap-2 rounded-xl border px-3.5 text-xs font-semibold transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${
                currentActiveAgents.length > 0
                  ? 'border-amber-500/35 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-400/35 dark:bg-amber-500/10 dark:text-amber-200 dark:hover:bg-amber-500/20'
                  : 'border-slate-900 bg-slate-900 text-white hover:bg-slate-800 dark:border-white/20 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white'
              }`}
            >
              <Bot className="h-3.5 w-3.5" />
              <span>
                Agents ({currentActiveAgents.length}/{maxSimultaneousAgents})
              </span>
            </button>

            {pickerOpen && (
              <div
                role="dialog"
                aria-label="Select AI Agents"
                className="absolute bottom-12 right-0 z-40 w-72 rounded-2xl border border-slate-200/95 bg-white p-3 shadow-xl dark:border-white/15 dark:bg-[#111827] dark:text-slate-100"
              >
                <div className="mb-2 flex items-center justify-between border-b border-slate-200/80 pb-2 dark:border-white/10">
                  <span className="text-xs font-semibold">AI Agents</span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {currentActiveAgents.length}/{maxSimultaneousAgents} active
                  </span>
                </div>
                <ul className="max-h-60 space-y-1.5 overflow-y-auto">
                  {(availableAgents ?? []).map((agent) => {
                    const isActive = activeIds.has(agent.agentId);
                    return (
                      <li
                        key={agent.agentId}
                        className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 px-2.5 py-2 text-xs dark:border-white/10"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-slate-900 dark:text-white">
                            {agent.name}
                          </p>
                          <p className="text-[10px] text-slate-500 dark:text-slate-400">
                            {isActive ? 'In call' : agent.isFallback ? 'Default' : agent.voice}
                          </p>
                        </div>
                        {isActive ? (
                          <button
                            type="button"
                            disabled={!canControlAi}
                            onClick={() => onRemoveAgent?.(agent.agentId)}
                            className="shrink-0 rounded-lg border border-rose-300 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-500/30 dark:text-rose-300 dark:hover:bg-rose-500/10"
                          >
                            Remove
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!canControlAi || atCapacity}
                            onClick={() => onInviteAgent?.(agent.agentId)}
                            className="shrink-0 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-100 dark:text-slate-950"
                          >
                            Invite
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={onToggleAiAgent}
            disabled={aiConnecting || !canControlAi}
            aria-label={
              aiConnecting
                ? 'Connecting AI'
                : aiActive
                  ? 'Remove AI Agent'
                  : 'Add AI Agent'
            }
            className={`flex h-10 items-center gap-2 rounded-xl border px-3.5 text-xs font-semibold transition-all duration-200 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${
              aiActive
                ? 'border-amber-500/35 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-400/35 dark:bg-amber-500/10 dark:text-amber-200 dark:hover:bg-amber-500/20'
                : 'border-slate-900 bg-slate-900 text-white hover:bg-slate-800 dark:border-white/20 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {aiConnecting
                ? 'Connecting AI...'
                : aiActive
                  ? 'Remove AI Agent'
                  : 'Add AI Agent'}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={onLeave}
          aria-label="Leave call"
          className="flex h-10 items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-600 px-3.5 text-xs font-semibold text-white transition-all duration-200 hover:bg-rose-500 active:scale-95 dark:bg-rose-600/80"
        >
          <PhoneOff className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Leave</span>
        </button>

        {onEndMeeting && (
          <button
            type="button"
            onClick={onEndMeeting}
            aria-label="End meeting for all"
            className="flex h-10 items-center gap-1.5 rounded-xl border border-rose-700/60 bg-rose-800 px-3 text-xs font-semibold text-white transition-all duration-200 hover:bg-rose-700 active:scale-95"
          >
            <span>End for All</span>
          </button>
        )}
      </div>
    </nav>
  );
}
