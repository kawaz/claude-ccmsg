// When the conversation of a transcript last moved, for the mark of the time
// since the last turn at the end of the Timeline (DR-0054 §4). A restart
// writes rows that are not the conversation's: the process that stops queues
// the notices of the tasks it kills, the one that starts runs its
// SessionStart hooks and records the notice of the tasks it found stopped in
// the transcript only. Those rows tell when a process stopped and started,
// which the mark is not about. So the rows below are passed over, and the
// time is that of the last row before them:
//
// - the queue's records (`queue-operation`): what the queue delivers to the
//   conversation is a row of its own
// - a row kept in the transcript only (`queueTranscriptOnly`): it was not
//   handed to the model, so no turn ran on it
// - a SessionStart hook's record (an attachment row whose `hookEvent` is
//   `SessionStart`): the process starting, not the conversation
//
// A row whose fields that would tell it apart do not read counts as the
// conversation's.
//
// Pure, per DR-0005 §1.
import {
  parseWith,
  TranscriptRowActivityLineSchema,
  TranscriptRowTimestampLineSchema,
  type TranscriptRowActivity,
} from "@ccmsg/protocol";

function besideConversation(row: TranscriptRowActivity): boolean {
  return (
    row.type === "queue-operation" ||
    row.queueTranscriptOnly === true ||
    (row.type === "attachment" && row.attachment?.hookEvent === "SessionStart")
  );
}

/** The time (an ISO string, as written) of `line` when it is a row of the
 * conversation, or null for a row beside it, a row without a time, and a
 * line that is not a row. */
function conversationTime(line: string): string | null {
  const row = parseWith(TranscriptRowActivityLineSchema, line);
  if (row.ok) return besideConversation(row.value) ? null : (row.value.timestamp ?? null);
  const stamped = parseWith(TranscriptRowTimestampLineSchema, line);
  return stamped.ok ? (stamped.value.timestamp ?? null) : null;
}

/** When the last row of the conversation among the loaded `lines` was
 * written (epoch ms), or null when none carries a time that reads. */
export function lastConversationTime(lines: readonly string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const ts = line === undefined ? null : conversationTime(line);
    if (ts === null) continue;
    const ms = Date.parse(ts);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}
