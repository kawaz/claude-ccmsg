// A session's `last_activity_at` (DR-0053 §3): the latest time the session is
// known to have worked, and, above it while their lines are not read yet, the
// times the person's inputs were pushed.
//
// What is known comes from the times of the transcript's rows of the
// conversation (protocol's conversationRowTime, the rule the webui's mark at
// the end of the Timeline reads rows by): the whole read when the daemon
// first knows the session, and the fold below of the lines the transcript
// relay reads as the hooks module pushes rows (DR-0045 §5). The requests of
// the session's work and the pushes of its agents' rows are known at the
// time they come. A restart writes rows beside the conversation (a
// SessionStart hook's record, the queue's records, a notice kept in the
// transcript only), and the module pushes some of them; and `/compact` pushes
// the assistant rows it keeps again with no new line. Read by their lines,
// neither moves the value.
//
// A person's input (protocol's pushedPersonInput) is the conversation moving
// when Claude Code takes it in, and its line can be late or not read at all
// (no file, a file that does not read, a line written past the relay's wait,
// a catch-up under way): its push holds the push's time until its line is
// read. Its line then stands for it, with the line's own time, though that
// is earlier: a row pushed late (a relay that caught up, a daemon connected
// again) must not make its delivery the last time the conversation moved.
// The value never goes below what is known.
import { conversationRowTime, parseWith, TranscriptRowUuidLineSchema } from "@ccmsg/protocol";
import { isLater } from "./transcript-facts.ts";
import type { LineFold } from "./transcript-relay.ts";

/** Where a session keeps its activity (the session's entry). */
export interface ActivityHolder {
  /** What the session shows: the later of `knownActivityAt` and the pending
   * inputs' push times. */
  lastActivityAt?: string;
  /** The latest time the session is known to have worked. Never moves back. */
  knownActivityAt?: string;
  /** The person's inputs pushed whose lines are not read yet: uuid → the
   * push's time. One whose time is not later than what is known is dropped:
   * it can move nothing. */
  pendingInputs?: Map<string, string>;
}

function settle(holder: ActivityHolder): boolean {
  let shown = holder.knownActivityAt;
  for (const [uuid, at] of holder.pendingInputs ?? []) {
    if (!isLater(at, holder.knownActivityAt)) holder.pendingInputs?.delete(uuid);
    else if (isLater(at, shown)) shown = at;
  }
  if (shown === holder.lastActivityAt) return false;
  if (shown === undefined) delete holder.lastActivityAt;
  else holder.lastActivityAt = shown;
  return true;
}

/** The session worked at `at`. Answers whether what it shows moved. */
export function knownActivity(holder: ActivityHolder, at: string): boolean {
  if (isLater(at, holder.knownActivityAt)) holder.knownActivityAt = at;
  return settle(holder);
}

/** The person's input `uuid` was pushed at `at`, its line not read yet.
 * Answers whether what the session shows moved. */
export function pendingInput(holder: ActivityHolder, uuid: string, at: string): boolean {
  if (!isLater(at, holder.knownActivityAt)) return false;
  const pending = holder.pendingInputs ?? new Map<string, string>();
  pending.set(uuid, at);
  holder.pendingInputs = pending;
  return settle(holder);
}

function uuidOfLine(line: string): string | undefined {
  const read = parseWith(TranscriptRowUuidLineSchema, line);
  return read.ok ? read.value.uuid : undefined;
}

/** A line of the session's transcript was read: a pending input of its uuid
 * gives way to it, and its time is known when it is a row of the
 * conversation. Answers whether what the session shows moved. */
export function activityLineRead(holder: ActivityHolder, line: string): boolean {
  const pending = holder.pendingInputs;
  if (pending !== undefined && pending.size > 0) {
    const uuid = uuidOfLine(line);
    if (uuid !== undefined) pending.delete(uuid);
  }
  const at = conversationRowTime(line);
  if (at !== undefined && isLater(at, holder.knownActivityAt)) holder.knownActivityAt = at;
  return settle(holder);
}

/** `sid`'s activity fold, for the transcript relay: each line read on is
 * `activityLineRead` into the session's holder (`holder`, undefined while the
 * daemon knows no such session). The lines of a catch-up (the reading from
 * the file's first byte when the session becomes live) are not folded for
 * their times: what the file held before is the whole read's (DR-0053 §1),
 * which the daemon waits for before it takes a session's activity as known
 * (DR-0077 §8). A pending input whose line a catch-up reads gives way to it
 * all the same. `onChange` is told once the lines read for now moved what
 * the session shows. */
export function sessionActivityFold(
  holder: () => ActivityHolder | undefined,
  onChange: () => void,
): LineFold {
  let catchingUp = false;
  let moved = false;
  return {
    restart() {
      catchingUp = true;
    },
    take(line) {
      const of = holder();
      if (of === undefined) return;
      if (!catchingUp) {
        if (activityLineRead(of, line)) moved = true;
        return;
      }
      const uuid = (of.pendingInputs?.size ?? 0) > 0 ? uuidOfLine(line) : undefined;
      if (uuid !== undefined && of.pendingInputs?.has(uuid) === true) {
        if (activityLineRead(of, line)) moved = true;
      }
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
