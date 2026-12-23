import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ActiveAiAgentInfo, AiAgentState, ToolStatusEvent } from '../webrtc/signaling';
import { AiAgentTile } from './AiAgentTile';
import { ParticipantTile } from './ParticipantTile';

export interface CallParticipant {
  peerId: string;
  displayName: string;
  isLocal?: boolean;
  isMuted?: boolean;
  isCameraOff?: boolean;
  videoStream?: MediaStream | null;
  audioStream?: MediaStream | null;
}

export interface ScreenShareView {
  peerId: string;
  displayName: string;
  stream: MediaStream | null;
}

interface VideoGridProps {
  participants: CallParticipant[];
  activeSpeakerId: string | null;
  aiState: AiAgentState;
  aiMessage?: string | null;
  aiAgents?: ActiveAiAgentInfo[];
  canControlAi?: boolean;
  bargeInEnabled?: boolean;
  onToggleBargeIn?: () => void;
  onToggleStandby?: () => void;
  onToggleAgentStandby?: (agentId: string, nextStandby: boolean) => void;
  onRemoveAgent?: (agentId: string) => void;
  toolStatus?: ToolStatusEvent | null;
  toolStatusesByAgent?: Record<string, ToolStatusEvent | null>;
  screenShare?: ScreenShareView | null;
  screenShares?: ScreenShareView[];
  activeScreenSharePeerId?: string | null;
  onSelectScreenShare?: (peerId: string) => void;
  onParticipantAudioBlocked?: (peerId: string, audioEl: HTMLAudioElement) => void;
  onParticipantAudioUnblocked?: (peerId: string) => void;
}

const MAX_TILES_PER_PAGE = 6;

type GridItem =
  | { kind: 'participant'; participant: CallParticipant }
  | { kind: 'ai'; agent?: ActiveAiAgentInfo };

function buildGridItems(
  participants: CallParticipant[],
  aiVisible: boolean,
  aiAgents?: ActiveAiAgentInfo[],
): GridItem[] {
  const items: GridItem[] = participants.map((participant) => ({
    kind: 'participant',
    participant,
  }));
  const activeAgentList = aiAgents && aiAgents.length > 0 ? aiAgents : null;
  if (!activeAgentList && !aiVisible) {
    return items;
  }
  const localIndex = participants.findIndex((p) => p.isLocal);
  const insertIndex = localIndex >= 0 ? localIndex + 1 : participants.length > 0 ? 1 : 0;
  const aiItems: GridItem[] = activeAgentList
    ? activeAgentList.map((agent) => ({ kind: 'ai', agent }))
    : [{ kind: 'ai' }];
  items.splice(insertIndex, 0, ...aiItems);
  return items;
}

function getGridLayoutClasses(totalTiles: number): string {
  if (totalTiles <= 1) {
    return 'grid-cols-1 grid-rows-1 max-w-5xl mx-auto';
  }
  if (totalTiles === 2) {
    return 'grid-cols-1 md:grid-cols-2 grid-rows-2 md:grid-rows-1 max-w-6xl mx-auto';
  }
  if (totalTiles === 3) {
    return 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 grid-rows-3 sm:grid-rows-2 lg:grid-rows-1 max-w-6xl mx-auto';
  }
  if (totalTiles === 4) {
    return 'grid-cols-2 grid-rows-2 max-w-5xl mx-auto';
  }
  return 'grid-cols-2 lg:grid-cols-3 grid-rows-3 lg:grid-rows-2 max-w-6xl mx-auto';
}

export function VideoGrid({
  participants,
  activeSpeakerId,
  aiState,
  aiMessage,
  aiAgents,
  canControlAi = true,
  bargeInEnabled = false,
  onToggleBargeIn,
  onToggleStandby,
  onToggleAgentStandby,
  onRemoveAgent,
  toolStatus = null,
  toolStatusesByAgent,
  screenShare,
  screenShares,
  activeScreenSharePeerId,
  onSelectScreenShare,
  onParticipantAudioBlocked,
  onParticipantAudioUnblocked,
}: VideoGridProps) {
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const [internalScreenPeerId, setInternalScreenPeerId] = useState<string | null>(null);
  const [page, setPage] = useState(0);

  const aiVisible = aiState !== 'absent' || Boolean(aiAgents && aiAgents.length > 0);
  const gridItems = buildGridItems(participants, aiVisible, aiAgents);
  const totalPages = Math.max(1, Math.ceil(gridItems.length / MAX_TILES_PER_PAGE));
  const safePage = Math.min(page, totalPages - 1);
  const visibleItems =
    totalPages > 1
      ? gridItems.slice(safePage * MAX_TILES_PER_PAGE, (safePage + 1) * MAX_TILES_PER_PAGE)
      : gridItems;

  const allScreenShares: ScreenShareView[] =
    screenShares && screenShares.length > 0
      ? screenShares
      : screenShare
        ? [screenShare]
        : [];

  const targetScreenPeerId = activeScreenSharePeerId ?? internalScreenPeerId;
  const activeScreenShare =
    allScreenShares.find((s) => s.peerId === targetScreenPeerId) ?? allScreenShares[0] ?? null;

  useEffect(() => {
    if (screenVideoRef.current) {
      screenVideoRef.current.srcObject = activeScreenShare?.stream ?? null;
    }
  }, [activeScreenShare?.stream]);

  const totalTiles = visibleItems.length;

  const gridLayoutClass = getGridLayoutClasses(totalTiles);
  const isScreenSharing = Boolean(activeScreenShare);

  return (
    <div className="flex h-full w-full flex-1 min-h-0 flex-col gap-3 overflow-hidden">
      {activeScreenShare && (
        <div
          data-testid="screen-share-stage"
          className="animate-tile-in relative flex-1 min-h-0 w-full overflow-hidden rounded-2xl border border-slate-200/90 bg-slate-950 shadow-sm dark:border-white/[0.1] dark:bg-black"
        >
          <video ref={screenVideoRef} autoPlay muted playsInline className="h-full w-full object-contain" />
          <div className="glass-pill absolute left-4 top-4 rounded-full px-3 py-1 text-xs font-medium text-slate-900 dark:text-slate-200">
            {activeScreenShare.displayName} is presenting
          </div>
          {allScreenShares.length > 1 && (
            <div className="absolute right-4 top-4 flex flex-wrap items-center gap-1.5">
              {allScreenShares.map((s) => {
                const selected = s.peerId === activeScreenShare.peerId;
                return (
                  <button
                    key={s.peerId}
                    type="button"
                    aria-label={`Switch screen share to ${s.displayName}`}
                    onClick={() => {
                      setInternalScreenPeerId(s.peerId);
                      onSelectScreenShare?.(s.peerId);
                    }}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                      selected
                        ? 'bg-emerald-600 text-white shadow-xs'
                        : 'glass-pill text-slate-800 hover:bg-white/90 dark:text-slate-200 dark:hover:bg-slate-800/90'
                    }`}
                  >
                    {s.displayName}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div
        data-testid="participant-grid"
        className={
          isScreenSharing
            ? 'flex shrink-0 items-stretch gap-3 overflow-x-auto pb-1'
            : `grid flex-1 w-full min-h-0 gap-3 sm:gap-4 ${gridLayoutClass}`
        }
      >
        {visibleItems.map((item) =>
          item.kind === 'ai' ? (
            item.agent ? (
              <AiAgentTile
                key={`ai-agent:${item.agent.agentId}`}
                aiState={item.agent.state}
                agentName={item.agent.name}
                statusMessage={item.agent.message ?? aiMessage}
                bargeInEnabled={bargeInEnabled}
                compact={isScreenSharing}
                canControlAi={canControlAi}
                onToggleBargeIn={onToggleBargeIn}
                onToggleStandby={() =>
                  onToggleAgentStandby
                    ? onToggleAgentStandby(item.agent!.agentId, item.agent!.state !== 'standby')
                    : onToggleStandby?.()
                }
                onRemove={onRemoveAgent ? () => onRemoveAgent(item.agent!.agentId) : undefined}
                toolStatus={toolStatusesByAgent?.[item.agent.agentId] ?? toolStatus}
              />
            ) : (
              <AiAgentTile
                key="ai-agent"
                aiState={aiState}
                statusMessage={aiMessage}
                bargeInEnabled={bargeInEnabled}
                compact={isScreenSharing}
                canControlAi={canControlAi}
                onToggleBargeIn={onToggleBargeIn}
                onToggleStandby={onToggleStandby}
                toolStatus={toolStatus}
              />
            )
          ) : (
            <ParticipantTile
              key={item.participant.peerId}
              peerId={item.participant.peerId}
              displayName={item.participant.displayName}
              isLocal={item.participant.isLocal}
              isMuted={item.participant.isMuted}
              isCameraOff={item.participant.isCameraOff}
              isActiveSpeaker={activeSpeakerId === item.participant.peerId}
              compact={isScreenSharing}
              videoStream={item.participant.videoStream}
              audioStream={item.participant.audioStream}
              onAudioBlocked={onParticipantAudioBlocked}
              onAudioUnblocked={onParticipantAudioUnblocked}
            />
          ),
        )}
      </div>

      {totalPages > 1 && (
        <div
          data-testid="grid-pagination"
          className="flex shrink-0 items-center justify-center gap-2"
        >
          <button
            type="button"
            aria-label="Previous page"
            disabled={safePage === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            className="glass-pill inline-flex h-7 w-7 items-center justify-center rounded-full text-slate-700 transition hover:bg-white disabled:opacity-40 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
            Page {safePage + 1} of {totalPages}
          </span>
          <button
            type="button"
            aria-label="Next page"
            disabled={safePage >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            className="glass-pill inline-flex h-7 w-7 items-center justify-center rounded-full text-slate-700 transition hover:bg-white disabled:opacity-40 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
