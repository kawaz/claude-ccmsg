// A count laid over what it is about (DR-0050 §3): the content (an emoji, an
// icon) in a box with no padding, as wide as the content written as text, and
// the count in a small red counter over the bottom right of the drawn
// picture, never past its right or bottom edge (app.css sets the counter in
// from the box by the emoji's spare advance). The counter is absolute, so
// whether it shows changes neither the box's size nor where anything around
// it sits. What the content is, what pressing it does, and how much room is
// around it are the caller's: wrap it (a link, a button) and give the wrapper
// the room its place wants.
import type { ComponentChildren } from "preact";

/** What the counter says: none for 0, the number from 1, and 99 past 99 —
 * no `+` and no third digit (kawaz 2026-12-02「99 で cap して良い。+99 とかも
 * いらん」). */
export function countBadgeText(count: number): string | null {
  if (count <= 0) return null;
  return String(Math.min(count, 99));
}

export function CountBadge({ count, children }: { count: number; children: ComponentChildren }) {
  const counter = countBadgeText(count);
  return (
    <span class="count-badge">
      {children}
      {counter !== null ? (
        <span class="count-badge-counter" aria-hidden="true">
          {counter}
        </span>
      ) : null}
    </span>
  );
}
