import { GoogleGenAI } from '@google/genai';
import type { AppConfig } from '../../config/env.js';
import type { SessionManager } from '../../sessions/SessionManager.js';
import type { AgentToolDefinition, AgentToolModule } from '../types.js';

export interface ITranscriptSummaryClient {
  generateSummary(params: {
    model: string;
    transcriptText: string;
    focus?: string;
    signal: AbortSignal;
  }): Promise<string>;
}

export class GoogleGenAiTranscriptSummaryClient implements ITranscriptSummaryClient {
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async generateSummary(params: {
    model: string;
    transcriptText: string;
    focus?: string;
    signal: AbortSignal;
  }): Promise<string> {
    const focusLine = params.focus
      ? `Focus especially on: ${params.focus}\n\n`
      : '';
    const prompt =
      'Summarize the following meeting transcript concisely and accurately based strictly on what was said. ' +
      'Include key topics, decisions, and action items if present.\n\n' +
      focusLine +
      `Transcript:\n${params.transcriptText}`;

    const response = await this.ai.models.generateContent({
      model: params.model,
      contents: prompt,
      config: { abortSignal: params.signal },
    });
    return (response.text ?? '').trim();
  }
}

export interface TranscriptSummaryModuleDeps {
  sessionManager: SessionManager;
  config: AppConfig;
  summaryClient?: ITranscriptSummaryClient;
}

/**
 * Pure built-in tool module that summarizes the active call transcript
 * and returns only the summary data with zero card or UI side effects.
 */
export class TranscriptSummaryModule implements AgentToolModule {
  readonly id = 'builtin:transcript-summary';
  readonly name = 'Transcript Summary';
  readonly instructionsHint =
    'Call summarize_transcript to obtain a summary of the current conversation transcript. It ONLY returns the summary data and never creates or displays a card automatically. If the user asks for a summary without explicitly requesting a card or artifact, narrate the summary aloud and do NOT call generate_card. Only if the user explicitly asks to create a summary card or artifact in the Workspace, chain a follow-up call to generate_card using the returned summary formatted in Markdown.';

  constructor(private readonly deps: TranscriptSummaryModuleDeps) {}

  getTools(): AgentToolDefinition[] {
    return [
      {
        name: 'summarize_transcript',
        displayName: 'Transcript Summary',
        description:
          'Summarizes the active call conversation transcript and returns the summary text, entry count, and speakers. Does not create a card by itself.',
        source: 'builtin',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            focus: {
              type: 'string',
              description:
                'Optional focus area for the summary (e.g., action items, decisions, key takeaways).',
            },
          },
        },
        execute: async (args, ctx) => {
          const session = this.deps.sessionManager.getActiveSession(ctx.roomId);
          if (!session) {
            return { ok: false, error: 'No active call session available to summarize' };
          }

          const entries = [...session.transcript]
            .filter((entry) => entry.text.trim().length > 0)
            .sort((a, b) => a.timestamp - b.timestamp);

          if (entries.length === 0) {
            return { ok: false, error: 'The conversation transcript is currently empty' };
          }

          let client = this.deps.summaryClient;
          if (!client) {
            const apiKey = this.deps.config.GEMINI_API_KEY?.trim();
            if (!apiKey) {
              return { ok: false, error: 'GEMINI_API_KEY is required to summarize transcript' };
            }
            client = new GoogleGenAiTranscriptSummaryClient(apiKey);
          }

          const transcriptText = entries
            .map((entry) => `[${entry.speaker}]: ${entry.text.trim()}`)
            .join('\n');
          const participants = Array.from(new Set(entries.map((entry) => entry.speaker)));
          const focus =
            typeof args.focus === 'string' && args.focus.trim().length > 0
              ? args.focus.trim()
              : undefined;

          const summary = await client.generateSummary({
            model: this.deps.config.GEMINI_TEXT_MODEL,
            transcriptText,
            ...(focus ? { focus } : {}),
            signal: ctx.signal,
          });

          const cleanSummary = summary.trim();
          if (!cleanSummary) {
            return { ok: false, error: 'Transcript summary model returned empty text' };
          }

          return {
            ok: true,
            data: {
              summary: cleanSummary,
              entryCount: entries.length,
              participants,
            },
          };
        },
      },
    ];
  }
}
