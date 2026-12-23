import crypto from 'node:crypto';
import {
  ActivityHandling,
  Behavior,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  ThinkingLevel,
  type AudioTranscriptionConfig,
  type AutomaticActivityDetection,
  type FunctionCall,
  type FunctionResponse,
  type LiveSendClientContentParameters,
  type LiveSendRealtimeInputParameters,
  type LiveSendToolResponseParameters,
  type LiveServerMessage,
  type ThinkingConfig,
  type ToolListUnion,
} from '@google/genai';
import type { AgentVoice } from '../agents/types.js';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';
import type { AiAgentState } from '../mediasoup/RoomStore.js';
import type { ToolStatusEvent } from '../sessions/types.js';
import type { ToolRegistry } from '../tools/ToolRegistry.js';
import type { RoomSpeakingCoordinator } from './RoomSpeakingCoordinator.js';

export interface IGeminiLiveSession {
  sendRealtimeInput(params: LiveSendRealtimeInputParameters): void;
  sendClientContent(params: LiveSendClientContentParameters): void;
  sendToolResponse?(params: LiveSendToolResponseParameters): void;
  close(): void;
}

export interface GeminiLiveConnectParams {
  model: string;
  config: {
    responseModalities: Modality[];
    speechConfig: {
      languageCode: string;
      voiceConfig?: {
        prebuiltVoiceConfig: {
          voiceName: string;
        };
      };
    };
    realtimeInputConfig: {
      activityHandling: ActivityHandling;
      automaticActivityDetection: AutomaticActivityDetection;
    };
    inputAudioTranscription?: AudioTranscriptionConfig;
    outputAudioTranscription?: AudioTranscriptionConfig;
    systemInstruction: string;
    thinkingConfig?: ThinkingConfig;
    tools?: ToolListUnion;
  };
  callbacks: {
    onopen: () => void;
    onmessage: (msg: LiveServerMessage) => void;
    onerror: (err: unknown) => void;
    onclose: (reason?: string) => void;
  };
}

export interface IGeminiSessionFactory {
  connect(params: GeminiLiveConnectParams): Promise<IGeminiLiveSession>;
}

const CORE_LIVE_CALL_RULES =
  'The language of this call is strictly English (en-IN / Indian English) for both the participants and yourself. ' +
  'Always interpret the participants\' speech as English (en-IN) and respond exclusively in clear, natural English (en-IN). ' +
  'Never switch to Spanish or any other language, even if the audio is noisy, accented, or unclear—ask for clarification in English instead. ' +
  'Video snapshots show a composite grid containing labelled participant tiles (each labelled with the participant\'s name, or "<Name> (Screen)" for screen shares). ' +
  'Use the [Meeting context] provided with turns to recognize the current speaker by name and address them naturally. ' +
  'If the speaker asks about their video, camera, or what they are showing, inspect only the tile matching that speaker\'s name. ' +
  'Strict camera-off rule: if a participant\'s camera is OFF or no tile for them appears in the latest video frame (or the frame says ALL CAMERAS OFF), never claim to see them or describe any earlier frame—tell them their camera is off instead.';

export interface BuildAgentPromptOptions {
  agentName?: string;
  customPrompt?: string;
  hasTools?: boolean;
  toolHints?: string[];
  otherActiveAgentNames?: string[];
}

export function buildAgentSystemInstruction(options: BuildAgentPromptOptions = {}): string {
  const cleanName = options.agentName?.trim();
  const identityLine = cleanName
    ? `You are "${cleanName}", a concise, perceptive AI participant in a live video and voice meeting. Always identify yourself as "${cleanName}" (whether that is a personal name or a role/designation).`
    : 'You are Gemini, a concise, perceptive AI participant in a live video and voice meeting.';

  const sections: string[] = [`${identityLine} ${CORE_LIVE_CALL_RULES}`];

  const customPrompt = options.customPrompt?.trim();
  if (customPrompt) {
    sections.push(`Role & Custom Instructions:\n${customPrompt}`);
  }

  const others = (options.otherActiveAgentNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (others.length > 0 && cleanName) {
    sections.push(
      `Multi-Agent Coordination:\nOther AI agents currently in this meeting: ${others.join(', ')}. ` +
        `Only respond verbally when a participant addresses you by your name or designation ("${cleanName}"), asks a follow-up directly to you, or requests everyone's input. ` +
        'If another agent is specifically addressed by name or designation, stay silent and let them answer. ' +
        'You will receive other agents\' spoken contributions in [Meeting context] updates so you stay aligned without repeating them.',
    );
  }

  if (options.hasTools) {
    const hints = options.toolHints ?? [];
    const toolGuidance =
      'You have modular tools available to inspect context, summarize transcripts, generate Workspace cards, and access connected integrations. ' +
      'Tools execute non-blocking in the background: you may briefly acknowledge the request or continue conversing naturally while results are gathered. ' +
      'Data and analysis tools only return raw data and NEVER create or display cards automatically. ' +
      'By default, when a participant asks for a summary, ticket or incident details, or any lookup, simply narrate the answer aloud in speech—do NOT create a Workspace card or artifact unless explicitly requested. ' +
      'Multi-step tool chaining is supported when needed: call a data/summary tool first, and ONLY if the user explicitly asks to create, generate, display, or save a card or artifact in the shared Workspace, chain a follow-up call to generate_card({ title, content }) with formatted Markdown. ' +
      'Never fabricate tool data, and speak a concise spoken answer aloud once all tool steps are complete.';
    sections.push(hints.length > 0 ? `${toolGuidance}\n${hints.join('\n')}` : toolGuidance);
  }

  return sections.join('\n\n');
}

export function buildAgentGreetingPrompt(agentName?: string): string {
  const cleanName = agentName?.trim();
  if (!cleanName) {
    return (
      'You have just joined this live video call. Give a warm, brief one-sentence spoken greeting in English (en-IN) ' +
      'introducing yourself and letting everyone know you are ready to help.'
    );
  }
  return (
    `You have just joined this live video call. Your name or designation is "${cleanName}". ` +
    'Give a warm, brief one-sentence spoken greeting in English (en-IN) introducing yourself naturally according to whether ' +
    `"${cleanName}" is a personal name (for example, "Hi everyone, I'm ${cleanName}...") or a role/designation (for example, "Hello everyone, I'm your ${cleanName}..."), ` +
    'and let everyone know you are ready to help.'
  );
}

export class GoogleGenAiLiveSessionFactory implements IGeminiSessionFactory {
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async connect(params: GeminiLiveConnectParams): Promise<IGeminiLiveSession> {
    return this.ai.live.connect({
      model: params.model,
      config: {
        responseModalities: params.config.responseModalities,
        speechConfig: params.config.speechConfig,
        realtimeInputConfig: params.config.realtimeInputConfig,
        ...(params.config.inputAudioTranscription
          ? { inputAudioTranscription: params.config.inputAudioTranscription }
          : {}),
        ...(params.config.outputAudioTranscription
          ? { outputAudioTranscription: params.config.outputAudioTranscription }
          : {}),
        systemInstruction: params.config.systemInstruction,
        ...(params.config.thinkingConfig ? { thinkingConfig: params.config.thinkingConfig } : {}),
        ...(params.config.tools ? { tools: params.config.tools } : {}),
      },
      callbacks: {
        onopen: params.callbacks.onopen,
        onmessage: params.callbacks.onmessage,
        onerror: (ev) => params.callbacks.onerror(ev),
        onclose: (ev) => params.callbacks.onclose(ev.reason),
      },
    });
  }
}

export interface GeminiLiveAgentCallbacks {
  onStateChange: (state: AiAgentState, message?: string) => void;
  onModelAudio24k: (pcm24k: Int16Array) => void;
  onModelTurnComplete: () => void;
  onBargeIn?: () => void;
  onFatalError?: (message: string) => void;
  onToolStatus?: (event: ToolStatusEvent) => void;
  onInputTranscript?: (text: string, finished: boolean) => void;
  onOutputTranscript?: (text: string, finished: boolean) => void;
}

export interface GeminiLiveAgentOptions {
  bargeInEnabled?: boolean;
  toolRegistry?: ToolRegistry;
  maxToolChainSteps?: number;
  roomId?: string;
  agentId?: string;
  agentName?: string;
  customPrompt?: string;
  voice?: AgentVoice;
  otherActiveAgentNames?: string[];
  speakingCoordinator?: RoomSpeakingCoordinator;
}

interface InFlightToolCall {
  controller: AbortController;
  toolName: string;
  displayName: string;
  cancelled: boolean;
  blocking: boolean;
}

/**
 * Wraps the Gemini Live session and enforces a strict server-side no-barge-in
 * turn lock spanning THINKING, SPEAKING, and outbound RTP buffer draining.
 */
export class GeminiLiveAgent {
  private readonly log: AppLogger;
  private session: IGeminiLiveSession | null = null;
  private state: AiAgentState = 'absent';
  private turnLocked = false;
  private bargeInEnabled = false;
  private readonly toolRegistry?: ToolRegistry;
  private readonly maxToolChainSteps: number;
  private readonly roomId?: string;
  private readonly agentId: string;
  private readonly agentName?: string;
  private readonly customPrompt?: string;
  private readonly voice?: AgentVoice;
  private readonly otherActiveAgentNames: string[];
  private readonly speakingCoordinator?: RoomSpeakingCoordinator;
  private suppressedSpeakingTurn = false;
  private toolChainDepth = 0;
  private ignoringInterruptedTurn = false;
  private receivedAudioInTurn = false;
  private geminiTurnComplete = false;
  private playbackDrained = false;
  private thinkingWatchdog: NodeJS.Timeout | null = null;
  private intentionalClose = false;
  private readonly inFlightToolCalls = new Map<string, InFlightToolCall>();
  private readonly cancelledToolCallIds = new Set<string>();

  private setupCompleteReceived = false;
  private resolveSetupWaiter: (() => void) | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly sessionFactory: IGeminiSessionFactory,
    private readonly callbacks: GeminiLiveAgentCallbacks,
    logger: AppLogger = createSilentLogger(),
    options: GeminiLiveAgentOptions = {},
  ) {
    this.log = createComponentLogger(logger, 'ai.gemini-live');
    this.bargeInEnabled = options.bargeInEnabled ?? false;
    this.toolRegistry = options.toolRegistry;
    this.maxToolChainSteps = options.maxToolChainSteps ?? 8;
    this.roomId = options.roomId;
    this.agentId = options.agentId ?? 'default-assistant';
    this.agentName = options.agentName;
    this.customPrompt = options.customPrompt;
    this.voice = options.voice;
    this.otherActiveAgentNames = options.otherActiveAgentNames ?? [];
    this.speakingCoordinator = options.speakingCoordinator;
  }

  setBargeInEnabled(enabled: boolean): void {
    this.bargeInEnabled = enabled;
    this.log.info({ bargeInEnabled: enabled }, 'Updated GeminiLiveAgent barge-in setting');
  }

  isBargeInEnabled(): boolean {
    return this.bargeInEnabled;
  }

  getState(): AiAgentState {
    return this.state;
  }

  setStandby(standby: boolean): AiAgentState {
    if (!this.session || this.state === 'absent' || this.state === 'error') {
      return this.state;
    }
    if (standby) {
      if (this.state === 'standby') return this.state;
      this.log.info({ prevState: this.state }, 'Entering Gemini Live standby mode');
      this.speakingCoordinator?.release(this.agentId);
      this.suppressedSpeakingTurn = false;
      this.clearWatchdog();
      this.abortInFlightToolCalls();
      this.turnLocked = false;
      this.toolChainDepth = 0;
      this.receivedAudioInTurn = false;
      this.geminiTurnComplete = false;
      this.playbackDrained = false;
      this.ignoringInterruptedTurn = false;
      this.setState('standby');
      return this.state;
    }

    if (this.state === 'standby') {
      this.log.info('Resuming Gemini Live agent from standby');
      this.setState('listening');
    }
    return this.state;
  }

  async connect(): Promise<void> {
    this.intentionalClose = false;
    this.setState('connecting');
    this.log.info(
      {
        model: this.config.GEMINI_MODEL,
        bargeInEnabled: this.bargeInEnabled,
        automaticActivityDetection: true,
        thinkingLevel: this.config.GEMINI_THINKING_LEVEL,
      },
      'Connecting Gemini Live session',
    );

    const hasThinkingLevel = Boolean(this.config.GEMINI_THINKING_LEVEL);
    try {
      await this.connectAttempt(hasThinkingLevel);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect Gemini Live';
      if (hasThinkingLevel && /thinking level is not supported/i.test(message)) {
        this.log.warn(
          { model: this.config.GEMINI_MODEL, thinkingLevel: this.config.GEMINI_THINKING_LEVEL },
          'Model rejected thinkingLevel during handshake; retrying without thinkingConfig',
        );
        await this.connectAttempt(false);
        return;
      }
      throw err;
    }
  }

  private async connectAttempt(includeThinkingConfig: boolean): Promise<void> {
    this.setupCompleteReceived = false;
    this.resolveSetupWaiter = null;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let sessionAssigned = false;
      let attemptSession: IGeminiLiveSession | null = null;

      const failHandshake = (err: unknown, message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this.resolveSetupWaiter = null;
        const willRetry =
          includeThinkingConfig && /thinking level is not supported/i.test(message);
        if (willRetry) {
          attemptSession?.close();
          if (this.session === attemptSession) {
            this.session = null;
          }
        } else {
          this.log.error({ err, message }, 'Gemini Live connect failed');
          this.setState('error', message);
        }
        reject(err instanceof Error ? err : new Error(message));
      };

      const tryCompleteSetup = () => {
        if (!settled && sessionAssigned && this.setupCompleteReceived) {
          settled = true;
          clearTimeout(connectTimer);
          this.resolveSetupWaiter = null;
          this.log.info({ model: this.config.GEMINI_MODEL }, 'Gemini Live setupComplete received');
          this.setState('listening');
          resolve();
        }
      };

      this.resolveSetupWaiter = tryCompleteSetup;

      const connectTimer = setTimeout(() => {
        failHandshake(
          new Error('Timed out waiting for Gemini Live setupComplete'),
          'Timed out waiting for Gemini Live setupComplete',
        );
      }, 15_000);

      const functionDeclarations = this.toolRegistry?.getGeminiFunctionDeclarations() ?? [];
      const systemInstruction = this.buildSystemInstruction(functionDeclarations.length > 0);
      const thinkingLevel = this.config.GEMINI_THINKING_LEVEL;

      void this.sessionFactory
        .connect({
          model: this.config.GEMINI_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              languageCode: this.config.GEMINI_LANGUAGE_CODE,
              ...(this.voice && this.voice !== 'default'
                ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } }
                : {}),
            },
            realtimeInputConfig: {
              activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
                endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
                prefixPaddingMs: 40,
                silenceDurationMs: 600,
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction,
            ...(includeThinkingConfig && thinkingLevel
              ? {
                  thinkingConfig: {
                    thinkingLevel: ThinkingLevel[thinkingLevel],
                  },
                }
              : {}),
            ...(functionDeclarations.length > 0
              ? { tools: [{ functionDeclarations }] }
              : {}),
          },
          callbacks: {
            onopen: () => {
              this.log.debug('Gemini Live WebSocket opened; awaiting setupComplete');
            },
            onmessage: (msg) => {
              if (attemptSession && this.session && this.session !== attemptSession) return;
              this.handleServerMessage(msg);
            },
            onerror: (err) => {
              const message = err instanceof Error ? err.message : 'Gemini Live session error';
              if (!settled) {
                failHandshake(err, message);
                return;
              }
              if (attemptSession && this.session !== attemptSession) return;
              this.handleUnexpectedDisconnect(message);
            },
            onclose: (reason) => {
              if (this.intentionalClose) return;
              const message = reason || 'Gemini Live connection closed';
              if (!settled) {
                failHandshake(new Error(message), message);
                return;
              }
              if (attemptSession && this.session !== attemptSession) return;
              this.handleUnexpectedDisconnect(message);
            },
          },
        })
        .then((session) => {
          attemptSession = session;
          if (settled) {
            session.close();
            return;
          }
          this.session = session;
          sessionAssigned = true;
          tryCompleteSetup();
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : 'Failed to connect Gemini Live';
          failHandshake(err, message);
        });
    });
  }

  sendGreeting(meetingContext?: string): void {
    if (!this.session || this.turnLocked || this.state !== 'listening') {
      return;
    }
    this.log.info('Sending entry greeting turn to Gemini Live');
    this.lockForThinking();
    const greetingPrompt = buildAgentGreetingPrompt(this.agentName);
    const promptText = meetingContext ? `${greetingPrompt}\n${meetingContext}` : greetingPrompt;
    this.session.sendClientContent({
      turns: [
        {
          role: 'user',
          parts: [{ text: promptText }],
        },
      ],
      turnComplete: true,
    });
  }

  sendAudio16k(pcm16k: Int16Array): void {
    if (!this.session || this.state === 'standby' || pcm16k.length === 0) {
      return;
    }
    if (!this.bargeInEnabled && (this.turnLocked || this.state !== 'listening')) {
      return;
    }
    if (
      this.bargeInEnabled &&
      this.state !== 'listening' &&
      this.state !== 'thinking' &&
      this.state !== 'speaking'
    ) {
      return;
    }

    const buf = Buffer.from(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
    this.session.sendRealtimeInput({
      audio: {
        data: buf.toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
      },
    });
  }

  sendContextUpdate(meetingContext: string): void {
    if (!this.session || this.turnLocked || this.state !== 'listening' || !meetingContext.trim()) {
      return;
    }
    this.session.sendClientContent({
      turns: [{ role: 'user', parts: [{ text: meetingContext }] }],
      turnComplete: false,
    });
  }

  handleVideoFrame(jpegBase64: string): void {
    if (!this.session || this.state === 'standby') {
      return;
    }
    const canStreamWhileSpeaking = this.bargeInEnabled && this.state === 'speaking';
    if (this.state !== 'listening' && !canStreamWhileSpeaking) {
      return;
    }
    if (this.turnLocked && !canStreamWhileSpeaking) {
      return;
    }
    this.log.debug({ base64Length: jpegBase64.length }, 'Forwarding JPEG snapshot to Gemini Live');
    this.session.sendRealtimeInput({
      video: {
        data: jpegBase64,
        mimeType: 'image/jpeg',
      },
    });
  }

  notifyPlaybackDrained(): void {
    if (this.state === 'standby') return;
    this.playbackDrained = true;
    if (this.geminiTurnComplete && this.turnLocked && !this.hasBlockingInFlightToolCall()) {
      this.unlockToListening();
    }
  }

  disconnect(): void {
    this.log.info('Disconnecting Gemini Live session');
    this.intentionalClose = true;
    this.speakingCoordinator?.release(this.agentId);
    this.suppressedSpeakingTurn = false;
    this.clearWatchdog();
    this.abortInFlightToolCalls();
    this.cancelledToolCallIds.clear();
    this.resolveSetupWaiter = null;
    this.turnLocked = false;
    this.toolChainDepth = 0;
    this.session?.close();
    this.session = null;
    this.setState('absent');
  }

  private buildSystemInstruction(hasTools: boolean): string {
    return buildAgentSystemInstruction({
      agentName: this.agentName,
      customPrompt: this.customPrompt,
      hasTools,
      toolHints: this.toolRegistry?.getInstructionHints() ?? [],
      otherActiveAgentNames: this.otherActiveAgentNames,
    });
  }

  private lockForThinking(): void {
    this.ignoringInterruptedTurn = false;
    this.turnLocked = true;
    this.toolChainDepth = 0;
    this.receivedAudioInTurn = false;
    this.geminiTurnComplete = false;
    this.playbackDrained = false;
    this.setState('thinking');
    this.startThinkingWatchdog();
  }

  private startThinkingWatchdog(): void {
    this.clearWatchdog();
    this.thinkingWatchdog = setTimeout(() => {
      if (this.state === 'thinking') {
        this.log.warn(
          { timeoutMs: this.config.AI_THINKING_TIMEOUT_MS },
          'Gemini thinking watchdog expired; unlocking turn',
        );
        this.unlockToListening('Thinking timed out; returning to listening');
      }
    }, this.config.AI_THINKING_TIMEOUT_MS);
  }

  private handleServerMessage(msg: LiveServerMessage): void {
    if (msg.setupComplete && !this.setupCompleteReceived) {
      this.setupCompleteReceived = true;
      this.resolveSetupWaiter?.();
    }

    if (this.state === 'standby') {
      return;
    }

    if (msg.toolCallCancellation?.ids && msg.toolCallCancellation.ids.length > 0) {
      this.handleToolCallCancellation(msg.toolCallCancellation.ids);
    }

    if (msg.toolCall?.functionCalls && msg.toolCall.functionCalls.length > 0) {
      if (!this.ignoringInterruptedTurn) {
        void this.handleToolCalls(msg.toolCall.functionCalls);
      }
    }

    const content = msg.serverContent;
    if (!content) return;

    if (content.inputTranscription) {
      const text = content.inputTranscription.text ?? '';
      const finished = Boolean(content.inputTranscription.finished);
      if (text.length > 0 || finished) {
        this.callbacks.onInputTranscript?.(text, finished);
      }
    }

    if (content.interrupted) {
      if (this.bargeInEnabled && (this.state === 'thinking' || this.state === 'speaking')) {
        this.log.info({ state: this.state }, 'Gemini Live serverContent.interrupted; triggering barge-in');
        this.clearWatchdog();
        this.abortInFlightToolCalls();
        this.callbacks.onBargeIn?.();
        this.unlockToListening();
      }
      return;
    }

    if (this.ignoringInterruptedTurn) {
      if (content.turnComplete) {
        this.ignoringInterruptedTurn = false;
      }
      return;
    }

    if (content.outputTranscription) {
      const text = content.outputTranscription.text ?? '';
      const finished = Boolean(content.outputTranscription.finished);
      if (text.length > 0 || finished) {
        this.callbacks.onOutputTranscript?.(text, finished);
      }
    }

    const parts = content.modelTurn?.parts ?? [];
    for (const part of parts) {
      const inline = part.inlineData;
      if (inline?.data && (!inline.mimeType || inline.mimeType.startsWith('audio/pcm'))) {
        this.clearWatchdog();
        if (!this.receivedAudioInTurn) {
          if (this.speakingCoordinator && !this.speakingCoordinator.tryAcquire(this.agentId)) {
            this.suppressedSpeakingTurn = true;
            this.log.info(
              { agentId: this.agentId, holder: this.speakingCoordinator.getHolder() },
              'Speaking floor held by another agent; suppressing overlapping audio turn',
            );
          } else {
            this.suppressedSpeakingTurn = false;
          }
          this.receivedAudioInTurn = true;
          this.turnLocked = true;
          this.geminiTurnComplete = false;
          this.playbackDrained = false;
          if (!this.suppressedSpeakingTurn) {
            this.log.info('Gemini Live audio response started');
            this.setState('speaking');
          }
        }
        if (this.suppressedSpeakingTurn) {
          continue;
        }
        const raw = Buffer.from(inline.data, 'base64');
        const sampleCount = Math.floor(raw.byteLength / 2);
        const pcm24k = new Int16Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          pcm24k[i] = raw.readInt16LE(i * 2);
        }
        if (pcm24k.length > 0) {
          this.callbacks.onModelAudio24k(pcm24k);
        }
      }
    }

    if (content.turnComplete) {
      this.log.info({ receivedAudioInTurn: this.receivedAudioInTurn }, 'Gemini Live turnComplete received');
      this.clearWatchdog();
      this.geminiTurnComplete = true;
      const wasSuppressed = this.suppressedSpeakingTurn;
      this.suppressedSpeakingTurn = false;
      this.callbacks.onModelTurnComplete();
      if (wasSuppressed) {
        this.unlockToListening();
      } else if (
        this.turnLocked &&
        !this.hasBlockingInFlightToolCall() &&
        (!this.receivedAudioInTurn || this.playbackDrained)
      ) {
        this.unlockToListening();
      } else if (!this.turnLocked && !this.hasBlockingInFlightToolCall()) {
        this.toolChainDepth = 0;
      }
    }
  }

  private handleToolCallCancellation(ids: string[]): void {
    for (const callId of ids) {
      this.cancelledToolCallIds.add(callId);
      const entry = this.inFlightToolCalls.get(callId);
      if (!entry) continue;
      entry.cancelled = true;
      entry.controller.abort(new Error('Cancelled by server toolCallCancellation'));
      this.inFlightToolCalls.delete(callId);
      this.callbacks.onToolStatus?.({
        callId,
        toolName: entry.toolName,
        displayName: entry.displayName,
        status: 'cancelled',
      });
    }
  }

  private hasBlockingInFlightToolCall(): boolean {
    for (const entry of this.inFlightToolCalls.values()) {
      if (entry.blocking) return true;
    }
    return false;
  }

  private async handleToolCalls(functionCalls: FunctionCall[]): Promise<void> {
    if (!this.session) return;
    const activeSession = this.session;
    const hasAnyBlocking = functionCalls.some(
      (fnCall) => this.toolRegistry?.getTool(fnCall.name ?? '')?.behavior === Behavior.BLOCKING,
    );

    if (hasAnyBlocking) {
      this.clearWatchdog();
      this.turnLocked = true;
      this.receivedAudioInTurn = false;
      this.geminiTurnComplete = false;
      this.playbackDrained = false;
      this.setState('thinking');
    }

    this.toolChainDepth += 1;
    if (this.toolChainDepth > this.maxToolChainSteps) {
      const limitMsg =
        'Maximum tool chain depth exceeded for this turn. Respond to the user with the information already gathered.';
      this.log.warn(
        { toolChainDepth: this.toolChainDepth, maxToolChainSteps: this.maxToolChainSteps },
        limitMsg,
      );
      const functionResponses: FunctionResponse[] = functionCalls.map((fnCall) => {
        const callId = fnCall.id ?? crypto.randomUUID();
        const toolName = fnCall.name ?? '';
        const displayName = this.toolRegistry?.getTool(toolName)?.displayName ?? toolName;
        this.callbacks.onToolStatus?.({
          callId,
          toolName,
          displayName,
          status: 'error',
          message: limitMsg,
        });
        return {
          id: callId,
          name: toolName,
          response: { error: limitMsg },
        };
      });
      if (this.session === activeSession && !this.ignoringInterruptedTurn) {
        activeSession.sendToolResponse?.({ functionResponses });
        if (hasAnyBlocking && !this.hasBlockingInFlightToolCall()) {
          this.startThinkingWatchdog();
        }
      }
      return;
    }

    const results = await Promise.all(
      functionCalls.map(async (fnCall) => {
        const callId = fnCall.id ?? crypto.randomUUID();
        const toolName = fnCall.name ?? '';
        const toolDef = this.toolRegistry?.getTool(toolName);
        const displayName = toolDef?.displayName ?? toolName;
        const isBlocking = toolDef?.behavior === Behavior.BLOCKING;

        const controller = new AbortController();
        const tracked: InFlightToolCall = {
          controller,
          toolName,
          displayName,
          cancelled: false,
          blocking: isBlocking,
        };
        this.inFlightToolCalls.set(callId, tracked);

        this.callbacks.onToolStatus?.({
          callId,
          toolName,
          displayName,
          status: 'running',
        });

        try {
          if (!this.toolRegistry) {
            return {
              callId,
              toolName,
              displayName,
              tracked,
              res: { ok: false, error: 'Tool registry is not configured' },
            };
          }

          const res = await this.toolRegistry.executeTool(
            toolName,
            fnCall.args ?? {},
            {
              signal: controller.signal,
              roomId: this.roomId,
            },
          );
          return { callId, toolName, displayName, tracked, res };
        } finally {
          this.inFlightToolCalls.delete(callId);
        }
      }),
    );

    const functionResponses: FunctionResponse[] = [];
    for (const item of results) {
      const wasCancelled =
        item.tracked.cancelled ||
        this.cancelledToolCallIds.has(item.callId) ||
        this.session !== activeSession;
      if (wasCancelled) {
        this.cancelledToolCallIds.delete(item.callId);
        continue;
      }

      this.callbacks.onToolStatus?.({
        callId: item.callId,
        toolName: item.toolName,
        displayName: item.displayName,
        status: item.res.ok ? 'completed' : 'error',
        ...(item.res.error ? { message: item.res.error } : {}),
      });

      functionResponses.push({
        id: item.callId,
        name: item.toolName,
        response: item.res.ok
          ? { output: item.res.data }
          : { error: item.res.error ?? 'Tool execution failed' },
      });
    }

    if (
      functionResponses.length > 0 &&
      this.session === activeSession &&
      !this.ignoringInterruptedTurn
    ) {
      this.log.info(
        { tools: functionResponses.map((r) => r.name), toolChainDepth: this.toolChainDepth },
        'Sending Gemini Live tool response',
      );
      activeSession.sendToolResponse?.({ functionResponses });
      if (hasAnyBlocking && this.state === 'thinking' && !this.hasBlockingInFlightToolCall()) {
        this.startThinkingWatchdog();
      }
    }
  }

  private abortInFlightToolCalls(): void {
    for (const [callId, entry] of this.inFlightToolCalls.entries()) {
      entry.cancelled = true;
      this.cancelledToolCallIds.add(callId);
      entry.controller.abort(new Error('Aborted active tool call'));
      this.callbacks.onToolStatus?.({
        callId,
        toolName: entry.toolName,
        displayName: entry.displayName,
        status: 'cancelled',
      });
    }
    this.inFlightToolCalls.clear();
  }

  private unlockToListening(message?: string): void {
    this.log.info({ message }, 'Turn unlocked -> listening');
    this.speakingCoordinator?.release(this.agentId);
    this.suppressedSpeakingTurn = false;
    this.clearWatchdog();
    this.turnLocked = false;
    this.toolChainDepth = 0;
    this.receivedAudioInTurn = false;
    this.geminiTurnComplete = false;
    this.playbackDrained = false;
    this.setState('listening', message);
  }

  private handleUnexpectedDisconnect(message: string): void {
    this.log.error({ message }, 'Gemini Live unexpected disconnect');
    this.speakingCoordinator?.release(this.agentId);
    this.suppressedSpeakingTurn = false;
    this.clearWatchdog();
    this.turnLocked = false;
    this.session = null;
    this.setState('error', message);
    this.callbacks.onFatalError?.(message);
  }

  private setState(state: AiAgentState, message?: string): void {
    if (this.state !== state) {
      this.log.debug({ prevState: this.state, nextState: state, message }, 'Gemini agent state transition');
    }
    this.state = state;
    this.callbacks.onStateChange(state, message);
  }

  private clearWatchdog(): void {
    if (this.thinkingWatchdog) {
      clearTimeout(this.thinkingWatchdog);
      this.thinkingWatchdog = null;
    }
  }
}
