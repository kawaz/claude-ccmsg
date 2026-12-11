// When the conversation of a transcript last moved, for the mark of the time
// since the last turn at the end of the Timeline (DR-0054 §4): the time of
// the last of the loaded lines that is a row of the conversation, by the
// rule protocol's conversationRowTime holds (the rows a restart writes beside
// the conversation are passed over). The daemon's `last_activity_at` reads
// rows by the same rule.
//
// Pure, per DR-0005 §1.
import { conversationRowTime } from "@ccmsg/protocol";

/** When the last row of the conversation among the loaded `lines` was
 * written (epoch ms), or null when none carries a time that reads. */
export function lastConversationTime(lines: readonly string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const ts = line === undefined ? undefined : conversationRowTime(line);
    if (ts === undefined) continue;
    const ms = Date.parse(ts);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}
