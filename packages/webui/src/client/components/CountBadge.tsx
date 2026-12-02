// What a count laid over something says (DR-0050 §3, DR-0062 §15): none for
// 0, the number from 1, and 99 past 99. The 🔔🔐⭐ badges draw theirs with
// `<emoji-badge plus="none">` (NotificationBadges); this is for the counts
// drawn without it (the FAB's queued drafts).

/** No `+` and no third digit (kawaz 2026-12-02「99 で cap して良い。+99 とかも
 * いらん」). */
export function countBadgeText(count: number): string | null {
  if (count <= 0) return null;
  return String(Math.min(count, 99));
}
