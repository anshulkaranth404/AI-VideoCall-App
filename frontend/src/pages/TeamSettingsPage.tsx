import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  useAuth,
  type MaskedMcpToolConfig,
  type MeetingDefaults,
} from '../auth/AuthContext';
import { Header } from '../components/Header';
import { McpToolsManager } from '../components/McpToolsManager';
import { MeetingDefaultsForm } from '../components/MeetingDefaultsForm';

interface TeamMember {
  memberId: string;
  teamId: string;
  teamName: string;
  name: string;
  number: string;
  email: string;
  userId: string | null;
}

const DEFAULT_SETTINGS: MeetingDefaults = {
  enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
  aiBargeInEnabled: false,
  aiStandbyOnJoin: false,
  allowParticipantScreenShare: true,
  allowParticipantAiControl: true,
  defaultJoinRole: 'participant',
  locked: false,
};

export function TeamSettingsPage() {
  const { user, team } = useAuth();
  const teamId = user?.teamId ?? team?.teamId ?? null;
  const [teamName, setTeamName] = useState(team?.name ?? 'Team');
  const [settings, setSettings] = useState<MeetingDefaults>(DEFAULT_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [tools, setTools] = useState<MaskedMcpToolConfig[]>([]);
  const [memberName, setMemberName] = useState('');
  const [memberNumber, setMemberNumber] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!teamId) return;
    try {
      const [teamRes, memRes, toolsRes] = await Promise.all([
        fetch(`/api/teams/${teamId}`),
        fetch(`/api/teams/${teamId}/members`),
        fetch(`/api/teams/${teamId}/tools`),
      ]);
      if (!teamRes.ok || !memRes.ok || !toolsRes.ok) {
        setError('Team owner access is required.');
        return;
      }
      const teamJson = (await teamRes.json()) as { team: { name: string; settings: MeetingDefaults } };
      const memJson = (await memRes.json()) as { members: TeamMember[] };
      const toolsJson = (await toolsRes.json()) as { tools: MaskedMcpToolConfig[] };
      setTeamName(teamJson.team.name);
      setSettings(teamJson.team.settings);
      setMembers(memJson.members ?? []);
      setTools(toolsJson.tools ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load team configuration');
    }
  }, [teamId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamId || !memberName.trim() || !memberNumber.trim() || !memberEmail.trim()) return;
    setError(null);
    const res = await fetch(`/api/teams/${teamId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: memberName.trim(),
        number: memberNumber.trim(),
        email: memberEmail.trim(),
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      setError(body.error?.message ?? 'Unable to add team member');
      return;
    }
    const data = (await res.json()) as { member: TeamMember };
    setMembers((prev) => [...prev, data.member]);
    setMemberName('');
    setMemberNumber('');
    setMemberEmail('');
  };

  const handleDeleteMember = async (memberId: string) => {
    if (!teamId) return;
    await fetch(`/api/teams/${teamId}/members/${memberId}`, { method: 'DELETE' });
    setMembers((prev) => prev.filter((m) => m.memberId !== memberId));
  };

  const handleSaveSettings = async () => {
    if (!teamId) return;
    setSavingSettings(true);
    setError(null);
    try {
      const res = await fetch(`/api/teams/${teamId}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      if (!res.ok) throw new Error('Failed to save team settings');
      const data = (await res.json()) as { settings: MeetingDefaults };
      setSettings(data.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save settings');
    } finally {
      setSavingSettings(false);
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
          <h1 className="font-ui-display text-2xl font-semibold">{teamName} — Team Control</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Team MCP tools and defaults apply exclusively to Team Meetings and are never exposed to personal meetings.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
            {error}
          </div>
        )}

        <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
          <h2 className="font-ui-display text-base font-semibold">Team Members</h2>
          <form onSubmit={(e) => void handleAddMember(e)} className="mt-4 grid gap-3 sm:grid-cols-4">
            <input
              type="text"
              value={memberName}
              onChange={(e) => setMemberName(e.target.value)}
              placeholder="Member name"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs dark:border-white/15 dark:bg-slate-900"
            />
            <input
              type="text"
              value={memberNumber}
              onChange={(e) => setMemberNumber(e.target.value)}
              placeholder="Phone number"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs dark:border-white/15 dark:bg-slate-900"
            />
            <input
              type="email"
              value={memberEmail}
              onChange={(e) => setMemberEmail(e.target.value)}
              placeholder="Member email"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs dark:border-white/15 dark:bg-slate-900"
            />
            <button
              type="submit"
              className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white dark:bg-slate-100 dark:text-slate-950"
            >
              Add Member
            </button>
          </form>

          <ul className="mt-4 space-y-2">
            {members.map((m) => (
              <li
                key={m.memberId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 dark:border-white/10"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold">
                    {m.name} <span className="font-normal text-slate-500">({m.teamName})</span>
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    <span>{m.email}</span> • <span>{m.number}</span>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDeleteMember(m.memberId)}
                  className="rounded-lg border border-rose-300 px-2.5 py-1 text-xs text-rose-700 dark:border-rose-500/30 dark:text-rose-300"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </section>

        <MeetingDefaultsForm
          title="Team Meeting Defaults"
          settings={settings}
          saving={savingSettings}
          onChange={setSettings}
          onSave={handleSaveSettings}
        />

        <McpToolsManager
          title="Team Remote MCP Servers"
          submitLabel="Add Team MCP"
          tools={tools}
          onCreate={async (input) => {
            if (!teamId) return;
            const res = await fetch(`/api/teams/${teamId}/tools`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(input),
            });
            if (!res.ok) {
              const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
              throw new Error(body.error?.message ?? 'Failed to add team MCP');
            }
            const data = (await res.json()) as { tool: MaskedMcpToolConfig };
            setTools((prev) => [...prev, data.tool]);
          }}
          onToggleEnabled={async (configId, enabled) => {
            if (!teamId) return;
            const res = await fetch(`/api/teams/${teamId}/tools/${configId}`, {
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
            if (!teamId) return;
            await fetch(`/api/teams/${teamId}/tools/${configId}`, { method: 'DELETE' });
            setTools((prev) => prev.filter((t) => t.configId !== configId));
          }}
        />
      </main>
    </div>
  );
}
