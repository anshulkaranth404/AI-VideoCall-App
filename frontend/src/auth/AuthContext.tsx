import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { AuthModal, type AuthModalMode } from '../components/AuthModal';

export type GlobalRole = 'admin' | 'owner' | 'member' | 'guest';

export type BuiltInToolId = 'generate_card' | 'summarize_transcript';

export interface MeetingDefaults {
  enabledBuiltInTools: BuiltInToolId[];
  aiBargeInEnabled: boolean;
  aiStandbyOnJoin: boolean;
  allowParticipantScreenShare: boolean;
  allowParticipantAiControl: boolean;
  defaultJoinRole: 'participant' | 'viewer';
  locked: boolean;
}

export interface AuthUser {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  globalRole: 'admin' | 'owner' | 'member';
  teamId: string | null;
  isActive: boolean;
}

export interface MaskedMcpToolConfig {
  configId: string;
  scope: 'team' | 'personal';
  ownerId: string;
  name: string;
  transport: 'http';
  url: string;
  hasHeaders: boolean;
  enabled: boolean;
  instructionsHint?: string;
}

export type AuthActionResult = { ok: true } | { ok: false; error: string };

export interface LoginInput {
  email: string;
  password: string;
}

export interface SignupInput {
  email: string;
  password: string;
  displayName?: string;
}

export interface AuthContextValue {
  authEnabled: boolean;
  allowGuestJoin: boolean;
  authMode: 'local';
  loading: boolean;
  user: AuthUser | null;
  globalRole: GlobalRole;
  team: { teamId: string; name: string } | null;
  permissions: string[];
  canGlobal: (permission: string) => boolean;
  authModalOpen: boolean;
  authModalMode: AuthModalMode;
  openAuthModal: (mode?: AuthModalMode) => void;
  closeAuthModal: () => void;
  login: (input: LoginInput) => Promise<AuthActionResult>;
  signup: (input: SignupInput) => Promise<AuthActionResult>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const DEFAULT_AUTH_CONTEXT: AuthContextValue = {
  authEnabled: false,
  allowGuestJoin: true,
  authMode: 'local',
  loading: false,
  user: null,
  globalRole: 'guest',
  team: null,
  permissions: [],
  canGlobal: () => false,
  authModalOpen: false,
  authModalMode: 'login',
  openAuthModal: () => undefined,
  closeAuthModal: () => undefined,
  login: async () => ({ ok: false, error: 'Authentication provider is not mounted' }),
  signup: async () => ({ ok: false, error: 'Authentication provider is not mounted' }),
  logout: async () => undefined,
  refresh: async () => undefined,
};

const AuthContext = createContext<AuthContextValue>(DEFAULT_AUTH_CONTEXT);

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    return body.error?.message || fallback;
  } catch {
    return fallback;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [authEnabled, setAuthEnabled] = useState(false);
  const [allowGuestJoin, setAllowGuestJoin] = useState(true);
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [globalRole, setGlobalRole] = useState<GlobalRole>('guest');
  const [team, setTeam] = useState<{ teamId: string; name: string } | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<AuthModalMode>('login');

  const openAuthModal = useCallback((mode: AuthModalMode = 'login') => {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  }, []);

  const closeAuthModal = useCallback(() => {
    setAuthModalOpen(false);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [configRes, meRes] = await Promise.all([
        fetch('/api/auth/config').catch(() => null),
        fetch('/api/auth/me').catch(() => null),
      ]);
      if (configRes && configRes.ok) {
        const cData = (await configRes.json()) as {
          authEnabled?: boolean;
          allowGuestJoin?: boolean;
        };
        setAuthEnabled(Boolean(cData.authEnabled));
        setAllowGuestJoin(cData.allowGuestJoin ?? true);
      }
      if (meRes && meRes.ok) {
        const meData = (await meRes.json()) as {
          user?: AuthUser | null;
          globalRole?: GlobalRole;
          team?: { teamId: string; name: string } | null;
          permissions?: string[];
        };
        setUser(meData.user ?? null);
        setGlobalRole(meData.globalRole ?? 'guest');
        setTeam(meData.team ?? null);
        setPermissions(Array.isArray(meData.permissions) ? meData.permissions : []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(
    async (input: LoginInput): Promise<AuthActionResult> => {
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(input),
        });
        if (!res.ok) {
          return { ok: false, error: await readErrorMessage(res, 'Sign in failed') };
        }
        await refresh();
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while signing in' };
      }
    },
    [refresh],
  );

  const signup = useCallback(
    async (input: SignupInput): Promise<AuthActionResult> => {
      try {
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(input),
        });
        if (!res.ok) {
          return { ok: false, error: await readErrorMessage(res, 'Sign up failed') };
        }
        await refresh();
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while creating account' };
      }
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(
      () => undefined,
    );
    setUser(null);
    setGlobalRole('guest');
    setTeam(null);
    setPermissions([]);
    await refresh();
  }, [refresh]);

  const canGlobal = useCallback(
    (permission: string) => permissions.includes(permission),
    [permissions],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      authEnabled,
      allowGuestJoin,
      authMode: 'local',
      loading,
      user,
      globalRole,
      team,
      permissions,
      canGlobal,
      authModalOpen,
      authModalMode,
      openAuthModal,
      closeAuthModal,
      login,
      signup,
      logout,
      refresh,
    }),
    [
      authEnabled,
      allowGuestJoin,
      loading,
      user,
      globalRole,
      team,
      permissions,
      canGlobal,
      authModalOpen,
      authModalMode,
      openAuthModal,
      closeAuthModal,
      login,
      signup,
      logout,
      refresh,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      <AuthModal
        open={authModalOpen}
        mode={authModalMode}
        onModeChange={setAuthModalMode}
        onLogin={login}
        onSignup={signup}
        onClose={closeAuthModal}
      />
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  return useContext(AuthContext);
}
