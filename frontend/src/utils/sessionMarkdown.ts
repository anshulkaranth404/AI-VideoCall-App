import type { CallSession } from '../webrtc/signaling';

function formatIsoTime(ts: number): string {
  return new Date(ts).toISOString();
}

/**
 * Renders a complete `CallSession` into structured, shareable Markdown.
 */
export function formatSessionMarkdown(session: CallSession): string {
  const lines: string[] = [];
  lines.push(`# Call Session (${session.sessionId})`);
  lines.push('');
  lines.push(`- **Status:** ${session.status}`);
  lines.push(`- **Started:** ${formatIsoTime(session.startedAt)}`);
  if (session.endedAt) {
    lines.push(`- **Ended:** ${formatIsoTime(session.endedAt)}`);
  }
  if (session.participants.length > 0) {
    lines.push(`- **Participants:** ${session.participants.join(', ')}`);
  }

  if (session.artifacts.length > 0) {
    lines.push('');
    lines.push('## Workspace');
    for (const artifact of session.artifacts) {
      lines.push('');
      const heading =
        artifact.sourceTool === 'generate_card' || artifact.kind === 'card'
          ? `### ${artifact.title}`
          : `### ${artifact.title} (${artifact.kind})`;
      lines.push(heading);
      if (artifact.subtitle) lines.push(`_${artifact.subtitle}_`);
      if (artifact.summary) lines.push(artifact.summary);
      if (artifact.fields && artifact.fields.length > 0) {
        for (const f of artifact.fields) {
          lines.push(`- **${f.label}:** ${f.value}`);
        }
      }
      if (artifact.bodyMarkdown) {
        lines.push('');
        lines.push(artifact.bodyMarkdown);
      }
    }
  } else {
    lines.push('');
    lines.push('_No workspace items recorded._');
  }

  const transcript = [...(session.transcript ?? [])].sort((a, b) => a.timestamp - b.timestamp);
  if (transcript.length > 0) {
    lines.push('');
    lines.push('## Transcript');
    lines.push('');
    for (const entry of transcript) {
      lines.push(`- [${formatIsoTime(entry.timestamp)}] **${entry.speaker}:** ${entry.text}`);
    }
  }

  return lines.join('\n');
}

export async function copySessionMarkdown(session: CallSession): Promise<boolean> {
  const md = formatSessionMarkdown(session);
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(md);
    return true;
  }
  return false;
}

export function downloadSessionMarkdown(session: CallSession): void {
  const md = formatSessionMarkdown(session);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `call-session-${session.sessionId.slice(0, 8)}.md`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
