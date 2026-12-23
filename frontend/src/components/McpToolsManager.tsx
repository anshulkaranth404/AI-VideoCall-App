import { useState } from 'react';
import type { MaskedMcpToolConfig } from '../auth/AuthContext';

interface McpToolsManagerProps {
  title: string;
  submitLabel: string;
  tools: MaskedMcpToolConfig[];
  onCreate: (input: {
    name: string;
    url: string;
    headers?: Record<string, string>;
    instructionsHint?: string;
  }) => Promise<void>;
  onToggleEnabled: (configId: string, enabled: boolean) => Promise<void>;
  onDelete: (configId: string) => Promise<void>;
}

export function McpToolsManager({
  title,
  submitLabel,
  tools,
  onCreate,
  onToggleEnabled,
  onDelete,
}: McpToolsManagerProps) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [authHeader, setAuthHeader] = useState('');
  const [hint, setHint] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !url.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        name: name.trim(),
        url: url.trim(),
        ...(authHeader.trim() ? { headers: { Authorization: authHeader.trim() } } : {}),
        ...(hint.trim() ? { instructionsHint: hint.trim() } : {}),
      });
      setName('');
      setUrl('');
      setAuthHeader('');
      setHint('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save MCP tool');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
      <h2 className="font-ui-display text-base font-semibold text-slate-900 dark:text-white">
        {title}
      </h2>

      <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 grid gap-3 sm:grid-cols-2">
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Tool name"
          className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
        />
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://..."
          className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
        />
        <input
          type="password"
          value={authHeader}
          onChange={(e) => setAuthHeader(e.target.value)}
          placeholder="Authorization header (optional)"
          className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
        />
        <input
          type="text"
          value={hint}
          onChange={(e) => setHint(e.target.value)}
          placeholder="Instructions hint (optional)"
          className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
        />
        <div className="sm:col-span-2 flex items-center justify-between gap-3">
          {error ? <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p> : <span />}
          <button
            type="submit"
            disabled={submitting}
            className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-950"
          >
            {submitLabel}
          </button>
        </div>
      </form>

      <ul className="mt-5 space-y-2">
        {tools.length === 0 ? (
          <li className="text-xs text-slate-500 dark:text-slate-400">
            No remote HTTP/SSE MCP servers configured yet.
          </li>
        ) : (
          tools.map((tool) => (
            <li
              key={tool.configId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 dark:border-white/10"
            >
              <div>
                <p className="text-xs font-semibold text-slate-900 dark:text-white">{tool.name}</p>
                <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  {tool.url} {tool.hasHeaders ? '• auth header stored' : ''}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={tool.enabled}
                    onChange={(e) => void onToggleEnabled(tool.configId, e.target.checked)}
                  />
                  Enabled
                </label>
                <button
                  type="button"
                  onClick={() => void onDelete(tool.configId)}
                  className="rounded-lg border border-rose-300 px-2.5 py-1 text-xs text-rose-700 hover:bg-rose-50 dark:border-rose-500/30 dark:text-rose-300 dark:hover:bg-rose-500/10"
                >
                  Remove
                </button>
              </div>
            </li>
          ))
        )}
      </ul>
    </section>
  );
}
