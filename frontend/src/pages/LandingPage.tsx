import { useState } from 'react';
import { ArrowRight, AudioLines, Loader2, Presentation, ShieldCheck, Sparkles, Video } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { Header } from '../components/Header';
import { extractRoomId } from '../utils/roomId';
import { SignalingClient } from '../webrtc/signaling';

const PILLAR_DELAYS = [
  'animate-delay-100',
  'animate-delay-200',
  'animate-delay-300',
  'animate-delay-400',
];

const BUSINESS_PILLARS = [
  {
    icon: AudioLines,
    title: 'Boardroom Clarity, Anywhere',
    description:
      'Automatic background noise removal keeps every voice clear and natural—whether calling from an open office, airport lounge, or home desk.',
  },
  {
    icon: Sparkles,
    title: 'On-Demand AI Collaborator',
    description:
      'Invite an intelligent participant into the room whenever helpful to listen, follow shared presentations, and contribute without talking over your team.',
  },
  {
    icon: Presentation,
    title: 'Built for High-Stakes Reviews',
    description:
      'Crisp video and effortless screen sharing keep clients, candidates, and stakeholders aligned through product demos, pitches, and project walkthroughs.',
  },
  {
    icon: ShieldCheck,
    title: 'Zero-Friction Browser Join',
    description:
      'Meet in seconds from any modern browser with no downloads, plugins, or manual audio setup—just preview your camera and step right in.',
  },
];

export function LandingPage() {
  const navigate = useNavigate();
  const { authEnabled, user, team, canGlobal } = useAuth();
  const [creating, setCreating] = useState(false);
  const [roomInput, setRoomInput] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleNewMeeting = async (meetingType: 'personal' | 'team' = 'personal') => {
    if (creating) return;
    setCreating(true);
    setError(null);
    try {
      const client = new SignalingClient();
      const created = await client.createRoom(
        meetingType === 'team' && team?.teamId
          ? { meetingType: 'team', teamId: team.teamId }
          : undefined,
      );
      if (created.hostToken) {
        try {
          window.sessionStorage.setItem(`aether_host_token:${created.roomId}`, created.hostToken);
        } catch {
          // ignore storage errors
        }
      }
      navigate(`/room/${created.roomId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start a new meeting right now');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinByCode = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = extractRoomId(roomInput);
    if (!parsed) {
      setError('Enter a valid room code (e.g. abc-defg-hij) or meeting link.');
      return;
    }
    navigate(`/room/${parsed}`);
  };

  return (
    <div
      data-testid="landing-page"
      data-typography="editorial"
      className="font-landing-body relative min-h-screen overflow-hidden bg-[#FAFAF9] text-slate-900 flex flex-col transition-colors duration-300 dark:bg-[#0B0F17] dark:text-slate-100"
    >
      <Header
        rightSlot={
          <div className="flex items-center gap-3">
            {(!authEnabled || Boolean(user)) && (
              <Link
                to="/sessions"
                className="text-xs font-medium text-slate-600 transition hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
              >
                Past Sessions
              </Link>
            )}
            <button
              type="button"
              onClick={() => void handleNewMeeting()}
              disabled={creating}
              className="group inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 shadow-xs transition hover:border-slate-400 hover:bg-slate-50 disabled:opacity-50 dark:border-white/15 dark:bg-slate-900/90 dark:text-slate-100 dark:hover:border-white/25 dark:hover:bg-slate-800"
            >
              {creating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Video className="h-3.5 w-3.5" />
              )}
              New Meeting
            </button>
          </div>
        }
      />

      <main className="relative mx-auto flex w-full max-w-6xl flex-1 flex-col justify-center px-6 py-16 md:py-24">
        <div
          aria-hidden="true"
          className="animate-ambient-float pointer-events-none absolute -top-16 right-8 -z-0 h-80 w-80 rounded-full bg-emerald-400/15 blur-3xl dark:bg-emerald-500/10"
        />

        <section className="relative z-10 max-w-3xl">
          <h1 className="animate-fade-up font-landing-display text-4xl font-semibold tracking-tight text-slate-900 sm:text-5xl md:text-6xl leading-[1.08] dark:text-white">
            Every conversation,{' '}
            <em className="italic font-medium text-emerald-700 dark:text-emerald-400">
              effortlessly clear
            </em>{' '}
            — with an AI teammate ready on cue.
          </h1>

          <p className="animate-fade-up animate-delay-200 mt-6 max-w-2xl text-base leading-relaxed text-slate-600 sm:text-lg dark:text-slate-400">
            Designed for client pitches, structured interviews, live product demos, and leadership
            reviews. Background distractions disappear automatically while an attentive AI
            collaborator joins only when invited—listening and viewing shared screens without
            interrupting your team.
          </p>

          <div className="animate-fade-up animate-delay-300 mt-10 flex flex-col gap-3 sm:flex-row sm:items-center">
            <button
              type="button"
              onClick={() => void handleNewMeeting()}
              disabled={creating}
              className="group inline-flex items-center justify-center gap-2.5 rounded-xl bg-slate-900 px-6 py-3.5 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 active:scale-[0.98] disabled:opacity-50 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
            >
              {creating ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Video className="h-4 w-4" />
              )}
              {creating ? 'Creating room...' : 'New Meeting'}
              <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-0.5" />
            </button>

            {canGlobal('rooms:create_team') && team?.teamId && (
              <button
                type="button"
                onClick={() => void handleNewMeeting('team')}
                disabled={creating}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-600/40 bg-emerald-600/10 px-5 py-3.5 text-sm font-semibold text-emerald-800 transition hover:bg-emerald-600/20 disabled:opacity-50 dark:border-emerald-400/30 dark:text-emerald-300"
              >
                New Team Meeting
              </button>
            )}

            <form onSubmit={handleJoinByCode} className="flex flex-1 max-w-md items-center gap-2">
              <label htmlFor="join-room-input" className="sr-only">
                Room code or link
              </label>
              <input
                id="join-room-input"
                type="text"
                value={roomInput}
                onChange={(e) => {
                  setRoomInput(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="Enter a room code or invite link"
                className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition focus:border-slate-500 dark:border-white/15 dark:bg-slate-900/90 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-white/30"
              />
              <button
                type="submit"
                className="rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-800 shadow-xs transition hover:border-slate-400 hover:bg-slate-50 dark:border-white/15 dark:bg-slate-900/90 dark:text-slate-100 dark:hover:border-white/25 dark:hover:bg-slate-800"
              >
                Join
              </button>
            </form>
          </div>

          {error && (
            <p role="alert" className="mt-3 text-xs font-medium text-rose-600 dark:text-rose-400">
              {error}
            </p>
          )}
        </section>

        <section className="relative z-10 mt-16 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {BUSINESS_PILLARS.map((item, idx) => {
            const Icon = item.icon;
            const delayClass = PILLAR_DELAYS[idx] ?? 'animate-delay-400';
            return (
              <article
                key={item.title}
                className={`animate-fade-up ${delayClass} rounded-2xl border border-slate-200/80 bg-white/90 p-5 shadow-xs transition-all duration-300 hover:-translate-y-0.5 hover:border-slate-300 hover:shadow-md dark:border-white/[0.08] dark:bg-[#111827]/75 dark:shadow-none dark:hover:border-white/15`}
              >
                <div className="mb-4 inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-slate-100 text-slate-700 dark:border-white/[0.08] dark:bg-slate-900/90 dark:text-slate-200">
                  <Icon className="h-4 w-4" />
                </div>
                <h2 className="font-landing-display text-base font-semibold text-slate-900 dark:text-slate-100">
                  {item.title}
                </h2>
                <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  {item.description}
                </p>
              </article>
            );
          })}
        </section>
      </main>
    </div>
  );
}
