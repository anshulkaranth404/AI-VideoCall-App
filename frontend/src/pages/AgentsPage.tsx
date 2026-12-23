import { useCallback, useEffect, useState } from 'react';
import { Bot, Plus, Save, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  useAuth,
  type BuiltInToolId,
  type MaskedMcpToolConfig,
} from '../auth/AuthContext';
import { Header } from '../components/Header';

type AgentScope = 'personal' | 'team';
type AgentVoice = 'default' | 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Aoede';

interface AgentConfigRecord {
  agentId: string;
  scope: AgentScope;
  ownerId: string;
  name: string;
  customPrompt: string;
  voice: AgentVoice;
  enabledBuiltInTools: BuiltInToolId[];
  enabledServerMcpIds: string[];
  enabledToolConfigIds: string[];
  createdAt: number;
  updatedAt: number;
}

interface CatalogResponse {
  builtInTools: Array<{ id: BuiltInToolId; name: string; description: string }>;
  serverMcps: Array<{ id: string; name: string; connected: boolean; toolCount: number }>;
  voices: AgentVoice[];
}

interface AdminTeamOption {
  teamId: string;
  name: string;
}

interface DraftAgentForm {
  agentId: string | null;
  name: string;
  customPrompt: string;
  voice: AgentVoice;
  enabledBuiltInTools: BuiltInToolId[];
  enabledServerMcpIds: string[];
  enabledToolConfigIds: string[];
}

function emptyDraft(): DraftAgentForm {
  return {
    agentId: null,
    name: '',
    customPrompt: '',
    voice: 'default',
    enabledBuiltInTools: ['generate_card', 'summarize_transcript'],
    enabledServerMcpIds: [],
    enabledToolConfigIds: [],
  };
}

function draftFromRecord(rec: AgentConfigRecord): DraftAgentForm {
  return {
    agentId: rec.agentId,
    name: rec.name,
    customPrompt: rec.customPrompt,
    voice: rec.voice,
    enabledBuiltInTools: [...rec.enabledBuiltInTools],
    enabledServerMcpIds: [...rec.enabledServerMcpIds],
    enabledToolConfigIds: [...rec.enabledToolConfigIds],
  };
}

export function AgentsPage() {
  const { user, globalRole, team } = useAuth();
  const isAdmin = globalRole === 'admin';

  const [scope, setScope] = useState<AgentScope>('personal');
  const [adminTeams, setAdminTeams] = useState<AdminTeamOption[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(
    user?.teamId ?? team?.teamId ?? null,
  );

  const [catalog, setCatalog] = useState<CatalogResponse>({
    builtInTools: [],
    serverMcps: [],
    voices: ['default', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'],
  });
  const [agents, setAgents] = useState<AgentConfigRecord[]>([]);
  const [tools, setTools] = useState<MaskedMcpToolConfig[]>([]);
  const [canEditTeam, setCanEditTeam] = useState(false);
  const [draft, setDraft] = useState<DraftAgentForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpAuthHeader, setMcpAuthHeader] = useState('');
  const [mcpHint, setMcpHint] = useState('');
  const [addingMcp, setAddingMcp] = useState(false);

  const activeTeamId = scope === 'team' ? (selectedTeamId ?? user?.teamId ?? team?.teamId ?? null) : null;
  const isReadOnly = scope === 'team' && !canEditTeam;

  useEffect(() => {
    const fallbackTeamId = user?.teamId ?? team?.teamId ?? null;
    if (fallbackTeamId && !selectedTeamId) {
      setSelectedTeamId(fallbackTeamId);
    }
  }, [user?.teamId, team?.teamId, selectedTeamId]);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/admin/teams');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { teams?: AdminTeamOption[] };
        const list = data.teams ?? [];
        if (cancelled) return;
        setAdminTeams(list);
        setSelectedTeamId((prev) => prev ?? list[0]?.teamId ?? null);
      } catch {
        // ignore admin team list errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const loadScopeData = useCallback(
    async (preferredAgentId?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const catRes = await fetch('/api/agents/catalog');
        if (catRes.ok) {
          const catJson = (await catRes.json()) as CatalogResponse;
          setCatalog(catJson);
        }

        if (scope === 'personal') {
          const [agentsRes, toolsRes] = await Promise.all([
            fetch('/api/me/agents'),
            fetch('/api/me/tools'),
          ]);
          if (!agentsRes.ok || !toolsRes.ok) {
            setError('Please sign in to manage your personal agents.');
            setAgents([]);
            setTools([]);
            setDraft(null);
            return;
          }
          const agentsJson = (await agentsRes.json()) as { agents: AgentConfigRecord[] };
          const toolsJson = (await toolsRes.json()) as { tools: MaskedMcpToolConfig[] };
          const list = agentsJson.agents ?? [];
          setAgents(list);
          setTools(toolsJson.tools ?? []);
          const target =
            (preferredAgentId ? list.find((a) => a.agentId === preferredAgentId) : undefined) ??
            list[0];
          setDraft(target ? draftFromRecord(target) : null);
          return;
        }

        if (!activeTeamId) {
          setAgents([]);
          setTools([]);
          setCanEditTeam(false);
          setDraft(null);
          return;
        }

        const agentsRes = await fetch(`/api/teams/${activeTeamId}/agents`);
        if (!agentsRes.ok) {
          setError('Unable to load team agents.');
          setAgents([]);
          setTools([]);
          setCanEditTeam(false);
          setDraft(null);
          return;
        }
        const agentsJson = (await agentsRes.json()) as {
          agents: AgentConfigRecord[];
          canEdit: boolean;
        };
        const editable = Boolean(agentsJson.canEdit);
        setCanEditTeam(editable);

        let teamTools: MaskedMcpToolConfig[] = [];
        const toolsRes = await fetch(`/api/teams/${activeTeamId}/tools`).catch(() => null);
        if (toolsRes && toolsRes.ok) {
          const toolsJson = (await toolsRes.json()) as { tools: MaskedMcpToolConfig[] };
          teamTools = toolsJson.tools ?? [];
        }

        const list = agentsJson.agents ?? [];
        setAgents(list);
        setTools(teamTools);
        const target =
          (preferredAgentId ? list.find((a) => a.agentId === preferredAgentId) : undefined) ??
          list[0];
        setDraft(target ? draftFromRecord(target) : null);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load agents');
      } finally {
        setLoading(false);
      }
    },
    [scope, activeTeamId],
  );

  useEffect(() => {
    setShowAddMcp(false);
    setStatusMessage(null);
    void loadScopeData();
  }, [loadScopeData]);

  const handleSelectAgent = (rec: AgentConfigRecord) => {
    setError(null);
    setStatusMessage(null);
    setDraft(draftFromRecord(rec));
  };

  const handleNewAgent = () => {
    setError(null);
    setStatusMessage(null);
    setDraft(emptyDraft());
  };

  const handleSaveAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || isReadOnly) return;
    if (!draft.name.trim()) {
      setError('Name / Designation is required.');
      return;
    }

    setSaving(true);
    setError(null);
    setStatusMessage(null);
    try {
      const validToolIds = new Set(tools.map((t) => t.configId));
      const payload = {
        name: draft.name.trim(),
        customPrompt: draft.customPrompt,
        voice: draft.voice,
        enabledBuiltInTools: draft.enabledBuiltInTools,
        enabledServerMcpIds: draft.enabledServerMcpIds,
        enabledToolConfigIds: draft.enabledToolConfigIds.filter((id) =>
          validToolIds.size > 0 ? validToolIds.has(id) : true,
        ),
      };

      const baseUrl =
        scope === 'personal' ? '/api/me/agents' : `/api/teams/${activeTeamId}/agents`;
      const isCreate = !draft.agentId;
      const res = await fetch(isCreate ? baseUrl : `${baseUrl}/${draft.agentId}`, {
        method: isCreate ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? 'Failed to save agent');
      }
      const data = (await res.json()) as { agent: AgentConfigRecord };
      await loadScopeData(data.agent.agentId);
      setStatusMessage(`Saved "${data.agent.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save agent');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAgent = async () => {
    if (!draft?.agentId || isReadOnly) return;
    setSaving(true);
    setError(null);
    setStatusMessage(null);
    try {
      const baseUrl =
        scope === 'personal' ? '/api/me/agents' : `/api/teams/${activeTeamId}/agents`;
      const res = await fetch(`${baseUrl}/${draft.agentId}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? 'Failed to delete agent');
      }
      await loadScopeData();
      setStatusMessage('Agent deleted.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete agent');
    } finally {
      setSaving(false);
    }
  };

  const handleAddMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly || !mcpName.trim() || !mcpUrl.trim()) return;
    if (scope === 'team' && !activeTeamId) return;

    setAddingMcp(true);
    setError(null);
    try {
      const toolsEndpoint =
        scope === 'personal' ? '/api/me/tools' : `/api/teams/${activeTeamId}/tools`;
      const res = await fetch(toolsEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: mcpName.trim(),
          url: mcpUrl.trim(),
          ...(mcpAuthHeader.trim() ? { headers: { Authorization: mcpAuthHeader.trim() } } : {}),
          ...(mcpHint.trim() ? { instructionsHint: mcpHint.trim() } : {}),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? 'Failed to add MCP server');
      }
      const data = (await res.json()) as { tool: MaskedMcpToolConfig };
      setTools((prev) => [...prev, data.tool]);
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              enabledToolConfigIds: prev.enabledToolConfigIds.includes(data.tool.configId)
                ? prev.enabledToolConfigIds
                : [...prev.enabledToolConfigIds, data.tool.configId],
            }
          : prev,
      );
      setMcpName('');
      setMcpUrl('');
      setMcpAuthHeader('');
      setMcpHint('');
      setShowAddMcp(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to add MCP server');
    } finally {
      setAddingMcp(false);
    }
  };

  const toggleBuiltIn = (id: BuiltInToolId, checked: boolean) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = checked
        ? Array.from(new Set([...prev.enabledBuiltInTools, id]))
        : prev.enabledBuiltInTools.filter((item) => item !== id);
      return { ...prev, enabledBuiltInTools: next };
    });
  };

  const toggleServerMcp = (id: string, checked: boolean) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = checked
        ? Array.from(new Set([...prev.enabledServerMcpIds, id]))
        : prev.enabledServerMcpIds.filter((item) => item !== id);
      return { ...prev, enabledServerMcpIds: next };
    });
  };

  const toggleRemoteMcp = (id: string, checked: boolean) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = checked
        ? Array.from(new Set([...prev.enabledToolConfigIds, id]))
        : prev.enabledToolConfigIds.filter((item) => item !== id);
      return { ...prev, enabledToolConfigIds: next };
    });
  };

  return (
    <div className="font-ui-body min-h-screen bg-[#FAFAF9] text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100">
      <Header
        rightSlot={
          <Link
            to="/"
            className="text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
          >
            Home
          </Link>
        }
      />

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="font-ui-display text-2xl font-semibold">Agents</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Configure AI agents with custom names/designations, prompts, voices, and scoped tools.
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Agent scope"
            className="inline-flex rounded-xl border border-slate-200 bg-white p-1 dark:border-white/10 dark:bg-[#111827]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'personal'}
              onClick={() => setScope('personal')}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${
                scope === 'personal'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
              }`}
            >
              Personal
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'team'}
              onClick={() => setScope('team')}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${
                scope === 'team'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
              }`}
            >
              Team
            </button>
          </div>
        </div>

        {scope === 'team' && isAdmin && adminTeams.length > 0 && (
          <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs dark:border-white/10 dark:bg-[#111827]">
            <label htmlFor="admin-team-select" className="font-medium text-slate-700 dark:text-slate-200">
              Team:
            </label>
            <select
              id="admin-team-select"
              value={selectedTeamId ?? ''}
              onChange={(e) => setSelectedTeamId(e.target.value || null)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-white/15 dark:bg-slate-900"
            >
              {adminTeams.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
          >
            {error}
          </div>
        )}

        {statusMessage && (
          <div className="rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-xs text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
            {statusMessage}
          </div>
        )}

        {scope === 'team' && !activeTeamId ? (
          <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-8 text-center shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
            <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              No team assigned
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              You are not currently assigned to a team. Ask an administrator or team owner to add you.
            </p>
          </section>
        ) : (
          <div className="grid gap-6 md:grid-cols-[240px_1fr]">
            <aside className="space-y-2 rounded-2xl border border-slate-200/90 bg-white/95 p-4 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
              <div className="flex items-center justify-between pb-2">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {scope === 'personal' ? 'Personal Agents' : 'Team Agents'}
                </h2>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={handleNewAgent}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950"
                  >
                    <Plus className="h-3 w-3" />
                    + New Agent
                  </button>
                )}
              </div>

              {loading ? (
                <p className="py-4 text-xs text-slate-400">Loading agents...</p>
              ) : agents.length === 0 && !draft ? (
                <p className="py-4 text-xs text-slate-500 dark:text-slate-400">
                  No agents configured yet.
                </p>
              ) : (
                <ul className="space-y-1">
                  {agents.map((rec) => {
                    const selected = draft?.agentId === rec.agentId;
                    return (
                      <li key={rec.agentId}>
                        <button
                          type="button"
                          onClick={() => handleSelectAgent(rec)}
                          className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs font-medium transition ${
                            selected
                              ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                              : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/10'
                          }`}
                        >
                          <Bot className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{rec.name}</span>
                        </button>
                      </li>
                    );
                  })}
                  {draft && draft.agentId === null && (
                    <li>
                      <div className="flex items-center gap-2 rounded-xl bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        <Bot className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{draft.name.trim() || 'New Agent'}</span>
                      </div>
                    </li>
                  )}
                </ul>
              )}
            </aside>

            <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
              {isReadOnly && (
                <div className="mb-4 rounded-xl border border-amber-300/70 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-400/30 dark:bg-amber-500/10 dark:text-amber-200">
                  Team agents are read-only for members. Contact your team owner to modify them.
                </div>
              )}

              {!draft ? (
                <div className="py-12 text-center">
                  <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                    Select an agent from the sidebar{!isReadOnly ? ' or create a new one' : ''}.
                  </p>
                  {!isReadOnly && (
                    <button
                      type="button"
                      onClick={handleNewAgent}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Create First Agent
                    </button>
                  )}
                </div>
              ) : (
                <form onSubmit={(e) => void handleSaveAgent(e)} className="space-y-5">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="agent-name-input"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
                      >
                        Name / Designation
                      </label>
                      <input
                        id="agent-name-input"
                        type="text"
                        disabled={isReadOnly}
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        placeholder="e.g. Lydia or Audit Agent"
                        maxLength={80}
                        className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 disabled:opacity-60 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="agent-voice-select"
                        className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
                      >
                        Voice
                      </label>
                      <select
                        id="agent-voice-select"
                        disabled={isReadOnly}
                        value={draft.voice}
                        onChange={(e) =>
                          setDraft({ ...draft, voice: e.target.value as AgentVoice })
                        }
                        className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 disabled:opacity-60 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
                      >
                        {catalog.voices.map((v) => (
                          <option key={v} value={v}>
                            {v === 'default' ? 'Default' : v}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="agent-prompt-input"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
                    >
                      Custom Prompt
                    </label>
                    <textarea
                      id="agent-prompt-input"
                      rows={5}
                      disabled={isReadOnly}
                      value={draft.customPrompt}
                      onChange={(e) => setDraft({ ...draft, customPrompt: e.target.value })}
                      placeholder="Describe this agent's role, tone, evaluation criteria, or focus areas..."
                      maxLength={8000}
                      className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 disabled:opacity-60 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <div className="space-y-4 rounded-xl border border-slate-200 p-4 dark:border-white/10">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                        Tools &amp; MCPs
                      </h3>
                      {!isReadOnly && (
                        <button
                          type="button"
                          onClick={() => setShowAddMcp((prev) => !prev)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-white/15 dark:text-slate-200 dark:hover:bg-white/10"
                        >
                          <Plus className="h-3 w-3" />
                          + Add MCP
                        </button>
                      )}
                    </div>

                    {showAddMcp && !isReadOnly && (
                      <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-white/10 dark:bg-slate-900/60">
                        <div className="grid gap-2 sm:grid-cols-2">
                          <input
                            type="text"
                            value={mcpName}
                            onChange={(e) => setMcpName(e.target.value)}
                            placeholder="MCP name"
                            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-white/15 dark:bg-slate-900"
                          />
                          <input
                            type="url"
                            value={mcpUrl}
                            onChange={(e) => setMcpUrl(e.target.value)}
                            placeholder="https://..."
                            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-white/15 dark:bg-slate-900"
                          />
                          <input
                            type="password"
                            value={mcpAuthHeader}
                            onChange={(e) => setMcpAuthHeader(e.target.value)}
                            placeholder="Authorization header (optional)"
                            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-white/15 dark:bg-slate-900"
                          />
                          <input
                            type="text"
                            value={mcpHint}
                            onChange={(e) => setMcpHint(e.target.value)}
                            placeholder="Instructions hint (optional)"
                            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-white/15 dark:bg-slate-900"
                          />
                        </div>
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setShowAddMcp(false)}
                            className="rounded-lg border border-slate-300 px-3 py-1 text-xs font-medium text-slate-600 dark:border-white/15 dark:text-slate-300"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={addingMcp}
                            onClick={(e) => void handleAddMcp(e)}
                            className="rounded-lg bg-slate-900 px-3 py-1 text-xs font-semibold text-white disabled:opacity-50 dark:bg-slate-100 dark:text-slate-950"
                          >
                            Add MCP
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="space-y-3 text-xs">
                      <div>
                        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          Built-in Tools
                        </p>
                        <div className="flex flex-wrap gap-3">
                          {catalog.builtInTools.map((tool) => (
                            <label key={tool.id} className="inline-flex items-center gap-2">
                              <input
                                type="checkbox"
                                disabled={isReadOnly}
                                checked={draft.enabledBuiltInTools.includes(tool.id)}
                                onChange={(e) => toggleBuiltIn(tool.id, e.target.checked)}
                              />
                              <span>{tool.name}</span>
                            </label>
                          ))}
                        </div>
                      </div>

                      {catalog.serverMcps.length > 0 && (
                        <div>
                          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                            Server MCPs
                          </p>
                          <div className="flex flex-wrap gap-3">
                            {catalog.serverMcps.map((mcp) => (
                              <label key={mcp.id} className="inline-flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  disabled={isReadOnly}
                                  checked={draft.enabledServerMcpIds.includes(mcp.id)}
                                  onChange={(e) => toggleServerMcp(mcp.id, e.target.checked)}
                                />
                                <span>{mcp.name}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}

                      <div>
                        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          {scope === 'personal' ? 'Personal Remote MCPs' : 'Team Remote MCPs'}
                        </p>
                        {tools.length === 0 ? (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            No remote MCP servers configured for this scope yet.
                          </p>
                        ) : (
                          <div className="flex flex-wrap gap-3">
                            {tools.map((mcp) => (
                              <label key={mcp.configId} className="inline-flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  disabled={isReadOnly}
                                  checked={draft.enabledToolConfigIds.includes(mcp.configId)}
                                  onChange={(e) => toggleRemoteMcp(mcp.configId, e.target.checked)}
                                />
                                <span>{mcp.name}</span>
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {!isReadOnly && (
                    <div className="flex items-center justify-between pt-2">
                      {draft.agentId ? (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleDeleteAgent()}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-rose-300 px-3.5 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-500/30 dark:text-rose-300 dark:hover:bg-rose-500/10"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete Agent
                        </button>
                      ) : (
                        <span />
                      )}

                      <button
                        type="submit"
                        disabled={saving}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                      >
                        <Save className="h-3.5 w-3.5" />
                        {saving ? 'Saving...' : 'Save Agent'}
                      </button>
                    </div>
                  )}
                </form>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
