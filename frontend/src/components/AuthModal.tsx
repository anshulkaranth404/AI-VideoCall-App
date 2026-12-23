import { useEffect, useState, type FormEvent } from 'react';
import { Loader2, ShieldCheck, X } from 'lucide-react';
import type { AuthActionResult, LoginInput, SignupInput } from '../auth/AuthContext';

export type AuthModalMode = 'login' | 'signup';

interface AuthModalProps {
  open: boolean;
  mode: AuthModalMode;
  onModeChange: (mode: AuthModalMode) => void;
  onLogin: (input: LoginInput) => Promise<AuthActionResult>;
  onSignup: (input: SignupInput) => Promise<AuthActionResult>;
  onClose: () => void;
}

export function AuthModal({
  open,
  mode,
  onModeChange,
  onLogin,
  onSignup,
  onClose,
}: AuthModalProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setError(null);
      setSubmitting(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const isSignUp = mode === 'signup';

  const handleModeSwitch = (nextMode: AuthModalMode) => {
    setError(null);
    onModeChange(nextMode);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Email or username is required');
      return;
    }
    if (!password) {
      setError('Password is required');
      return;
    }

    setSubmitting(true);
    setError(null);
    const result = isSignUp
      ? await onSignup({
          email: trimmedEmail,
          password,
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        })
      : await onLogin({ email: trimmedEmail, password });

    setSubmitting(false);
    if (result.ok) {
      setEmail('');
      setPassword('');
      setDisplayName('');
      onClose();
    } else {
      setError(result.error);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 px-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-modal-title"
        className="w-full max-w-md rounded-2xl border border-slate-200/90 bg-white p-6 shadow-2xl dark:border-white/10 dark:bg-[#111827] dark:text-slate-100"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
              <ShieldCheck className="h-5 w-5" />
            </span>
            <div>
              <h2 id="auth-modal-title" className="font-ui-display text-lg font-semibold">
                {isSignUp ? 'Create your Aether Call account' : 'Sign in to Aether Call'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isSignUp
                  ? 'Local test account saved as a per-user JSON file without email verification.'
                  : 'Sign in with your email/username and password to access rooms and tools.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close authentication modal"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/10 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Authentication mode"
          className="mt-5 grid grid-cols-2 gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1 dark:border-white/10 dark:bg-slate-900"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            onClick={() => handleModeSwitch('login')}
            className={`rounded-lg py-1.5 text-xs font-semibold transition ${
              mode === 'login'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'signup'}
            onClick={() => handleModeSwitch('signup')}
            className={`rounded-lg py-1.5 text-xs font-semibold transition ${
              mode === 'signup'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            Sign Up
          </button>
        </div>

        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-3.5">
          {isSignUp && (
            <div>
              <label
                htmlFor="auth-display-name"
                className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Display Name <span className="text-slate-400">(optional)</span>
              </label>
              <input
                id="auth-display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Anshul Karanth"
                autoComplete="name"
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none dark:border-white/15 dark:bg-slate-900 dark:text-slate-100 dark:focus:border-white/40"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="auth-email"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Email or Username
            </label>
            <input
              id="auth-email"
              type="text"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="anshul.karanth@stl.tech or testuser1"
              autoComplete="username"
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none dark:border-white/15 dark:bg-slate-900 dark:text-slate-100 dark:focus:border-white/40"
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter password"
              autoComplete={isSignUp ? 'new-password' : 'current-password'}
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none dark:border-white/15 dark:bg-slate-900 dark:text-slate-100 dark:focus:border-white/40"
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-300/80 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-60 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{isSignUp ? 'Create Account' : 'Sign In'}</span>
          </button>
        </form>

        <p className="mt-4 text-center text-[11px] text-slate-500 dark:text-slate-400">
          Secured with salted scrypt password hashes and HttpOnly session cookies.
        </p>
      </div>
    </div>
  );
}
