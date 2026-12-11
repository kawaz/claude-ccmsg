// A live session's `last_activity_at` from the rows of its transcript (DR-0053
// §3): the fold of the lines the transcript relay reads as the hooks module
// pushes rows (DR-0045 §5), which moves the value to the time of each row of
// the conversation, by the rule protocol's conversationRowTime holds, the
// rule the webui's mark at the end of the Timeline reads rows by. A restart
// writes rows beside the conversation (a SessionStart hook's record, the
// queue's records, a notice kept in the transcript only), and the module
// pushes some of them; `/compact` pushes the assistant rows it keeps again,
// with no new line. Read by their lines, neither moves the value. (A
// person's input moves it at its push, in server.ts' `transcript_push`.)
//
// The lines of a catch-up (the reading from the file's first byte when the
// session becomes live) are not folded: what the file held before is the
// whole read's (transcript-facts.ts, DR-0053 §1), which the daemon waits for
// before it takes a session's activity as known (DR-0077 §8), and the rows
// that come after go through here.
//
// Design rationale: no state of its own besides that. The value is a maximum
// that never moves back, so the session's entry holds it (`moveTo`).
import { conversationRowTime } from "@ccmsg/protocol";
import type { LineFold } from "./transcript-relay.ts";

/** `sid`'s activity fold, for the transcript relay. `moveTo` takes a row's
 * time and answers whether the session's value moved; `onChange` is told once
 * the lines read for now moved it. */
export function sessionActivityFold(
  moveTo: (at: string) => boolean,
  onChange: () => void,
): LineFold {
  let catchingUp = false;
  let moved = false;
  return {
    restart() {
      catchingUp = true;
    },
    take(line) {
      if (catchingUp) return;
      const at = conversationRowTime(line);
      if (at !== undefined && moveTo(at)) moved = true;
    },
    settle() {
      catchingUp = false;
      if (!moved) return;
      moved = false;
      onChange();
    },
    close() {},
  };
}
