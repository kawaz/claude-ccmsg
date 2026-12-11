// The mark of when the session's current Claude Code process started
// (DR-0054 §12), drawn where process-start.ts places it among the rows.
//
// Like the day marks (DayMarks.tsx), it is no item of the conversation: no
// position, no kind (`data-notif`, so every filter hides it, app.css), no
// jsonl toggle, nothing to select. It names itself with `data-tl-marker`, so
// what is held when older rows come in is never it (scrollAnchor.ts), and its
// words are generated content from `data-label` (DayMarks.tsx's rationale: a
// selection dragged across it takes in no text on WebKit either). It reaches
// assistive technology as a separator named by the same words.
import type { ProcessStart } from "../../process-start.ts";
import { formatClockTime } from "../../utils.ts";

/** What the mark says: the clock time of the start (the day band above says
 * the day), and the Claude Code version the process runs when it is known. */
export function processStartWords(start: ProcessStart): string {
  const version = start.version !== undefined ? ` · claude v${start.version}` : "";
  return `プロセス起動 ${formatClockTime(start.ts)}${version}`;
}

/** A labelled hairline in the register of the fork seam (`.tl-fork-divider`):
 * a landmark found while scrolling past, not a notice. Its hover says the
 * start's date and time in full. */
export function ProcessStartMark({ start }: { start: ProcessStart }) {
  const words = processStartWords(start);
  return (
    <div
      class="tl-process-start"
      role="separator"
      aria-label={words}
      title={new Date(start.ts).toLocaleString()}
      data-tl-marker="process-start"
    >
      <span class="tl-process-start-label" data-label={words} />
    </div>
  );
}
