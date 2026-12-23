import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Check, Copy, Layers, MessageSquareText, Mic, MicOff, Video, VideoOff } from 'lucide-react';
import type { types as msTypes } from 'mediasoup-client';
import { useAuth, type MaskedMcpToolConfig } from '../auth/AuthContext';
import {
  NoiseCanceller,
  type NoiseCancellerStatus,
} from '../audio/NoiseCanceller';
import {
  SoundEffectsPlayer,
  type SoundEffectsLike,
} from '../audio/SoundEffects';
import { CallTranscriptPanel } from '../components/CallTranscriptPanel';
import {
  CallWorkspacePanel,
} from '../components/CallWorkspacePanel';
import { ControlDock } from '../components/ControlDock';
import { DeviceSelector } from '../components/DeviceSelector';
import { Header } from '../components/Header';
import { ThemeToggle } from '../components/ThemeToggle';
import {
  MicLevelMeter,
  createBrowserMicMeter,
  type MicMeterHandle,
} from '../components/MicLevelMeter';
import {
  VideoGrid,
  type CallParticipant,
  type ScreenShareView,
} from '../components/VideoGrid';
import { FrameCaptureController } from '../webrtc/FrameCapture';
import { resolveUniquePeerLabels } from '../utils/peerLabels';
import { extractRoomId } from '../utils/roomId';
import {
  MediasoupClient,
  type MediasoupClientOptions,
  type RemoteTrackEvent,
} from '../webrtc/MediasoupClient';
import {
  SignalingClient,
  type ActiveAiAgentInfo,
  type AgentSummary,
  type AiAgentState,
  type CallArtifact,
  type MediaSourceKind,
  type ProducerInfo,
  type RoomRole,
  type RoomStatusResponse,
  type ToolStatusEvent,
  type TranscriptEntry,
} from '../webrtc/signaling';

const CLIENT_ID_STORAGE_KEY = 'aether_client_id';

function getOrCreateClientId(): string {
  try {
    const existing = window.sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing) return existing;
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `client-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    window.sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `client-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  }
}

export interface NoiseCancellerLike {
  init(inputStream: MediaStream): Promise<MediaStream>;
  replaceInputStream(newStream: MediaStream): MediaStream;
  resume?(): Promise<void>;
  getStatus(): NoiseCancellerStatus;
  getOutputStream(): MediaStream | null;
  dispose(): Promise<void>;
}

export interface MediasoupClientLike {
  init(rtpCapabilities: msTypes.RtpCapabilities): Promise<void>;
  startMedia(
    audioTrack: MediaStreamTrack | null,
    videoTrack: MediaStreamTrack | null,
    initialMuted?: { micMuted?: boolean; camMuted?: boolean },
  ): Promise<void>;
  setMicMuted?(muted: boolean): Promise<void>;
  setCamMuted?(muted: boolean): Promise<void>;
  replaceAudioTrack?(track: MediaStreamTrack | null): Promise<void>;
  replaceVideoTrack?(track: MediaStreamTrack | null): Promise<void>;
  startScreenShare?(track: MediaStreamTrack): Promise<void>;
  stopScreenShare?(): Promise<void>;
  consumeProducer?(info: ProducerInfo): Promise<void>;
  removeRemoteProducer?(producerId: string): void;
  setPreferredLayers?(consumerId: string, spatialLayer: number, temporalLayer?: number): Promise<void>;
  dispose(): Promise<void>;
}

const SIDEBAR_TOGGLE_BUTTON_CLASS =
  'relative flex h-10 w-10 shrink-0 self-center items-center justify-center rounded-full border border-slate-200/90 bg-white/80 text-slate-600 shadow-xs backdrop-blur-md transition hover:border-slate-300 hover:bg-white hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#111827]/80 dark:text-slate-300 dark:hover:border-white/20 dark:hover:bg-[#111827] dark:hover:text-white';

const PANEL_CLOSE_DURATION_MS = 340;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export interface JoinPageDependencies {
  createNoiseCanceller?: () => NoiseCancellerLike;
  createMicMeter?: () => MicMeterHandle;
  createSoundEffects?: () => SoundEffectsLike;
  createSignalingClient?: () => SignalingClient;
  createMediasoupClient?: (
    signaling: SignalingClient,
    options: MediasoupClientOptions,
  ) => MediasoupClientLike;
}

interface JoinPageProps {
  dependencies?: JoinPageDependencies;
  roomId?: string;
}

function formatRoomError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback;
  if (msg.startsWith('ROOM_FULL:')) return 'This meeting room is full.';
  if (msg.startsWith('ROOM_LIMIT_REACHED:')) {
    return 'The server has reached its maximum concurrent rooms. Please try again later.';
  }
  if (msg.startsWith('AI_LIMIT_REACHED:')) {
    return 'All AI assistant slots are currently busy across active rooms. Please try again shortly.';
  }
  if (msg.startsWith('INVALID_ROOM_ID:')) return 'Invalid meeting room code.';
  if (msg.startsWith('AUTH_REQUIRED:')) return 'Sign in is required to join this meeting.';
  if (msg.startsWith('TEAM_MEMBERSHIP_REQUIRED:')) {
    return 'Only members of this team can join this team meeting.';
  }
  if (msg.startsWith('BANNED_FROM_ROOM:')) return 'You were removed from this meeting.';
  if (msg.startsWith('ROOM_LOCKED:')) return 'This meeting room is currently locked.';
  if (msg.startsWith('FORBIDDEN:')) return msg.slice('FORBIDDEN:'.length).trim() || 'Action not permitted.';
  return msg;
}

interface RemotePeerState {
  peerId: string;
  displayName: string;
  isMuted: boolean;
  isCameraOff: boolean;
  videoStream: MediaStream | null;
  audioStream: MediaStream | null;
  screenStream: MediaStream | null;
  videoConsumerId: string | null;
}

function ExtraAiAudioPlayer({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    void Promise.resolve(el.play?.()).catch(() => undefined);
  }, [stream]);
  return <audio ref={ref} autoPlay playsInline className="hidden" />;
}

export function JoinPage({ dependencies, roomId: propRoomId }: JoinPageProps) {
  const { authEnabled, user } = useAuth();
  const { roomId: paramRoomId } = useParams<{ roomId?: string }>();
  const roomId = useMemo(
    () => extractRoomId(propRoomId ?? paramRoomId ?? ''),
    [propRoomId, paramRoomId],
  );
  const [inviteCopied, setInviteCopied] = useState(false);
  const [phase, setPhase] = useState<'lobby' | 'call'>('lobby');
  const [displayName, setDisplayName] = useState('');
  const [localPeerId, setLocalPeerId] = useState('local');
  const [noiseStatus, setNoiseStatus] = useState<NoiseCancellerStatus>({
    mode: 'idle',
    enabled: true,
    fallbackReason: null,
  });
  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(true);
  const [screenSharing, setScreenSharing] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedAudioId, setSelectedAudioId] = useState('');
  const [selectedVideoId, setSelectedVideoId] = useState('');
  const [deviceSelectionVersion, setDeviceSelectionVersion] = useState(0);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [roomStatus, setRoomStatus] = useState<RoomStatusResponse | null>(null);
  const [roomRole, setRoomRole] = useState<RoomRole>('participant');
  const [roomPermissions, setRoomPermissions] = useState<string[] | null>(null);
  const [personalTools, setPersonalTools] = useState<MaskedMcpToolConfig[]>([]);
  const [selectedToolIds, setSelectedToolIds] = useState<string[]>([]);

  const [aiState, setAiState] = useState<AiAgentState>('absent');
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiAgents, setAiAgents] = useState<ActiveAiAgentInfo[]>([]);
  const [availableAgents, setAvailableAgents] = useState<AgentSummary[]>([]);
  const [bargeInEnabled, setBargeInEnabled] = useState(false);
  const [dismissConfirmOpen, setDismissConfirmOpen] = useState(false);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);
  const [remotePeers, setRemotePeers] = useState<Record<string, RemotePeerState>>({});
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [aiAudioStreams, setAiAudioStreams] = useState<Record<string, MediaStream>>({});
  const aiStreamEntries = useMemo(() => Object.entries(aiAudioStreams), [aiAudioStreams]);
  const aiAudioStream = aiStreamEntries[0]?.[1] ?? null;
  const extraAiAudioStreams = useMemo(() => aiStreamEntries.slice(1), [aiStreamEntries]);
  const [aiAudioBlocked, setAiAudioBlocked] = useState(false);
  const [blockedPeerAudioCount, setBlockedPeerAudioCount] = useState(0);
  const audioPlaybackBlocked = aiAudioBlocked || blockedPeerAudioCount > 0;
  const blockedPeerAudioRefs = useRef<Map<string, HTMLAudioElement>>(new Map());

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionStartedAt, setSessionStartedAt] = useState<number>(Date.now());
  const [artifacts, setArtifacts] = useState<CallArtifact[]>([]);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [toolStatus, setToolStatus] = useState<ToolStatusEvent | null>(null);
  const [toolStatusesByAgent, setToolStatusesByAgent] = useState<Record<string, ToolStatusEvent | null>>({});
  const [activeSidebar, setActiveSidebar] = useState<'none' | 'transcript' | 'workspace'>('none');
  const [closingSidebar, setClosingSidebar] = useState<'none' | 'transcript' | 'workspace'>('none');
  const [workspaceBadgeCount, setWorkspaceBadgeCount] = useState(0);

  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const aiAudioRef = useRef<HTMLAudioElement | null>(null);
  const rawStreamRef = useRef<MediaStream | null>(null);
  const processedAudioStreamRef = useRef<MediaStream | null>(null);
  const localScreenRef = useRef<MediaStream | null>(null);
  const cancellerRef = useRef<NoiseCancellerLike | null>(null);
  const micMeterRef = useRef<MicMeterHandle | null>(null);
  const soundEffectsRef = useRef<SoundEffectsLike | null>(null);
  const signalingRef = useRef<SignalingClient | null>(null);
  const mediasoupRef = useRef<MediasoupClientLike | null>(null);
  const frameCaptureRef = useRef<FrameCaptureController | null>(null);
  const activeSidebarRef = useRef(activeSidebar);
  activeSidebarRef.current = activeSidebar;
  const closingSidebarRef = useRef(closingSidebar);
  closingSidebarRef.current = closingSidebar;
  const pendingSidebarRef = useRef<'none' | 'transcript' | 'workspace'>('none');
  const closeTimerRef = useRef<number | null>(null);
  const knownArtifactIdsRef = useRef<Set<string>>(new Set());
  const micEnabledRef = useRef(micEnabled);
  const camEnabledRef = useRef(camEnabled);
  const producerMetaRef = useRef<
    Map<string, { peerId: string; source: MediaSourceKind; paused: boolean }>
  >(new Map());

  const trimmedName = displayName.trim();
  const isNameValid = trimmedName.length >= 1 && trimmedName.length <= 40;

  const cancellerFactory = useMemo(
    () => dependencies?.createNoiseCanceller ?? (() => new NoiseCanceller()),
    [dependencies?.createNoiseCanceller],
  );
  const micMeterFactory = useMemo(
    () => dependencies?.createMicMeter ?? createBrowserMicMeter,
    [dependencies?.createMicMeter],
  );
  const soundEffectsFactory = useMemo(
    () => dependencies?.createSoundEffects ?? (() => new SoundEffectsPlayer()),
    [dependencies?.createSoundEffects],
  );
  const signalingFactory = useMemo(
    () => dependencies?.createSignalingClient ?? (() => new SignalingClient()),
    [dependencies?.createSignalingClient],
  );
  const mediasoupFactory = useMemo(
    () =>
      dependencies?.createMediasoupClient ??
      ((sig: SignalingClient, opts: MediasoupClientOptions) => new MediasoupClient(sig, opts)),
    [dependencies?.createMediasoupClient],
  );

  useEffect(() => {
    const audioEl = aiAudioRef.current;
    if (!audioEl) return;
    audioEl.srcObject = aiAudioStream;
    if (!aiAudioStream) {
      setAiAudioBlocked(false);
      return;
    }
    void Promise.resolve(audioEl.play?.())
      .then(() => {
        setAiAudioBlocked(false);
      })
      .catch((err) => {
        console.warn('[JoinPage] AI audio autoplay blocked', err);
        setAiAudioBlocked(true);
      });
  }, [aiAudioStream, phase]);

  const handleParticipantAudioBlocked = useCallback((peerId: string, audioEl: HTMLAudioElement) => {
    blockedPeerAudioRefs.current.set(peerId, audioEl);
    setBlockedPeerAudioCount(blockedPeerAudioRefs.current.size);
  }, []);

  const handleParticipantAudioUnblocked = useCallback((peerId: string) => {
    if (blockedPeerAudioRefs.current.delete(peerId)) {
      setBlockedPeerAudioCount(blockedPeerAudioRefs.current.size);
    }
  }, []);

  const handleUnlockCallAudio = async () => {
    const aiEl = aiAudioRef.current;
    if (aiEl && aiAudioStream) {
      try {
        await Promise.resolve(aiEl.play?.());
        setAiAudioBlocked(false);
      } catch (err) {
        console.warn('[JoinPage] Manual AI audio playback unlock failed', err);
      }
    }
    for (const [peerId, audioEl] of Array.from(blockedPeerAudioRefs.current.entries())) {
      try {
        await Promise.resolve(audioEl.play?.());
        blockedPeerAudioRefs.current.delete(peerId);
      } catch (err) {
        console.warn('[JoinPage] Manual peer audio playback unlock failed', peerId, err);
      }
    }
    setBlockedPeerAudioCount(blockedPeerAudioRefs.current.size);
  };

  useEffect(() => {
    if (phase === 'lobby' && previewVideoRef.current) {
      previewVideoRef.current.srcObject = localStream;
    }
  }, [phase, localStream]);

  useEffect(() => {
    let mounted = true;
    const meter = micMeterFactory();
    micMeterRef.current = meter;

    async function initDevicesAndPreview() {
      try {
        const audioConstraint: MediaTrackConstraints = {
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
          ...(selectedAudioId ? { deviceId: { exact: selectedAudioId } } : {}),
        };
        const videoConstraint = selectedVideoId
          ? { deviceId: { exact: selectedVideoId }, width: 1280, height: 720 }
          : { width: 1280, height: 720 };

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraint,
          video: videoConstraint,
        });
        if (!mounted) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        stream.getAudioTracks().forEach((t) => {
          t.enabled = micEnabledRef.current;
        });
        stream.getVideoTracks().forEach((t) => {
          t.enabled = camEnabledRef.current;
        });

        const prevStream = rawStreamRef.current;
        rawStreamRef.current = stream;
        setLocalStream(stream);

        if (!cancellerRef.current) {
          const canceller = cancellerFactory();
          cancellerRef.current = canceller;
          processedAudioStreamRef.current = await canceller.init(stream);
          setNoiseStatus(canceller.getStatus());
        } else {
          processedAudioStreamRef.current = cancellerRef.current.replaceInputStream(stream);
          const nextAudio = (processedAudioStreamRef.current ?? stream).getAudioTracks()[0] ?? null;
          const nextVideo = stream.getVideoTracks()[0] ?? null;
          await mediasoupRef.current?.replaceAudioTrack?.(nextAudio).catch(() => undefined);
          await mediasoupRef.current?.replaceVideoTrack?.(nextVideo).catch(() => undefined);
        }

        prevStream?.getTracks().forEach((t) => t.stop());

        const meterSource = processedAudioStreamRef.current ?? stream;
        meter.start(meterSource, (lvl) => {
          if (mounted) setMicLevel(lvl);
        });

        const devices = await navigator.mediaDevices.enumerateDevices();
        if (!mounted) return;
        const inputsAudio = devices.filter((d) => d.kind === 'audioinput');
        const inputsVideo = devices.filter((d) => d.kind === 'videoinput');
        setAudioDevices(inputsAudio);
        setVideoDevices(inputsVideo);
        setSelectedAudioId((prev) => prev || inputsAudio[0]?.deviceId || '');
        setSelectedVideoId((prev) => prev || inputsVideo[0]?.deviceId || '');
      } catch (err) {
        if (mounted) {
          setJoinError(err instanceof Error ? err.message : 'Unable to access camera/microphone');
        }
      }
    }

    void initDevicesAndPreview();

    return () => {
      mounted = false;
      meter.stop();
    };
    // Only re-run getUserMedia when user explicitly selects another device via deviceSelectionVersion
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceSelectionVersion, cancellerFactory, micMeterFactory]);

  useEffect(() => {
    if (phase !== 'lobby' || !roomId) return;
    let active = true;
    const client = signalingFactory();
    const loadStatus = async () => {
      try {
        if (typeof client.fetchRoomStatus !== 'function') return;
        const status = await client.fetchRoomStatus(roomId);
        if (active) setRoomStatus(status);
      } catch {
        // Non-fatal: lobby still allows joining if status probe fails
      }
    };
    void loadStatus();
    const timer = window.setInterval(() => {
      void loadStatus();
    }, 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [phase, roomId, signalingFactory]);

  useEffect(() => {
    if (phase !== 'lobby' || !user || !roomId) {
      setPersonalTools([]);
      return;
    }
    const isPersonalCreator =
      roomStatus?.meetingType !== 'team' &&
      (!roomStatus?.ownerUserId || roomStatus.ownerUserId === user.userId);
    if (!isPersonalCreator) {
      setPersonalTools([]);
      return;
    }
    let active = true;
    void fetch('/api/me/tools')
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { tools?: MaskedMcpToolConfig[] };
        if (active) {
          setPersonalTools((data.tools ?? []).filter((t) => t.enabled && t.scope === 'personal'));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [phase, user, roomId, roomStatus?.meetingType, roomStatus?.ownerUserId]);

  const handleTogglePreCallTool = async (configId: string) => {
    if (!roomId) return;
    const next = selectedToolIds.includes(configId)
      ? selectedToolIds.filter((id) => id !== configId)
      : [...selectedToolIds, configId];
    setSelectedToolIds(next);
    try {
      const client = signalingFactory();
      await client.updatePreCallTools(roomId, next);
    } catch (err) {
      setJoinError(formatRoomError(err, 'Unable to update pre-call tools'));
    }
  };

  useEffect(() => {
    const player = soundEffectsFactory();
    soundEffectsRef.current = player;
    return () => {
      player.dispose();
      if (soundEffectsRef.current === player) {
        soundEffectsRef.current = null;
      }
    };
  }, [soundEffectsFactory]);

  useEffect(() => {
    return () => {
      rawStreamRef.current?.getTracks().forEach((t) => t.stop());
      localScreenRef.current?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      frameCaptureRef.current?.dispose();
      void cancellerRef.current?.dispose();
      void mediasoupRef.current?.dispose();
      signalingRef.current?.disconnect();
    };
  }, []);

  // Client-side 1 fps JPEG snapshot loop (runs ONLY while in call & AI is listening)
  useEffect(() => {
    if (phase !== 'call') {
      frameCaptureRef.current?.dispose();
      frameCaptureRef.current = null;
      return;
    }

    if (!frameCaptureRef.current) {
      frameCaptureRef.current = new FrameCaptureController({
        onFrame: (frame) => signalingRef.current?.sendVideoFrame(frame),
      });
    }

    const webcamTrack = camEnabled ? (localStream?.getVideoTracks()[0] ?? null) : null;
    const screenTrack = localScreenStream?.getVideoTracks()[0] ?? null;

    frameCaptureRef.current.update({
      aiState,
      webcamTrack,
      screenTrack,
    });
  }, [phase, aiState, camEnabled, localStream, localScreenStream]);

  // Adaptive simulcast consumer layer control based on grid density
  useEffect(() => {
    if (phase !== 'call') return;
    const peerList = Object.values(remotePeers);
    const targetSpatialLayer = peerList.length <= 1 ? 2 : 0;
    for (const peer of peerList) {
      if (peer.videoConsumerId) {
        void mediasoupRef.current
          ?.setPreferredLayers?.(peer.videoConsumerId, targetSpatialLayer)
          .catch(() => undefined);
      }
    }
  }, [phase, remotePeers]);

  const handleRemoteTrack = (event: RemoteTrackEvent) => {
    const stream = new MediaStream([event.track]);
    if (event.source === 'ai-audio') {
      setAiAudioStreams((prev) => ({ ...prev, [event.producerId]: stream }));
      return;
    }

    const metaPaused = producerMetaRef.current.get(event.producerId)?.paused ?? false;

    setRemotePeers((prev) => {
      const existing = prev[event.peerId] ?? {
        peerId: event.peerId,
        displayName: 'Participant',
        isMuted: false,
        isCameraOff: false,
        videoStream: null,
        audioStream: null,
        screenStream: null,
        videoConsumerId: null,
      };
      return {
        ...prev,
        [event.peerId]: {
          ...existing,
          ...(event.source === 'mic' ? { audioStream: stream, isMuted: metaPaused } : {}),
          ...(event.source === 'webcam'
            ? { videoStream: stream, isCameraOff: metaPaused, videoConsumerId: event.consumerId }
            : {}),
          ...(event.source === 'screen' ? { screenStream: stream } : {}),
        },
      };
    });
  };

  const handleRemoteTrackClosed = (
    producerId: string,
    peerId: string,
    source: RemoteTrackEvent['source'],
  ) => {
    if (source === 'ai-audio') {
      setAiAudioStreams((prev) => {
        if (!(producerId in prev)) return prev;
        const next = { ...prev };
        delete next[producerId];
        return next;
      });
      return;
    }
    setRemotePeers((prev) => {
      const existing = prev[peerId];
      if (!existing) return prev;
      return {
        ...prev,
        [peerId]: {
          ...existing,
          ...(source === 'mic' ? { audioStream: null, isMuted: true } : {}),
          ...(source === 'webcam'
            ? { videoStream: null, isCameraOff: true, videoConsumerId: null }
            : {}),
          ...(source === 'screen' ? { screenStream: null } : {}),
        },
      };
    });
  };

  const handleEnterCall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isNameValid || joining || !roomId) return;

    setJoining(true);
    setJoinError(null);

    try {
      // Resume AudioContext inside the user-gesture handler before reading output tracks
      await cancellerRef.current?.resume?.();

      const signaling = signalingFactory();
      signalingRef.current = signaling;
      const clientId = getOrCreateClientId();
      let storedHostToken: string | undefined;
      try {
        storedHostToken = window.sessionStorage.getItem(`aether_host_token:${roomId}`) ?? undefined;
      } catch {
        // ignore storage errors
      }
      const joined = storedHostToken
        ? await signaling.connectAndJoin(trimmedName, clientId, roomId, storedHostToken)
        : await signaling.connectAndJoin(trimmedName, clientId, roomId);

      setLocalPeerId(joined.peerId);
      setRoomRole(joined.roomRole ?? 'participant');
      setRoomPermissions(Array.isArray(joined.permissions) ? joined.permissions : null);
      setAiState(joined.aiState);
      setAiAgents(joined.aiAgents ?? []);
      setAvailableAgents(joined.availableAgents ?? []);
      setBargeInEnabled(Boolean(joined.bargeInEnabled));
      setSessionId(joined.sessionId ?? null);
      setSessionStartedAt(Date.now());
      const initialArtifacts = joined.artifacts ?? [];
      knownArtifactIdsRef.current = new Set(initialArtifacts.map((a) => a.id));
      setArtifacts(initialArtifacts);
      setTranscript([...(joined.transcript ?? [])].sort((a, b) => a.timestamp - b.timestamp));
      setToolStatus(null);
      setToolStatusesByAgent({});
      setWorkspaceBadgeCount(0);

      producerMetaRef.current.clear();
      for (const prod of joined.existingProducers) {
        if (prod.peerId !== joined.peerId) {
          producerMetaRef.current.set(prod.producerId, {
            peerId: prod.peerId,
            source: prod.appData.source,
            paused: Boolean(prod.paused),
          });
        }
      }

      const initialPeers: Record<string, RemotePeerState> = {};
      for (const peer of joined.peers) {
        initialPeers[peer.peerId] = {
          peerId: peer.peerId,
          displayName: peer.displayName,
          isMuted: true,
          isCameraOff: true,
          videoStream: null,
          audioStream: null,
          screenStream: null,
          videoConsumerId: null,
        };
      }
      setRemotePeers(initialPeers);

      const msClient = mediasoupFactory(signaling, {
        onRemoteTrack: handleRemoteTrack,
        onRemoteTrackClosed: handleRemoteTrackClosed,
      });
      mediasoupRef.current = msClient;

      signaling.on('peer:joined', ({ peerId, displayName: name }) => {
        soundEffectsRef.current?.play('join');
        setRemotePeers((prev) => ({
          ...prev,
          [peerId]: {
            peerId,
            displayName: name,
            isMuted: true,
            isCameraOff: true,
            videoStream: null,
            audioStream: null,
            screenStream: null,
            videoConsumerId: null,
          },
        }));
      });

      signaling.on('peer:left', ({ peerId }) => {
        soundEffectsRef.current?.play('leave');
        for (const [prodId, meta] of producerMetaRef.current.entries()) {
          if (meta.peerId === peerId) {
            producerMetaRef.current.delete(prodId);
          }
        }
        setRemotePeers((prev) => {
          const next = { ...prev };
          delete next[peerId];
          return next;
        });
      });

      signaling.on('producer:new', (info) => {
        if (info.peerId === joined.peerId) return;
        producerMetaRef.current.set(info.producerId, {
          peerId: info.peerId,
          source: info.appData.source,
          paused: Boolean(info.paused),
        });
        void msClient.consumeProducer?.(info).catch((err) => {
          console.error('[JoinPage] Failed to consume new producer', info.producerId, err);
        });
      });

      const applyRemoteProducerPause = (producerId: string, peerId: string, paused: boolean) => {
        const meta = producerMetaRef.current.get(producerId);
        if (!meta) return;
        meta.paused = paused;
        setRemotePeers((prev) => {
          const existing = prev[peerId];
          if (!existing) return prev;
          return {
            ...prev,
            [peerId]: {
              ...existing,
              ...(meta.source === 'mic' ? { isMuted: paused } : {}),
              ...(meta.source === 'webcam' ? { isCameraOff: paused } : {}),
            },
          };
        });
      };

      signaling.on('producer:paused', ({ producerId, peerId }) => {
        applyRemoteProducerPause(producerId, peerId, true);
      });

      signaling.on('producer:resumed', ({ producerId, peerId }) => {
        applyRemoteProducerPause(producerId, peerId, false);
      });

      signaling.on('producer:closed', ({ producerId }) => {
        producerMetaRef.current.delete(producerId);
        msClient.removeRemoteProducer?.(producerId);
      });

      signaling.on('ai:state', ({ state, message, agents }) => {
        setAiState(state);
        setAiMessage(message ?? null);
        if (agents) {
          setAiAgents(agents);
        }
      });

      signaling.on('ai:barge-in', ({ enabled }) => {
        setBargeInEnabled(enabled);
      });

      signaling.on('speaker:active', ({ peerId }) => {
        setActiveSpeakerId(peerId);
      });

      signaling.on('session:artifact', ({ artifact }) => {
        if (knownArtifactIdsRef.current.has(artifact.id)) return;
        knownArtifactIdsRef.current.add(artifact.id);
        setArtifacts((prev) =>
          prev.some((a) => a.id === artifact.id) ? prev : [...prev, artifact],
        );
        if (activeSidebarRef.current !== 'workspace' || closingSidebarRef.current === 'workspace') {
          setWorkspaceBadgeCount((c) => c + 1);
        }
      });

      signaling.on('session:artifact-removed', ({ artifactId }) => {
        knownArtifactIdsRef.current.delete(artifactId);
        setArtifacts((prev) => prev.filter((a) => a.id !== artifactId));
      });
      signaling.on('session:transcript', ({ entry }) => {
        setTranscript((prev) => {
          const idx = prev.findIndex((t) => t.id === entry.id);
          const next = idx >= 0 ? [...prev] : [...prev, entry];
          if (idx >= 0) next[idx] = entry;
          next.sort((a, b) => a.timestamp - b.timestamp);
          return next;
        });
      });

      signaling.on('ai:tool-status', (ev) => {
        const nextStatus = ev.status === 'running' ? ev : null;
        setToolStatus(nextStatus);
        if (ev.agentId) {
          const agentKey = ev.agentId;
          setToolStatusesByAgent((prev) => ({ ...prev, [agentKey]: nextStatus }));
        }
      });

      signaling.on('room:role-changed', ({ peerId: changedPeerId, roomRole: nextRole, permissions }) => {
        if (changedPeerId === joined.peerId) {
          setRoomRole(nextRole);
          setRoomPermissions(permissions);
        }
      });

      signaling.on('room:muted-by-host', () => {
        setMicEnabled(false);
        void msClient.setMicMuted?.(true).catch(() => undefined);
      });

      signaling.on('room:kicked', () => {
        setJoinError('You were removed from this meeting.');
        void handleLeaveCall();
      });

      signaling.on('room:ended', () => {
        setJoinError('The host ended the meeting.');
        void handleLeaveCall();
      });

      await msClient.init(joined.rtpCapabilities);
      const canAudio =
        !Array.isArray(joined.permissions) || joined.permissions.includes('media:publish_audio');
      const canVideo =
        !Array.isArray(joined.permissions) || joined.permissions.includes('media:publish_video');
      const audioTrack = canAudio
        ? (processedAudioStreamRef.current ?? rawStreamRef.current)?.getAudioTracks()[0] ?? null
        : null;
      const videoTrack = canVideo
        ? rawStreamRef.current?.getVideoTracks()[0] ?? null
        : null;
      await msClient.startMedia(audioTrack, videoTrack, {
        micMuted: !micEnabledRef.current || !canAudio,
        camMuted: !camEnabledRef.current || !canVideo,
      });
      if (!camEnabledRef.current) {
        await msClient.setCamMuted?.(true).catch(() => undefined);
      }
      if (!micEnabledRef.current) {
        await msClient.setMicMuted?.(true).catch(() => undefined);
      }

      for (const prod of joined.existingProducers) {
        if (prod.peerId !== joined.peerId) {
          await msClient.consumeProducer?.(prod).catch((err) => {
            console.error('[JoinPage] Failed to consume existing producer', prod.producerId, err);
          });
        }
      }

      setPhase('call');
      soundEffectsRef.current?.play('join');
    } catch (err) {
      setJoinError(formatRoomError(err, 'Failed to join meeting'));
    } finally {
      setJoining(false);
    }
  };

  const handleToggleMic = async () => {
    const nextEnabled = !micEnabled;
    micEnabledRef.current = nextEnabled;
    setMicEnabled(nextEnabled);
    soundEffectsRef.current?.play(nextEnabled ? 'unmute' : 'mute');
    rawStreamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = nextEnabled;
    });
    await mediasoupRef.current?.setMicMuted?.(!nextEnabled).catch(() => undefined);
  };

  const handleToggleCam = async () => {
    const nextEnabled = !camEnabled;
    camEnabledRef.current = nextEnabled;
    setCamEnabled(nextEnabled);
    soundEffectsRef.current?.play(nextEnabled ? 'videoOn' : 'videoOff');
    rawStreamRef.current?.getVideoTracks().forEach((t) => {
      t.enabled = nextEnabled;
    });
    await mediasoupRef.current?.setCamMuted?.(!nextEnabled).catch(() => undefined);
  };

  const handleToggleScreenShare = async () => {
    if (screenSharing) {
      await mediasoupRef.current?.stopScreenShare?.().catch(() => undefined);
      localScreenRef.current?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      localScreenRef.current = null;
      setLocalScreenStream(null);
      setScreenSharing(false);
      soundEffectsRef.current?.play('screenShareStop');
      return;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) return;

      screenTrack.onended = () => {
        void mediasoupRef.current?.stopScreenShare?.().catch(() => undefined);
        localScreenRef.current = null;
        setLocalScreenStream(null);
        setScreenSharing(false);
        soundEffectsRef.current?.play('screenShareStop');
      };

      localScreenRef.current = displayStream;
      setLocalScreenStream(displayStream);
      await mediasoupRef.current?.startScreenShare?.(screenTrack);
      setScreenSharing(true);
      soundEffectsRef.current?.play('screenShareStart');
    } catch {
      // User cancelled screen share prompt
    }
  };

  const handleToggleAiAgent = async () => {
    const signaling = signalingRef.current;
    if (!signaling) return;
    const aiActive =
      aiState === 'listening' ||
      aiState === 'thinking' ||
      aiState === 'speaking' ||
      aiState === 'standby';
    if (aiActive) {
      setDismissConfirmOpen(true);
      return;
    }
    try {
      setAiMessage(null);
      setAiState('connecting');
      const res = await signaling.inviteAi();
      setAiState((curr) => (curr === 'connecting' ? res.aiState : curr));
    } catch (err) {
      setAiState('error');
      setAiMessage(formatRoomError(err, 'Unable to start AI agent'));
    }
  };

  const handleInviteAgent = async (agentId: string) => {
    const signaling = signalingRef.current;
    if (!signaling) return;
    try {
      setAiMessage(null);
      if (aiAgents.length === 0) {
        setAiState('connecting');
      }
      const res = await signaling.inviteAi(agentId);
      setAiState((curr) => (curr === 'connecting' ? res.aiState : res.aiState || curr));
      if (res.agents) {
        setAiAgents(res.agents);
      }
    } catch (err) {
      setAiMessage(formatRoomError(err, 'Unable to invite AI agent'));
      if (aiAgents.length === 0) {
        setAiState('error');
      }
    }
  };

  const handleRemoveAgent = async (agentId: string) => {
    const signaling = signalingRef.current;
    if (!signaling) return;
    try {
      setAiMessage(null);
      const res = await signaling.removeAi(agentId);
      setAiState(res.aiState);
      if (res.agents) {
        setAiAgents(res.agents);
      }
    } catch (err) {
      setAiMessage(err instanceof Error ? err.message : 'Unable to remove AI agent');
    }
  };

  const handleToggleAgentStandby = async (agentId: string, nextStandby: boolean) => {
    const signaling = signalingRef.current;
    if (!signaling?.setAiStandby) return;
    try {
      setAiMessage(null);
      const res = await signaling.setAiStandby(nextStandby, agentId);
      setAiState(res.aiState);
      if (res.agents) {
        setAiAgents(res.agents);
      }
    } catch (err) {
      setAiMessage(err instanceof Error ? err.message : 'Unable to update AI standby state');
    }
  };

  const handleConfirmDismissAi = async () => {
    setDismissConfirmOpen(false);
    const signaling = signalingRef.current;
    if (!signaling) return;
    try {
      setAiMessage(null);
      const res = await signaling.removeAi();
      setAiState(res.aiState);
      if (res.agents) {
        setAiAgents(res.agents);
      }
    } catch (err) {
      setAiState('error');
      setAiMessage(err instanceof Error ? err.message : 'Unable to dismiss AI agent');
    }
  };

  const handleToggleBargeIn = async () => {
    const signaling = signalingRef.current;
    if (!signaling) return;
    const next = !bargeInEnabled;
    setBargeInEnabled(next);
    try {
      const res = await signaling.setAiBargeIn(next);
      setBargeInEnabled(res.bargeInEnabled);
    } catch {
      setBargeInEnabled(!next);
    }
  };

  const handleToggleStandby = async () => {
    const signaling = signalingRef.current;
    if (!signaling?.setAiStandby) return;
    const nextStandby = aiState !== 'standby';
    try {
      setAiMessage(null);
      const res = await signaling.setAiStandby(nextStandby);
      setAiState(res.aiState);
    } catch (err) {
      setAiMessage(err instanceof Error ? err.message : 'Unable to update AI standby state');
    }
  };

  const clearSidebarCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearSidebarCloseTimer(), [clearSidebarCloseTimer]);

  const finalizeSidebarClose = useCallback(() => {
    clearSidebarCloseTimer();
    const next = pendingSidebarRef.current;
    pendingSidebarRef.current = 'none';
    setClosingSidebar('none');
    setActiveSidebar(next);
    if (next === 'workspace') {
      setWorkspaceBadgeCount(0);
    }
  }, [clearSidebarCloseTimer]);

  const requestSidebarChange = useCallback(
    (target: 'none' | 'transcript' | 'workspace') => {
      if (closingSidebarRef.current !== 'none') {
        pendingSidebarRef.current = target;
        if (target === 'workspace') {
          setWorkspaceBadgeCount(0);
        }
        return;
      }

      if (activeSidebarRef.current === target) {
        return;
      }

      if (activeSidebarRef.current === 'none') {
        setActiveSidebar(target);
        if (target === 'workspace') {
          setWorkspaceBadgeCount(0);
        }
        return;
      }

      if (prefersReducedMotion()) {
        clearSidebarCloseTimer();
        pendingSidebarRef.current = 'none';
        setClosingSidebar('none');
        setActiveSidebar(target);
        if (target === 'workspace') {
          setWorkspaceBadgeCount(0);
        }
        return;
      }

      pendingSidebarRef.current = target;
      setClosingSidebar(activeSidebarRef.current);
      clearSidebarCloseTimer();
      closeTimerRef.current = window.setTimeout(() => {
        finalizeSidebarClose();
      }, PANEL_CLOSE_DURATION_MS);
    },
    [clearSidebarCloseTimer, finalizeSidebarClose],
  );

  const handleOpenWorkspace = () => {
    requestSidebarChange('workspace');
  };

  const handleOpenTranscript = () => {
    requestSidebarChange('transcript');
  };

  const handleDismissArtifact = async (artifactId: string) => {
    knownArtifactIdsRef.current.delete(artifactId);
    setArtifacts((prev) => prev.filter((a) => a.id !== artifactId));
    await signalingRef.current?.dismissArtifact?.(artifactId).catch(() => undefined);
  };

  const handleLeaveCall = async () => {
    await mediasoupRef.current?.dispose().catch(() => undefined);
    mediasoupRef.current = null;
    localScreenRef.current?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    localScreenRef.current = null;
    setLocalScreenStream(null);
    setScreenSharing(false);
    setAiAudioStreams({});
    setAiAudioBlocked(false);
    blockedPeerAudioRefs.current.clear();
    setBlockedPeerAudioCount(0);
    await signalingRef.current?.leave().catch(() => undefined);
    signalingRef.current?.disconnect();
    signalingRef.current = null;
    producerMetaRef.current.clear();
    setRemotePeers({});
    setAiState('absent');
    setAiAgents([]);
    setAvailableAgents([]);
    setSessionId(null);
    knownArtifactIdsRef.current.clear();
    setArtifacts([]);
    setTranscript([]);
    setToolStatus(null);
    setToolStatusesByAgent({});
    clearSidebarCloseTimer();
    pendingSidebarRef.current = 'none';
    setClosingSidebar('none');
    setActiveSidebar('none');
    setWorkspaceBadgeCount(0);
    setPhase('lobby');
    soundEffectsRef.current?.play('leave');
  };

  const handleCopyInviteLink = async () => {
    if (!roomId) return;
    const inviteUrl = `${window.location.origin}/room/${roomId}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  if (!roomId) {
    return (
      <div
        data-testid="invalid-room-state"
        data-typography="professional"
        className="font-ui-body min-h-screen bg-[#FAFAF9] text-slate-900 flex flex-col transition-colors duration-300 dark:bg-[#0B0F17] dark:text-slate-100"
      >
        <Header />
        <main className="mx-auto flex w-full max-w-lg flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="w-full rounded-2xl border border-slate-200/90 bg-white/95 p-8 shadow-sm dark:border-white/[0.08] dark:bg-[#111827]/85 dark:shadow-none">
            <h1 className="font-ui-display text-xl font-semibold text-slate-900 dark:text-white">
              Invalid Meeting Room
            </h1>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Room codes must be 3–48 lowercase letters, numbers, or hyphens.
            </p>
            <Link
              to="/"
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Home
            </Link>
          </div>
        </main>
      </div>
    );
  }

  if (phase === 'call') {
    const localParticipant: CallParticipant = {
      peerId: localPeerId,
      displayName: trimmedName || 'You',
      isLocal: true,
      isMuted: !micEnabled,
      isCameraOff: !camEnabled,
      videoStream: localStream,
    };

    const rawParticipants: CallParticipant[] = [
      localParticipant,
      ...Object.values(remotePeers).map((p) => ({
        peerId: p.peerId,
        displayName: p.displayName,
        isLocal: false,
        isMuted: p.isMuted,
        isCameraOff: p.isCameraOff,
        videoStream: p.videoStream,
        audioStream: p.audioStream,
      })),
    ];
    const uniqueLabels = resolveUniquePeerLabels(rawParticipants);
    const participants: CallParticipant[] = rawParticipants.map((p) => ({
      ...p,
      displayName: uniqueLabels.get(p.peerId) ?? p.displayName,
    }));

    const activeScreenShares: ScreenShareView[] = [
      ...(localScreenStream
        ? [
            {
              peerId: localPeerId,
              displayName: uniqueLabels.get(localPeerId) ?? (trimmedName || 'You'),
              stream: localScreenStream,
            },
          ]
        : []),
      ...Object.values(remotePeers)
        .filter((p) => Boolean(p.screenStream))
        .map((p) => ({
          peerId: p.peerId,
          displayName: uniqueLabels.get(p.peerId) ?? p.displayName,
          stream: p.screenStream,
        })),
    ];

    return (
      <main
        data-testid="active-call-view"
        data-typography="professional"
        className="font-ui-body h-screen overflow-hidden bg-[#FAFAF9] text-slate-900 flex flex-col px-6 py-4 transition-colors duration-300 dark:bg-[#0B0F17] dark:text-slate-100"
      >
        <div className="mx-auto mb-3 flex w-full max-w-7xl shrink-0 items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="font-ui-display text-sm font-semibold tracking-tight text-slate-900 dark:text-slate-200">
              Aether Call
            </span>
            <span className="glass-pill rounded-full px-3 py-1 font-mono text-xs text-slate-600 dark:text-slate-400">
              Room: {roomId}
            </span>
            <span className="glass-pill rounded-full px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300">
              Role: {roomRole}
            </span>
            <button
              type="button"
              aria-label="Copy invite link"
              onClick={() => void handleCopyInviteLink()}
              className="glass-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-900/5 dark:text-slate-200 dark:hover:bg-white/10"
            >
              {inviteCopied ? (
                <Check className="h-3 w-3 text-emerald-500" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {inviteCopied ? 'Copied' : 'Copy Invite Link'}
            </button>
          </div>
          <div className="flex items-center gap-2">
            {audioPlaybackBlocked && (
              <button
                type="button"
                onClick={() => void handleUnlockCallAudio()}
                className="glass-pill rounded-full border border-emerald-500/40 px-3 py-1 text-xs font-medium text-emerald-700 transition hover:bg-emerald-500/10 dark:border-emerald-400/40 dark:text-emerald-300"
              >
                Enable call audio
              </button>
            )}
            {noiseStatus.mode === 'passthrough-fallback' && (
              <span className="glass-pill rounded-full px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
                Denoise fallback
              </span>
            )}
            <ThemeToggle />
          </div>
        </div>

        <div
          data-testid="call-stage"
          className="mx-auto flex w-full max-w-7xl flex-1 min-h-0 items-stretch gap-4 overflow-hidden"
        >
          {activeSidebar === 'transcript' ? (
            <CallTranscriptPanel
              open={true}
              closing={closingSidebar === 'transcript'}
              transcript={transcript}
              onClose={() => requestSidebarChange('none')}
              onCloseAnimationEnd={finalizeSidebarClose}
            />
          ) : (
            <button
              type="button"
              data-testid="transcript-toggle-button"
              aria-label="Open transcript panel"
              title="Live Transcript"
              onClick={handleOpenTranscript}
              className={SIDEBAR_TOGGLE_BUTTON_CLASS}
            >
              <MessageSquareText className="h-4 w-4 shrink-0" />
            </button>
          )}

          <div className="flex flex-1 min-w-0 min-h-0 flex-col justify-center overflow-hidden">
            <VideoGrid
              participants={participants}
              activeSpeakerId={activeSpeakerId}
              aiState={aiState}
              aiMessage={aiMessage}
              aiAgents={aiAgents.length > 0 ? aiAgents : undefined}
              canControlAi={
                roomPermissions === null ||
                roomPermissions.includes('ai:invite') ||
                roomPermissions.includes('ai:remove')
              }
              bargeInEnabled={bargeInEnabled}
              onToggleBargeIn={() => void handleToggleBargeIn()}
              onToggleStandby={() => void handleToggleStandby()}
              onToggleAgentStandby={(id, next) => void handleToggleAgentStandby(id, next)}
              onRemoveAgent={(id) => void handleRemoveAgent(id)}
              toolStatus={toolStatus}
              toolStatusesByAgent={toolStatusesByAgent}
              screenShares={activeScreenShares}
              onParticipantAudioBlocked={handleParticipantAudioBlocked}
              onParticipantAudioUnblocked={handleParticipantAudioUnblocked}
            />
          </div>

          {activeSidebar === 'workspace' ? (
            <CallWorkspacePanel
              open={true}
              closing={closingSidebar === 'workspace'}
              sessionId={sessionId}
              startedAt={sessionStartedAt}
              participants={participants.map((p) => p.displayName)}
              artifacts={artifacts}
              transcript={transcript}
              canDismissArtifacts={
                roomPermissions === null || roomPermissions.includes('artifacts:dismiss')
              }
              onClose={() => requestSidebarChange('none')}
              onCloseAnimationEnd={finalizeSidebarClose}
              onDismissArtifact={(artifactId) => void handleDismissArtifact(artifactId)}
            />
          ) : (
            <button
              type="button"
              data-testid="workspace-collapsed-panel"
              aria-label="Open workspace panel"
              title="Call Workspace"
              onClick={handleOpenWorkspace}
              className={`${SIDEBAR_TOGGLE_BUTTON_CLASS} mr-2`}
            >
              <Layers className="h-4 w-4 shrink-0" />
              {workspaceBadgeCount > 0 && (
                <span
                  data-testid="workspace-badge-count"
                  className="pointer-events-none absolute -top-1 -right-1 inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-emerald-600 px-1 text-[10px] font-semibold leading-none text-white tabular-nums"
                >
                  {workspaceBadgeCount}
                </span>
              )}
            </button>
          )}
        </div>

        <audio ref={aiAudioRef} data-testid="ai-audio-player" autoPlay playsInline className="hidden" />
        {extraAiAudioStreams.map(([producerId, stream]) => (
          <ExtraAiAudioPlayer key={producerId} stream={stream} />
        ))}

        <ControlDock
          micMuted={!micEnabled}
          camOff={!camEnabled}
          screenSharing={screenSharing}
          aiState={aiState}
          availableAgents={availableAgents.length > 0 ? availableAgents : undefined}
          activeAgents={aiAgents}
          maxSimultaneousAgents={3}
          canPublishAudio={
            roomPermissions === null || roomPermissions.includes('media:publish_audio')
          }
          canPublishVideo={
            roomPermissions === null || roomPermissions.includes('media:publish_video')
          }
          canPublishScreen={
            roomPermissions === null || roomPermissions.includes('media:publish_screen')
          }
          canControlAi={
            roomPermissions === null ||
            roomPermissions.includes('ai:invite') ||
            roomPermissions.includes('ai:remove')
          }
          onToggleMic={() => void handleToggleMic()}
          onToggleCam={() => void handleToggleCam()}
          onToggleScreenShare={() => void handleToggleScreenShare()}
          onToggleAiAgent={() => void handleToggleAiAgent()}
          onInviteAgent={availableAgents.length > 0 ? (id) => void handleInviteAgent(id) : undefined}
          onRemoveAgent={availableAgents.length > 0 ? (id) => void handleRemoveAgent(id) : undefined}
          onLeave={() => void handleLeaveCall()}
          onEndMeeting={
            roomPermissions?.includes('room:end')
              ? () => {
                  void signalingRef.current?.endMeeting().catch(() => undefined);
                  void handleLeaveCall();
                }
              : undefined
          }
        />

        {dismissConfirmOpen && (
          <div
            data-testid="dismiss-ai-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dismiss-ai-modal-title"
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 px-4 backdrop-blur-xs"
          >
            <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-white/10 dark:bg-[#111827]">
              <h2
                id="dismiss-ai-modal-title"
                className="font-ui-display text-base font-semibold text-slate-900 dark:text-white"
              >
                Dismiss AI Agent?
              </h2>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
                Are you sure you want to dismiss the AI agent? Its conversation context will be
                lost. Use Standby instead if you only want to pause it.
              </p>
              <div className="mt-5 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  data-testid="dismiss-ai-cancel"
                  onClick={() => setDismissConfirmOpen(false)}
                  className="rounded-xl border border-slate-200 bg-slate-100 px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-200 dark:border-white/10 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="dismiss-ai-confirm"
                  onClick={() => void handleConfirmDismissAi()}
                  className="rounded-xl border border-rose-500/40 bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-500"
                >
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    );
  }

  return (
    <div
      data-testid="join-page"
      data-typography="professional"
      className="font-ui-body min-h-screen bg-[#FAFAF9] text-slate-900 flex flex-col transition-colors duration-300 dark:bg-[#0B0F17] dark:text-slate-100"
    >
      <Header
        rightSlot={
          <div className="flex items-center gap-3">
            {(!authEnabled || Boolean(user)) && (
              <Link
                to="/sessions"
                className="text-xs font-medium text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
              >
                Past Sessions
              </Link>
            )}
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Overview
            </Link>
          </div>
        }
      />

      <main
        data-testid="prejoin-lobby"
        className="mx-auto flex w-full max-w-5xl flex-1 items-center px-6 py-10"
      >
        <div className="grid w-full gap-8 lg:grid-cols-12 items-start">
          {/* Camera preview */}
          <div className="animate-fade-up lg:col-span-7 flex flex-col gap-4">
            <div className="relative aspect-video overflow-hidden rounded-2xl border border-slate-200/90 bg-slate-200/60 shadow-sm dark:border-white/[0.08] dark:bg-[#111827] dark:shadow-none">
              <video
                ref={previewVideoRef}
                data-testid="preview-video"
                autoPlay
                muted
                playsInline
                className={`h-full w-full object-cover transition-opacity duration-200 ${camEnabled ? 'opacity-100' : 'opacity-20'}`}
              />
              <div className="glass-pill absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full px-3 py-1.5 shadow-sm">
                <button
                  type="button"
                  onClick={() => void handleToggleMic()}
                  aria-label={micEnabled ? 'Mute microphone' : 'Unmute microphone'}
                  className="rounded-full p-2 text-slate-700 transition hover:bg-slate-900/10 dark:text-slate-200 dark:hover:bg-white/10"
                >
                  {micEnabled ? (
                    <Mic className="h-4 w-4" />
                  ) : (
                    <MicOff className="h-4 w-4 text-rose-500 dark:text-rose-400" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleCam()}
                  aria-label={camEnabled ? 'Disable camera' : 'Enable camera'}
                  className="rounded-full p-2 text-slate-700 transition hover:bg-slate-900/10 dark:text-slate-200 dark:hover:bg-white/10"
                >
                  {camEnabled ? (
                    <Video className="h-4 w-4" />
                  ) : (
                    <VideoOff className="h-4 w-4 text-rose-500 dark:text-rose-400" />
                  )}
                </button>
              </div>
            </div>

            <MicLevelMeter level={micEnabled ? micLevel : 0} />
          </div>

          {/* Lobby controls */}
          <form
            onSubmit={handleEnterCall}
            className="animate-fade-up animate-delay-100 lg:col-span-5 rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-sm flex flex-col gap-5 dark:border-white/[0.08] dark:bg-[#111827]/80 dark:shadow-none"
          >
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h1 className="font-ui-display text-xl font-semibold text-slate-900 dark:text-white">
                  Join meeting
                </h1>
                <div className="flex items-center gap-2">
                  <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] font-medium text-slate-700 dark:border-white/10 dark:bg-slate-900/80 dark:text-slate-300">
                    {roomId}
                  </span>
                  <button
                    type="button"
                    aria-label="Copy invite link"
                    onClick={() => void handleCopyInviteLink()}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50 dark:border-white/10 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    {inviteCopied ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {inviteCopied ? 'Copied' : 'Copy Invite Link'}
                  </button>
                </div>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Check your camera and microphone before entering.
              </p>
              {roomStatus && (
                <div
                  data-testid="lobby-room-status"
                  className="mt-2.5 inline-flex flex-wrap items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-[11px] font-medium text-slate-600 dark:border-white/10 dark:bg-slate-900/70 dark:text-slate-300"
                >
                  <span>
                    {roomStatus.participantCount === 0
                      ? 'Room is empty'
                      : roomStatus.participantCount === 1
                        ? '1 participant in call'
                        : `${roomStatus.participantCount} participants in call`}
                  </span>
                  {roomStatus.aiState !== 'absent' && roomStatus.aiState !== 'error' && (
                    <span className="text-emerald-600 dark:text-emerald-400">· AI active</span>
                  )}
                  {roomStatus.participantCount >= roomStatus.maxParticipants && (
                    <span className="text-rose-600 dark:text-rose-400">· Room full</span>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="display-name" className="text-xs font-medium text-slate-600 dark:text-slate-400">
                Display name
              </label>
              <input
                id="display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Enter your name"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition-colors focus:border-slate-400 dark:border-white/[0.08] dark:bg-slate-900/90 dark:text-white dark:placeholder:text-slate-600 dark:focus:border-slate-500"
              />
              {displayName.length > 40 && (
                <span className="text-xs text-rose-500 dark:text-rose-400">
                  Display name must be 40 characters or less.
                </span>
              )}
            </div>

            <DeviceSelector
              id="audio-input-select"
              label="Microphone"
              devices={audioDevices}
              selectedId={selectedAudioId}
              onChange={(id) => {
                setSelectedAudioId(id);
                setDeviceSelectionVersion((v) => v + 1);
              }}
            />

            <DeviceSelector
              id="video-input-select"
              label="Camera"
              devices={videoDevices}
              selectedId={selectedVideoId}
              onChange={(id) => {
                setSelectedVideoId(id);
                setDeviceSelectionVersion((v) => v + 1);
              }}
            />

            {personalTools.length > 0 && roomStatus?.meetingType !== 'team' && (
              <div className="flex flex-col gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-white/10 dark:bg-slate-900/60">
                <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Personal AI Tools for This Meeting
                </p>
                <div className="space-y-1.5">
                  {personalTools.map((tool) => (
                    <label
                      key={tool.configId}
                      className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200"
                    >
                      <input
                        type="checkbox"
                        checked={selectedToolIds.includes(tool.configId)}
                        onChange={() => void handleTogglePreCallTool(tool.configId)}
                      />
                      <span>{tool.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {joinError && (
              <p role="alert" className="text-xs text-rose-500 dark:text-rose-400">
                {joinError}
              </p>
            )}

            <button
              type="submit"
              disabled={
                !isNameValid ||
                joining ||
                Boolean(roomStatus && roomStatus.participantCount >= roomStatus.maxParticipants)
              }
              className="mt-1 w-full rounded-xl bg-slate-900 px-5 py-3 text-sm font-semibold text-white shadow-xs transition-all duration-200 hover:bg-slate-800 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
            >
              {joining ? 'Connecting...' : 'Enter Call'}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
