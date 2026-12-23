import { useEffect, useState } from 'react';
import type { GlobalRole } from '../auth/AuthContext';

interface UserAvatarProps {
  displayName: string;
  avatarUrl?: string;
  role?: GlobalRole;
  size?: 'sm' | 'md' | 'lg';
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-7 w-7 text-[11px]',
  md: 'h-8 w-8 text-xs',
  lg: 'h-11 w-11 text-sm',
};

const ROLE_RING_CLASSES: Record<GlobalRole, string> = {
  admin: 'ring-2 ring-amber-500/80 dark:ring-amber-400/80',
  owner: 'ring-2 ring-emerald-500/80 dark:ring-emerald-400/80',
  member: 'ring-1 ring-slate-300 dark:ring-white/20',
  guest: 'ring-1 ring-slate-200 dark:ring-white/10',
};

export function UserAvatar({
  displayName,
  avatarUrl,
  role = 'member',
  size = 'md',
}: UserAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [avatarUrl]);

  const sizeClass = SIZE_CLASSES[size];
  const ringClass = ROLE_RING_CLASSES[role];

  if (avatarUrl && !imgFailed) {
    return (
      <img
        src={avatarUrl}
        alt={displayName}
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
        className={`${sizeClass} ${ringClass} shrink-0 rounded-full object-cover bg-slate-200 dark:bg-slate-800`}
      />
    );
  }

  return (
    <span
      aria-label={displayName}
      className={`${sizeClass} ${ringClass} inline-flex shrink-0 items-center justify-center rounded-full bg-slate-900 font-semibold tracking-tight text-white dark:bg-slate-100 dark:text-slate-950`}
    >
      {getInitials(displayName)}
    </span>
  );
}
