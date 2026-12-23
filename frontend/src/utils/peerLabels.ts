export interface NamedPeer {
  peerId: string;
  displayName: string;
}

/**
 * Disambiguates duplicate participant display names deterministically (`Name`, `Name (2)`, ...).
 */
export function resolveUniquePeerLabels(peers: NamedPeer[]): Map<string, string> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  const used = new Set<string>();

  for (const peer of peers) {
    const base = peer.displayName.trim() || 'Participant';
    const seen = (counts.get(base) ?? 0) + 1;
    counts.set(base, seen);
    let candidate = seen === 1 ? base : `${base} (${seen})`;
    let suffix = seen;
    while (used.has(candidate)) {
      suffix++;
      candidate = `${base} (${suffix})`;
    }
    used.add(candidate);
    labels.set(peer.peerId, candidate);
  }

  return labels;
}
