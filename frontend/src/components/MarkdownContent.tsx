import React from 'react';

interface MarkdownContentProps {
  markdown: string;
  className?: string;
}

const SAFE_URL_RE = /^https?:\/\//i;

function isSafeUrl(url: string): boolean {
  return SAFE_URL_RE.test(url.trim());
}

/**
 * Renders inline Markdown tokens (code, links, bold, italic, strikethrough) as React nodes.
 * Never uses dangerouslySetInnerHTML; unsafe link schemes render as plain text.
 */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|(_([^_\n]+)_)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIdx++}`;
    if (match[1]) {
      const codeText = match[1].slice(1, -1);
      nodes.push(
        <code
          key={key}
          className="rounded bg-slate-200/75 px-1 py-0.5 font-mono text-[11px] text-slate-800 dark:bg-slate-800 dark:text-slate-200"
        >
          {codeText}
        </code>,
      );
    } else if (match[2]) {
      const label = match[3];
      const href = match[4];
      if (isSafeUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-indigo-600 underline underline-offset-2 hover:text-indigo-500 dark:text-indigo-400 dark:hover:text-indigo-300"
          >
            {renderInline(label, `${key}-lnk`)}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    } else if (match[5] || match[7]) {
      const inner = match[6] ?? match[8] ?? '';
      nodes.push(
        <strong key={key} className="font-semibold text-slate-900 dark:text-white">
          {renderInline(inner, `${key}-b`)}
        </strong>,
      );
    } else if (match[9]) {
      nodes.push(
        <del key={key} className="line-through opacity-75">
          {renderInline(match[10], `${key}-s`)}
        </del>,
      );
    } else if (match[11] || match[13]) {
      const inner = match[12] ?? match[14] ?? '';
      nodes.push(
        <em key={key} className="italic">
          {renderInline(inner, `${key}-i`)}
        </em>,
      );
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isBlockStarter(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('```') ||
    /^#{1,4}\s+/.test(trimmed) ||
    /^([-*_])\1{2,}$/.test(trimmed) ||
    trimmed.startsWith('>') ||
    /^[-*+]\s+/.test(trimmed) ||
    /^\d+\.\s+/.test(trimmed)
  );
}

/**
 * Renders Markdown content into styled React elements for Workspace cards and session history.
 */
export function MarkdownContent({ markdown, className = '' }: MarkdownContentProps) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const key = `md-b-${blockIdx++}`;

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) {
        i += 1;
      }
      blocks.push(
        <pre
          key={key}
          data-language={lang || undefined}
          className="overflow-x-auto rounded-lg border border-slate-200/80 bg-slate-900 p-2.5 font-mono text-[11px] leading-relaxed text-slate-100 dark:border-white/10 dark:bg-slate-950"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Headings (h1 - h4)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2], key);
      if (level === 1) {
        blocks.push(
          <h4 key={key} className="text-sm font-bold text-slate-900 dark:text-white">
            {content}
          </h4>,
        );
      } else if (level === 2) {
        blocks.push(
          <h4 key={key} className="text-xs font-bold text-slate-900 dark:text-white">
            {content}
          </h4>,
        );
      } else {
        blocks.push(
          <h5 key={key} className="text-xs font-semibold text-slate-800 dark:text-slate-100">
            {content}
          </h5>,
        );
      }
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push(<hr key={key} className="my-1 border-slate-200 dark:border-white/10" />);
      i += 1;
      continue;
    }

    // GFM pipe table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={key} className="overflow-x-auto rounded-lg border border-slate-200/80 dark:border-white/10">
          <table className="w-full border-collapse text-left text-[11px]">
            <thead className="bg-slate-100/90 dark:bg-slate-800/80">
              <tr>
                {headers.map((h, hIdx) => (
                  <th
                    key={`${key}-th-${hIdx}`}
                    className="border-b border-slate-200/80 px-2 py-1.5 font-semibold text-slate-800 dark:border-white/10 dark:text-slate-100"
                  >
                    {renderInline(h, `${key}-th-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={`${key}-tr-${rIdx}`} className="border-t border-slate-200/60 dark:border-white/[0.06]">
                  {headers.map((_, cIdx) => (
                    <td key={`${key}-td-${rIdx}-${cIdx}`} className="px-2 py-1.5 text-slate-700 dark:text-slate-300">
                      {renderInline(row[cIdx] ?? '', `${key}-td-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={key}
          className="border-l-2 border-indigo-400/70 pl-2.5 text-xs italic text-slate-600 dark:border-indigo-400/50 dark:text-slate-300"
        >
          {renderInline(quoteLines.join(' '), key)}
        </blockquote>,
      );
      continue;
    }

    // Unordered or task list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: { text: string; checked?: boolean }[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const rawItem = lines[i].trim().replace(/^[-*+]\s+/, '');
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(rawItem);
        if (taskMatch) {
          items.push({ checked: taskMatch[1].toLowerCase() === 'x', text: taskMatch[2] });
        } else {
          items.push({ text: rawItem });
        }
        i += 1;
      }
      blocks.push(
        <ul key={key} className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`} className={item.checked !== undefined ? 'list-none -ml-4 flex items-start gap-1.5' : undefined}>
              {item.checked !== undefined && (
                <input
                  type="checkbox"
                  checked={item.checked}
                  readOnly
                  aria-label={item.text}
                  className="mt-0.5 h-3 w-3 rounded border-slate-300 accent-indigo-600"
                />
              )}
              <span>{renderInline(item.text, `${key}-li-${idx}`)}</span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={key} className="list-decimal space-y-1 pl-4 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
          {items.map((item, idx) => (
            <li key={`${key}-ol-${idx}`}>{renderInline(item, `${key}-ol-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !isBlockStarter(lines[i]) &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push(
      <p key={key} className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">
        {renderInline(paraLines.join(' '), key)}
      </p>,
    );
  }

  return <div className={`space-y-2 ${className}`.trim()}>{blocks}</div>;
}
