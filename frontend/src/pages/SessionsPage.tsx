import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Layers,
  Loader2,
  MessageSquareText,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { Header } from '../components/Header';
import { MarkdownContent } from '../components/MarkdownContent';
import { copySessionMarkdown, downloadSessionMarkdown } from '../utils/sessionMarkdown';
import type { CallSession, CallSessionSummary } from '../webrtc/signaling';

interface SessionsPageProps {
  pollIntervalMs?: number;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function SessionsPage({ pollIntervalMs = 2000 }: SessionsPageProps) {
  const { openAuthModal } = useAuth();
  const [sessions, setSessions] = useState<CallSessionSummary[]>([]);
  const [authRequired, setAuthRequired] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedSession, setSelectedSession] = useState<CallSession | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [roomFilter, setRoomFilter] = useState<string>('all');

  const roomOptions = useMemo(
    () => Array.from(new Set(sessions.map((s) => s.roomId).filter(Boolean))).sort(),
    [sessions],
  );

  const filteredSessions = useMemo(
    () => (roomFilter === 'all' ? sessions : sessions.filter((s) => s.roomId === roomFilter)),
    [sessions, roomFilter],
  );

  const loadList = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions');
      if (res.status === 401) {
        setAuthRequired(true);
        setError('Sign in to view your accessible meeting sessions.');
        setSessions([]);
        return;
      }
      setAuthRequired(false);
      if (!res.ok) throw new Error('Unable to load past sessions');
      const data = (await res.json()) as { sessions: CallSessionSummary[] };
      const list = data.sessions ?? [];
      setSessions(list);
      setSelectedId((prev) => {
        if (prev && list.some((s) => s.sessionId === prev)) return prev;
        return list[0]?.sessionId ?? null;
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load sessions');
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadDetail = useCallback(async (sessionId: string) => {
    setLoadingDetail(true);
    try {
      const res = await fetch(`/api/sessions/${sessionId}`);
      if (!res.ok) throw new Error('Unable to load session details');
      const data = (await res.json()) as { session: CallSession };
      setSelectedSession(data.session);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load session');
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (filteredSessions.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !filteredSessions.some((s) => s.sessionId === selectedId)) {
      setSelectedId(filteredSessions[0].sessionId);
    }
  }, [filteredSessions, selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setSelectedSession(null);
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const hasFinalizing =
    sessions.some((s) => s.status === 'finalizing') || selectedSession?.status === 'finalizing';

  useEffect(() => {
    if (!hasFinalizing) return;
    const timer = setInterval(() => {
      void loadList();
      if (selectedId) {
        void loadDetail(selectedId);
      }
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [hasFinalizing, pollIntervalMs, selectedId, loadList, loadDetail]);

  const handleDelete = async (sessionId: string) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}`, { method: 'DELETE' });
      if (!res.ok) {
        throw new Error('Cannot delete session');
      }
      setSessions((prev) => {
        const next = prev.filter((s) => s.sessionId !== sessionId);
        if (selectedId === sessionId) {
          setSelectedId(next[0]?.sessionId ?? null);
          setSelectedSession(null);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleCopy = async () => {
    if (!selectedSession) return;
    const ok = await copySessionMarkdown(selectedSession).catch(() => false);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div
      data-testid="sessions-page"
      data-typography="professional"
      className="font-ui-body min-h-screen bg-[#FAFAF9] text-slate-900 flex flex-col transition-colors duration-300 dark:bg-[#0B0F17] dark:text-slate-100"
    >
      <Header
        rightSlot={
          <div className="flex items-center gap-3">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Overview
            </Link>
            <Link
              to="/"
              className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
            >
              New Meeting
            </Link>
          </div>
        }
      />

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-6 py-8">
        <div>
          <h1 className="font-ui-display text-2xl font-semibold text-slate-900 dark:text-white">
            Past Sessions
          </h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Review recorded call sessions and shared artifact cards.
          </p>
        </div>

        {error && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-50 px-4 py-2.5 text-xs text-rose-700 dark:border-rose-400/30 dark:bg-rose-500/10 dark:text-rose-200">
            <span>{error}</span>
            {authRequired && (
              <button
                type="button"
                onClick={() => openAuthModal('login')}
                className="rounded-lg bg-slate-900 px-3 py-1 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950"
              >
                Sign in to view sessions
              </button>
            )}
          </div>
        )}

        <div className="grid flex-1 gap-6 lg:grid-cols-12 items-start">
          <section className="lg:col-span-4 rounded-2xl border border-slate-200/90 bg-white/95 p-3 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85 dark:shadow-none">
            {roomOptions.length > 0 && (
              <div className="mb-3 flex items-center justify-between gap-2 px-1">
                <label
                  htmlFor="sessions-room-filter"
                  className="text-[11px] font-medium text-slate-500 dark:text-slate-400"
                >
                  Filter by room
                </label>
                <select
                  id="sessions-room-filter"
                  aria-label="Filter by room"
                  value={roomFilter}
                  onChange={(e) => setRoomFilter(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 outline-none dark:border-white/10 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="all">All rooms</option>
                  {roomOptions.map((rid) => (
                    <option key={rid} value={rid}>
                      {rid}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {loadingList ? (
              <div className="flex items-center justify-center py-10 text-xs text-slate-500">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Loading sessions...
              </div>
            ) : filteredSessions.length === 0 ? (
              <p className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                No recorded sessions yet. Start a meeting to begin capturing session artifacts.
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {filteredSessions.map((item) => {
                  const isSelected = item.sessionId === selectedId;
                  return (
                    <li key={item.sessionId}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(item.sessionId)}
                        className={`w-full rounded-xl border p-3 text-left transition ${
                          isSelected
                            ? 'border-slate-900/25 bg-slate-100/90 dark:border-white/25 dark:bg-slate-800/80'
                            : 'border-slate-200/70 bg-slate-50/60 hover:bg-slate-100/70 dark:border-white/[0.06] dark:bg-slate-900/50 dark:hover:bg-slate-800/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-900 dark:text-white">
                            {formatDateTime(item.startedAt)}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              item.status === 'finalizing'
                                ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200'
                                : item.status === 'active'
                                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-200'
                                  : 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300'
                            }`}
                          >
                            {item.status === 'finalizing'
                              ? 'Finalizing...'
                              : item.status === 'active'
                                ? 'Active'
                                : 'Ended'}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <p className="truncate text-[11px] text-slate-600 dark:text-slate-400">
                            {item.participants.length > 0
                              ? item.participants.join(', ')
                              : 'No participants listed'}
                          </p>
                          <span className="shrink-0 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:border-white/10 dark:bg-slate-800 dark:text-slate-300">
                            {item.roomId}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="lg:col-span-8 rounded-2xl border border-slate-200/90 bg-white/95 p-5 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85 dark:shadow-none">
            {!selectedSession ? (
              <div className="py-16 text-center text-xs text-slate-500 dark:text-slate-400">
                {loadingDetail ? 'Loading session details...' : 'Select a session to inspect its details.'}
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 pb-4 dark:border-white/[0.08]">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-ui-display text-lg font-semibold text-slate-900 dark:text-white">
                        {formatDateTime(selectedSession.startedAt)}
                      </h2>
                      <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:border-white/10 dark:bg-slate-800 dark:text-slate-300">
                        Room: {selectedSession.roomId}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      Participants: {selectedSession.participants.join(', ') || 'None'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-white/10 dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                      {copied ? 'Copied' : 'Copy Markdown'}
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadSessionMarkdown(selectedSession)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-white/10 dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download .md
                    </button>
                    {selectedSession.status === 'ended' && (
                      <button
                        type="button"
                        onClick={() => void handleDelete(selectedSession.sessionId)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-500/10"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 border-b border-slate-200/80 pb-2 text-xs font-medium text-slate-900 dark:border-white/[0.08] dark:text-white">
                  <Layers className="h-3.5 w-3.5" />
                  <span>Workspace ({selectedSession.artifacts.length})</span>
                </div>

                <div className="flex flex-col gap-3 text-xs">
                  {selectedSession.artifacts.length === 0 ? (
                    <p className="py-6 text-slate-500 dark:text-slate-400">
                      No shared workspace items were recorded in this session.
                    </p>
                  ) : (
                    selectedSession.artifacts.map((art) => {
                      const isGeneratedCard =
                        art.sourceTool === 'generate_card' || art.kind === 'card';
                      return (
                      <div
                        key={art.id}
                        className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-white/[0.07] dark:bg-slate-900/60"
                      >
                        {!isGeneratedCard && art.kind && (
                          <span className="text-[10px] font-semibold uppercase text-slate-500">
                            {art.kind}
                          </span>
                        )}
                        <h3 className="mt-0.5 font-ui-display text-sm font-semibold text-slate-900 dark:text-white">
                          {art.title}
                        </h3>
                        {art.summary && (
                          <p className="mt-1.5 text-slate-700 dark:text-slate-300">{art.summary}</p>
                        )}
                        {art.bodyMarkdown && (
                          <div className="mt-2">
                            <MarkdownContent markdown={art.bodyMarkdown} />
                          </div>
                        )}
                      </div>
                      );
                    })
                  )}
                </div>

                <div className="flex items-center gap-2 border-b border-slate-200/80 pb-2 text-xs font-medium text-slate-900 dark:border-white/[0.08] dark:text-white">
                  <MessageSquareText className="h-3.5 w-3.5" />
                  <span>Transcript ({(selectedSession.transcript ?? []).length})</span>
                </div>

                <div className="flex flex-col gap-2.5 text-xs">
                  {(selectedSession.transcript ?? []).length === 0 ? (
                    <p className="py-6 text-slate-500 dark:text-slate-400">
                      No transcript was recorded in this session.
                    </p>
                  ) : (
                    [...(selectedSession.transcript ?? [])]
                      .sort((a, b) => a.timestamp - b.timestamp)
                      .map((entry) => (
                      <div
                        key={entry.id}
                        className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-white/[0.07] dark:bg-slate-900/60"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`font-semibold ${
                              entry.role === 'ai'
                                ? 'text-indigo-700 dark:text-indigo-300'
                                : 'text-slate-900 dark:text-white'
                            }`}
                          >
                            {entry.speaker}
                          </span>
                          <span className="text-[10px] text-slate-400 dark:text-slate-500">
                            {new Date(entry.timestamp).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit',
                            })}
                          </span>
                        </div>
                        <p className="mt-1 leading-relaxed text-slate-700 dark:text-slate-300">
                          {entry.text}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
