// An agy conversation's Timeline (DR-0066): what the session that started it
// asked, and what agy did and answered, read from the transcript agy itself
// keeps (agy-transcript.ts) and drawn with the Timeline's own parts: the
// asker's and the agent's bubbles, and between them the fold group of
// thinking and tool cards. Read once when it opens.
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { useEffect, useMemo, useState } from "preact/hooks";
import { useApp } from "../../context.ts";
import { agyName } from "../../agy-note.ts";
import { agyTimelineLines } from "../../agy-transcript.ts";
import { timelineHref } from "../../locator.ts";
import {
  classifyBoundaryLine,
  groupTimelineLines,
  utf8ByteLength,
  type RawTranscriptRow,
} from "../../transcript-model.ts";
import { useNow } from "../../useNow.ts";
import { ErrorView } from "../ErrorView.tsx";
import { agyEngineLabel } from "../agent-tree-view.ts";
import type { ItemRawLookup } from "./useTranscriptModel.ts";
import { FileToolSidContext, ItemRawContext } from "./context.ts";
import { AssistantBubble, UserPromptBubble } from "./bubbles.tsx";
import { MemoFoldGroup } from "./folds.tsx";
import { ItemRawToggle } from "./raw.tsx";
import { useTranslationAvailability } from "./translation.ts";

/** What the read of agy's transcript came to. */
type TranscriptRead =
  | { kind: "loading" }
  | { kind: "lines"; raws: readonly string[] }
  | { kind: "failed"; reason: string };

/** Each Timeline line's raw step, for its jsonl toggle: the line's key to its
 * step's index, and the step's line of agy's transcript. */
function rawLookup(
  raws: readonly string[],
  offsets: readonly number[],
  steps: readonly number[],
): ItemRawLookup {
  const rows = new Map<number, RawTranscriptRow>();
  const sources = new Map<number, readonly number[]>();
  let byte = 0;
  raws.forEach((text, i) => {
    const bytes = utf8ByteLength(text);
    rows.set(i, { offset: byte, line: i + 1, text, bytes });
    byte += bytes + 1;
  });
  offsets.forEach((key, i) => sources.set(key, [steps[i] ?? 0]));
  return { rows, sources };
}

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
  const { ws } = useApp();
  const [read, setRead] = useState<TranscriptRead>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    ws.agyTranscriptRead(agyid).then(
      (reply) => {
        if (!live) return;
        setRead(
          reply.ok
            ? { kind: "lines", raws: reply.lines }
            : { kind: "failed", reason: reply.error.msg },
        );
      },
      (error: unknown) => {
        if (live) setRead({ kind: "failed", reason: String(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [agyid, ws]);
  const raws = read.kind === "lines" ? read.raws : null;
  const model = useMemo(() => {
    if (raws === null) return null;
    const { lines, offsets, steps } = agyTimelineLines(raws);
    return { groups: groupTimelineLines(lines, offsets), raw: rawLookup(raws, offsets, steps) };
  }, [raws]);
  const translationAvailability = useTranslationAvailability();
  const now = useNow();
  return (
    <FileToolSidContext.Provider value={sid}>
      <ItemRawContext.Provider value={model?.raw ?? null}>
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
          {read.kind === "loading" ? (
            <p class="tl-loading">読み込み中…</p>
          ) : read.kind === "failed" ? (
            <ErrorView
              mark="!"
              tone="danger"
              title="agy の transcript を読み込めませんでした"
              detail={read.reason}
            />
          ) : (
            <div class="tl-lines">
              {model === null || model.groups.length === 0 ? (
                <p class="tl-empty">(空の transcript)</p>
              ) : (
                model.groups.map((group) => {
                  if (group.kind === "fold") {
                    return (
                      <MemoFoldGroup
                        key={group.entries[0].offset}
                        entries={group.entries}
                        translationAvailability={translationAvailability}
                        searchCtx={undefined}
                      />
                    );
                  }
                  const { line, offset } = group;
                  if (line.kind !== "turn") return null;
                  const boundary = classifyBoundaryLine(line);
                  return (
                    <ItemRawToggle key={offset} offset={offset}>
                      {boundary?.kind === "user-prompt" ? (
                        <UserPromptBubble
                          line={line}
                          offsetKey={offset}
                          translationAvailability={translationAvailability}
                          now={now}
                          searchCtx={undefined}
                        />
                      ) : (
                        <AssistantBubble
                          line={line}
                          offset={offset}
                          translationAvailability={translationAvailability}
                          now={now}
                          searchCtx={undefined}
                          actions={undefined}
                        />
                      )}
                    </ItemRawToggle>
                  );
                })
              )}
            </div>
          )}
        </div>
      </ItemRawContext.Provider>
    </FileToolSidContext.Provider>
  );
}
