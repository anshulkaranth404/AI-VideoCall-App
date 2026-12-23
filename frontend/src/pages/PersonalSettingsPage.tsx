import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { MaskedMcpToolConfig, MeetingDefaults } from '../auth/AuthContext';
import { Header } from '../components/Header';
import { McpToolsManager } from '../components/McpToolsManager';
import { MeetingDefaultsForm } from '../components/MeetingDefaultsForm';

const DEFAULT_SETTINGS: MeetingDefaults = {
  enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
  aiBargeInEnabled: false,
  aiStandbyOnJoin: false,
  allowParticipantScreenShare: true,
  allowParticipantAiControl: true,
  defaultJoinRole: 'participant',
  locked: false,
};

export function PersonalSettingsPage() {
  const [settings, setSettings] = useState<MeetingDefaults>(DEFAULT_SETTINGS);
  const [tools, setTools] = useState<MaskedMcpToolConfig[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPersonal = useCallback(async () => {
    try {
      const [sRes, tRes] = await Promise.all([
        fetch('/api/me/settings'),
        fetch('/api/me/tools'),
      ]);
      if (!sRes.ok || !tRes.ok) {
        setError('Please sign in to manage personal settings and tools.');
        return;
      }
      const sJson = (await sRes.json()) as { settings: MeetingDefaults };
      const tJson = (await tRes.json()) as { tools: MaskedMcpToolConfig[] };
      setSettings(sJson.settings);
      setTools(tJson.tools ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load personal settings');
    }
  }, []);

  useEffect(() => {
    void loadPersonal();
  }, [loadPersonal]);

  const handleSaveSettings = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/me/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      if (!res.ok) throw new Error('Unable to save personal settings');
      const data = (await res.json()) as { settings: MeetingDefaults };
      setSettings(data.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="font-ui-body min-h-screen bg-[#FAFAF9] text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100">
      <Header
        rightSlot={
          <Link to="/" className="text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-300">
            Home
          </Link>
        }
      />

      <main className="mx-auto max-w-5xl space-y-6 px-6 py-10">
        <div>
          <h1 className="font-ui-display text-2xl font-semibold">Personal Settings &amp; Tools</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Defaults and personal MCP servers you configure here apply only to your Personal Meetings.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
            {error}
          </div>
        )}

        <MeetingDefaultsForm
          title="Personal Meeting Defaults"
          settings={settings}
          saving={saving}
          onChange={setSettings}
          onSave={handleSaveSettings}
        />

        <McpToolsManager
          title="Personal Remote MCP Servers"
          submitLabel="Add Personal MCP"
          tools={tools}
          onCreate={async (input) => {
            const res = await fetch('/api/me/tools', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(input),
            });
            if (!res.ok) {
              const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
              throw new Error(body.error?.message ?? 'Failed to add personal MCP');
            }
            const data = (await res.json()) as { tool: MaskedMcpToolConfig };
            setTools((prev) => [...prev, data.tool]);
          }}
          onToggleEnabled={async (configId, enabled) => {
            const res = await fetch(`/api/me/tools/${configId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled }),
            });
            if (res.ok) {
              const data = (await res.json()) as { tool: MaskedMcpToolConfig };
              setTools((prev) => prev.map((t) => (t.configId === configId ? data.tool : t)));
            }
          }}
          onDelete={async (configId) => {
            await fetch(`/api/me/tools/${configId}`, { method: 'DELETE' });
            setTools((prev) => prev.filter((t) => t.configId !== configId));
          }}
        />
      </main>
    </div>
  );
}
