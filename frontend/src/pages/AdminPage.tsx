import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, type AuthUser } from '../auth/AuthContext';
import { Header } from '../components/Header';

interface TeamSummary {
  teamId: string;
  name: string;
  ownerUserId: string | null;
}

export function AdminPage() {
  const { globalRole } = useAuth();
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamOwnerId, setNewTeamOwnerId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [uRes, tRes] = await Promise.all([
        fetch('/api/admin/users'),
        fetch('/api/admin/teams'),
      ]);
      if (!uRes.ok || !tRes.ok) {
        setError('Admin privileges are required to view this page.');
        return;
      }
      const uJson = (await uRes.json()) as { users: AuthUser[] };
      const tJson = (await tRes.json()) as { teams: TeamSummary[] };
      setUsers(uJson.users ?? []);
      setTeams(tJson.teams ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load admin data');
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTeamName.trim()) return;
    setError(null);
    const res = await fetch('/api/admin/teams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newTeamName.trim(),
        ...(newTeamOwnerId ? { ownerUserId: newTeamOwnerId } : {}),
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      setError(body.error?.message ?? 'Failed to create team');
      return;
    }
    setNewTeamName('');
    setNewTeamOwnerId('');
    await loadData();
  };

  const handleRoleChange = async (userId: string, role: 'admin' | 'owner' | 'member') => {
    setError(null);
    const res = await fetch(`/api/admin/users/${userId}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ globalRole: role }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      setError(body.error?.message ?? 'Failed to update role');
      return;
    }
    await loadData();
  };

  const handleStatusToggle = async (userId: string, isActive: boolean) => {
    setError(null);
    const res = await fetch(`/api/admin/users/${userId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      setError(body.error?.message ?? 'Failed to update user status');
      return;
    }
    await loadData();
  };

  const handleAssignOwner = async (teamId: string, ownerUserId: string | null) => {
    setError(null);
    const res = await fetch(`/api/admin/teams/${teamId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerUserId }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      setError(body.error?.message ?? 'Failed to assign team owner');
      return;
    }
    await loadData();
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
          <h1 className="font-ui-display text-2xl font-semibold">Platform Administration</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Role: {globalRole} • Manage teams, team owners, and user access
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
            {error}
          </div>
        )}

        <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
          <h2 className="font-ui-display text-base font-semibold">Teams &amp; Owners</h2>
          <form onSubmit={(e) => void handleCreateTeam(e)} className="mt-4 flex flex-wrap gap-3">
            <input
              type="text"
              value={newTeamName}
              onChange={(e) => setNewTeamName(e.target.value)}
              placeholder="New team name"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs dark:border-white/15 dark:bg-slate-900"
            />
            <select
              value={newTeamOwnerId}
              onChange={(e) => setNewTeamOwnerId(e.target.value)}
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs dark:border-white/15 dark:bg-slate-900"
            >
              <option value="">Assign owner later</option>
              {users.map((u) => (
                <option key={u.userId} value={u.userId}>
                  {u.displayName} ({u.email})
                </option>
              ))}
            </select>
            <button
              type="submit"
              className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white dark:bg-slate-100 dark:text-slate-950"
            >
              Create Team
            </button>
          </form>

          <ul className="mt-4 space-y-2">
            {teams.map((team) => (
              <li
                key={team.teamId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 dark:border-white/10"
              >
                <span className="text-xs font-semibold">{team.name}</span>
                <select
                  aria-label={`Owner for ${team.name}`}
                  value={team.ownerUserId ?? ''}
                  onChange={(e) =>
                    void handleAssignOwner(team.teamId, e.target.value || null)
                  }
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-white/15 dark:bg-slate-900"
                >
                  <option value="">Unassigned</option>
                  {users.map((u) => (
                    <option key={u.userId} value={u.userId}>
                      {u.displayName} ({u.email})
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </section>

        <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
          <h2 className="font-ui-display text-base font-semibold">Users</h2>
          <ul className="mt-4 space-y-2">
            {users.map((u) => (
              <li
                key={u.userId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 dark:border-white/10"
              >
                <div>
                  <p className="text-xs font-semibold">{u.displayName}</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">{u.email}</p>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Role for ${u.email}`}
                    value={u.globalRole}
                    onChange={(e) =>
                      void handleRoleChange(
                        u.userId,
                        e.target.value as 'admin' | 'owner' | 'member',
                      )
                    }
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs dark:border-white/15 dark:bg-slate-900"
                  >
                    <option value="member">member</option>
                    <option value="owner">owner</option>
                    <option value="admin">admin</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => void handleStatusToggle(u.userId, !u.isActive)}
                    className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs dark:border-white/15"
                  >
                    {u.isActive ? 'Deactivate' : 'Activate'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </main>
    </div>
  );
}
