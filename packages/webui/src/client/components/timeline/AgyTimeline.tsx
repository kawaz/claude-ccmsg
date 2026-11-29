// An agy conversation's Timeline (DR-0066): what the session that started it
// asked, and what agy did and answered, drawn with the Timeline's own parts.
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { agyName } from "../../agy-note.ts";
import { timelineHref } from "../../locator.ts";
import { agyEngineLabel } from "../agent-tree-view.ts";

export function AgyTimeline({
  sid,
  agyid,
  conversation,
}: {
  sid: string;
  agyid: string;
  /** The conversation as the session's status lists it; undefined while the
   * status is not in, or for a conversation it does not list. */
  conversation: AgyConversationSummary | undefined;
}) {
  return (
    <div class="timeline-view">
      <div class="tl-agent-header">
        <span class="tl-agent-header-label" title={agyid}>
          agy: {agyName(agyid)}
          {conversation !== undefined ? ` ${agyEngineLabel(conversation)}` : ""}
        </span>
        <a class="tl-agent-header-back" href={timelineHref(sid)}>
          親セッションへ戻る
        </a>
      </div>
    </div>
  );
}
