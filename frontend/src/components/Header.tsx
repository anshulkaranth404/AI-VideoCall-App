import { useEffect, useRef, useState } from 'react';
import { Bot, ChevronDown, LogOut, Settings, Shield, Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ThemeToggle } from './ThemeToggle';
import { UserAvatar } from './UserAvatar';

interface HeaderProps {
  rightSlot?: React.ReactNode;
}

export function Header({ rightSlot }: HeaderProps) {
  const { authEnabled, user, globalRole, team, canGlobal, openAuthModal, logout } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-[#FAFAF9]/85 backdrop-blur-md transition-colors duration-300 dark:border-white/[0.08] dark:bg-[#0B0F17]/80">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
        <Link
          to="/"
          className="flex items-center gap-3 text-slate-900 transition-opacity hover:opacity-85 dark:text-slate-100"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-900/15 bg-slate-900 text-xs font-semibold tracking-wider text-white dark:border-white/15 dark:bg-slate-900 dark:text-slate-200">
            AC
          </span>
          <span className="font-ui-display text-sm font-semibold tracking-tight">Aether Call</span>
        </Link>
        <div className="flex items-center gap-3">
          {rightSlot}
          {user && (
            <div ref={menuRef} className="relative">
              <button
                type="button"
                aria-label="Open account menu"
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                onClick={() => setMenuOpen((prev) => !prev)}
                className="flex items-center gap-2 rounded-full border border-slate-200/90 bg-white/95 py-1 pl-1 pr-2.5 text-xs font-medium text-slate-800 shadow-2xs transition hover:border-slate-300 hover:bg-white dark:border-white/15 dark:bg-slate-900/90 dark:text-slate-100 dark:hover:border-white/25"
              >
                <UserAvatar
                  displayName={user.displayName}
                  avatarUrl={user.avatarUrl}
                  role={globalRole}
                  size="sm"
                />
                <span className="hidden sm:inline max-w-[120px] truncate">{user.displayName}</span>
                <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {globalRole}
                </span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  aria-label="Account menu"
                  className="absolute right-0 mt-2 w-64 rounded-2xl border border-slate-200/90 bg-white p-2 shadow-xl dark:border-white/10 dark:bg-[#111827] dark:text-slate-100"
                >
                  <div className="flex items-center gap-3 border-b border-slate-200/80 px-2.5 py-2.5 dark:border-white/10">
                    <UserAvatar
                      displayName={user.displayName}
                      avatarUrl={user.avatarUrl}
                      role={globalRole}
                      size="lg"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                        {user.displayName}
                      </p>
                      <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                        {user.email}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                          {globalRole}
                        </span>
                        {team && (
                          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            {team.name}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="mt-1.5 space-y-0.5">
                    {canGlobal('admin:manage_users') && (
                      <Link
                        to="/admin"
                        role="menuitem"
                        onClick={() => setMenuOpen(false)}
                        className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/10"
                      >
                        <Shield className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                        Admin Console
                      </Link>
                    )}
                    {(canGlobal('team:manage_members') || canGlobal('team:manage_tools')) && (
                      <Link
                        to="/team"
                        role="menuitem"
                        onClick={() => setMenuOpen(false)}
                        className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/10"
                      >
                        <Users className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        Team Control
                      </Link>
                    )}
                    <Link
                      to="/agents"
                      role="menuitem"
                      onClick={() => setMenuOpen(false)}
                      className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      <Bot className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                      Agents
                    </Link>
                    <Link
                      to="/settings"
                      role="menuitem"
                      onClick={() => setMenuOpen(false)}
                      className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      <Settings className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                      Personal Settings
                    </Link>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        void logout();
                      }}
                      className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      Sign Out
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {!user && authEnabled && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => openAuthModal('login')}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 transition hover:bg-slate-50 dark:border-white/15 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => openAuthModal('signup')}
                className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
              >
                Sign Up
              </button>
            </div>
          )}
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
