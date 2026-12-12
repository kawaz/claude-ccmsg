// Watches what the page's selection chooses that a comment can be made on
// (DR-0062 §3): text inside one `.quotable` element. The session's input
// offers a comment on it (the FAB's 💬, the comment tab's 💬).
//
// The one listener is `selectionchange` on the document, and the selection is
// only read: nothing here changes it, takes an event's default or stops one.
import { useEffect, useState } from "preact/hooks";
import { quotableChoiceIn, type QuotableChoice } from "./components/timeline/comment-quotes.tsx";
import { useEffectEvent } from "./useEffectEvent.ts";

/** How long the selection has to stay as it is before it is read.
 *
 * Design rationale: while a choice is being made (a drag, a phone's handles,
 * Shift+arrows held) `selectionchange` comes with each frame (about 16ms
 * apart), so a pause several frames long says the choice has settled; 100ms
 * is also the longest wait that still reads as at once, from letting go to
 * the 💬 coming out. */
export const SELECTION_SETTLE_MS = 100;

/** What the page's selection chooses under `within()` that a comment can be
 * made on, read each time the selection settles; null when it chooses none,
 * and while `on` is false (nothing is watched then). The choice already made
 * when the watch starts (one kept across a change of tab) is read at once. */
export function useQuotableSelection(
  on: boolean,
  within: () => Element | null,
): QuotableChoice | null {
  const [choice, setChoice] = useState<QuotableChoice | null>(null);
  const read = useEffectEvent(() => {
    const root = within();
    const next = root === null ? null : quotableChoiceIn(document, root);
    setChoice((before) => (before === null && next === null ? before : next));
  });
  useEffect(() => {
    if (!on) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(read, SELECTION_SETTLE_MS);
    };
    document.addEventListener("selectionchange", changed);
    read();
    return () => {
      document.removeEventListener("selectionchange", changed);
      clearTimeout(timer);
    };
  }, [on]);
  return on ? choice : null;
}
