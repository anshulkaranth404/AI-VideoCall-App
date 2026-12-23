import crypto from 'node:crypto';
import type { SessionManager } from '../../sessions/SessionManager.js';
import type { CallArtifact } from '../../sessions/types.js';
import type { AgentToolDefinition, AgentToolModule } from '../types.js';

/**
 * Built-in tool module allowing the AI participant to generate Markdown cards
 * in the shared Workspace panel for all call participants.
 */
export class CardGenerationModule implements AgentToolModule {
  readonly id = 'builtin:card-generation';
  readonly name = 'Card Generation';
  readonly instructionsHint =
    'ONLY call generate_card({ title, content }) when a participant explicitly asks to create, generate, show, or save a card or artifact in the shared Workspace panel. Never call generate_card proactively or automatically after summarize_transcript or MCP lookups (such as ticket or incident details)—if the user only asks for information or a summary, just speak/narrate the answer aloud without creating a card.';

  constructor(private readonly sessionManager: SessionManager) {}

  getTools(): AgentToolDefinition[] {
    return [
      {
        name: 'generate_card',
        displayName: 'Card Generation',
        description:
          'Generates and displays a Markdown card with a title and content in the shared Workspace panel for all call participants. Use ONLY when the user explicitly requests creating or displaying a card or artifact.',
        source: 'builtin',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Primary heading for the card.' },
            content: { type: 'string', description: 'Card body formatted in Markdown.' },
          },
          required: ['title', 'content'],
        },
        execute: async (args, ctx) => {
          const title = typeof args.title === 'string' ? args.title.trim() : '';
          if (!title) {
            return { ok: false, error: 'generate_card requires a non-empty title' };
          }

          const content = typeof args.content === 'string' ? args.content.trim() : '';
          if (!content) {
            return { ok: false, error: 'generate_card requires non-empty Markdown content' };
          }

          const card: CallArtifact = {
            id: crypto.randomUUID(),
            kind: 'card',
            title,
            sourceTool: 'generate_card',
            bodyMarkdown: content,
            createdAt: Date.now(),
          };

          await this.sessionManager.addArtifact(card, ctx.roomId);
          return {
            ok: true,
            data: { cardId: card.id, title: card.title },
          };
        },
      },
    ];
  }
}
