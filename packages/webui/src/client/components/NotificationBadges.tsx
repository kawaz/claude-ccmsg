// A session's 🔔 (says) and 🔐 (requests for permission) badges (DR-0050 §3,
// §7), with the unread count as the counter: both always in the TL header,
// and in the Sessions list only the kinds with something unread (the caller
// passes which, rowBadgeKinds).
// Each badge is a link: which kind the Timeline shows alone is the URL's
// `?filter=`, so pressing one is a navigation, and a middle click opens that
// look in another window as the session tabs do. The link wraps the emoji's
// `<emoji-badge>` (emoji-badge.ts: the count on the emoji's corner, which
// changes neither its box nor where anything around it sits); how much room
// the links have is the place's (the caller's `class`): in a Sessions row
// none, and none between the two; in the TL toolbar, the way into the filter,
// room to press and a gap between the two.
// The TL header has a third, ⭐ (DR-0058 §5): the session's bookmarks, the
// way into their filter, always ⭐, with their count as the counter like the
// other two (no counter while there is none). And after it a 👤 (DR-0058
// §11): the way into the person's prompts, and a 🔍 (DR-0022): the way into
// the in-view search, both with no counter ever.
import type { ComponentChildren } from "preact";
import type { TimelineFilter } from "../locator.ts";
import {
  badgeCount,
  badgeCountLabel,
  badgeLabel,
  type BadgeCounts,
  type NotificationCounts,
  rowBadgeKinds,
} from "../notification-badges.ts";

/** The emoji with its count (DR-0050 §3): `<emoji-badge>` as its demo has
 * it, stopping at 99 (kawaz 2026-12-02「99 で cap して良い。+99 とかもいらん」).
 * It is a flex item of what wraps it (the link, or the folded heading's
 * span), so `layout="block"`. The wrapper's aria-label names it with its
 * count, so it takes no `label`. */
function CountedEmoji({ kind, count }: { kind: TimelineFilter; count: number }) {
  return (
    <emoji-badge count={String(count)} plus="none" layout="block">
      {badgeContent(kind)}
    </emoji-badge>
  );
}

function badgeContent(kind: TimelineFilter): ComponentChildren {
  switch (kind) {
    case "prompt":
      return "👤";
    case "search":
      return "🔍";
    case "say":
      return "🔔";
    case "permit":
      return "🔐";
    case "bookmark":
      return "⭐";
    case "comment":
      return "💬";
  }
}

export function NotificationBadges({
  kinds,
  counts,
  selected,
  hrefOf,
  class: className,
  showTitle = true,
}: {
  /** The badges to show, in their order. */
  kinds: readonly TimelineFilter[];
  counts: BadgeCounts;
  /** The kind the Timeline is filtered to, shown in the selected colour. The
   * Sessions list passes null: its badges always open a filter. */
  selected: TimelineFilter | null;
  hrefOf: (kind: TimelineFilter) => string;
  class?: string;
  /** false = no hover text (a Sessions row); the aria-label stays. */
  showTitle?: boolean;
}) {
  return (
    <span class={className === undefined ? "notif-badges" : `notif-badges ${className}`}>
      {kinds.map((kind) => {
        const count = badgeCount(counts, kind);
        const isSelected = selected === kind;
        const label = badgeLabel(kind, count, isSelected);
        return (
          <a
            key={kind}
            href={hrefOf(kind)}
            class={`notif-badge notif-badge-${kind}`}
            aria-current={isSelected ? "true" : undefined}
            aria-label={label}
            title={showTitle ? label : undefined}
          >
            <CountedEmoji kind={kind} count={count} />
          </a>
        );
      })}
    </span>
  );
}

/** The 🔔🔐 of a folded SESSIONS heading (DR-0043 §10): the unread counts of
 * the sessions folded inside it, summed. The same badges as a session row's —
 * the same emoji and counter, the kinds with something unread only
 * (rowBadgeKinds) — but not links: the heading is the fold's toggle, and a
 * link inside it would be a control inside a control. Pressing it opens the
 * fold, and the rows' own badges are the way into a session's filter. */
export function NotificationCountBadges({
  counts,
  class: className,
}: {
  counts: NotificationCounts;
  class?: string;
}) {
  const kinds = rowBadgeKinds(counts);
  if (kinds.length === 0) return null;
  return (
    <span class={className === undefined ? "notif-badges" : `notif-badges ${className}`}>
      {kinds.map((kind) => (
        <span
          key={kind}
          class={`notif-badge notif-badge-${kind}`}
          role="img"
          aria-label={badgeCountLabel(kind, counts[kind])}
        >
          <CountedEmoji kind={kind} count={counts[kind]} />
        </span>
      ))}
    </span>
  );
}
