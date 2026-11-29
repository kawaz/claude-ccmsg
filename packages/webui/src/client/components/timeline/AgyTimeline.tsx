// An agy conversation's Timeline (DR-0066): what the session that started it
// asked, and what agy did and answered, read from the transcript agy itself
// keeps (agy-transcript.ts) and drawn with the Timeline's own parts: the
// asker's and the agent's bubbles, and between them the fold group of
// thinking and tool cards. Read once when it opens. A tool's output agy cut
// short in its transcript is read whole from the daemon and shown in its card.
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { useEffect, useMemo, useState } from "preact/hooks";
import { useApp } from "../../context.ts";
import { agyName } from "../../agy-note.ts";
import { agyTimelineLines, type StepOutput, truncatedOutputSteps } from "../../agy-transcript.ts";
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
  // The whole outputs of the tool calls agy cut short, by the step they are
  // kept under: asked once the lines that name them are in.
  const [outputs, setOutputs] = useState<ReadonlyMap<number, StepOutput>>(new Map());
  useEffect(() => {
    let live = true;
    const settle = (step: number, output: StepOutput) => {
      if (live) setOutputs((before) => new Map(before).set(step, output));
    };
    const readOutputs = (raws: readonly string[]) => {
      for (const step of truncatedOutputSteps(raws, agyid)) {
        ws.agyStepOutputRead(agyid, step).then(
          (reply) =>
            settle(
              step,
              reply.ok
                ? { kind: "text", text: reply.text }
                : { kind: "failed", reason: reply.error.msg },
            ),
          (error: unknown) => settle(step, { kind: "failed", reason: String(error) }),
        );
      }
    };
    ws.agyTranscriptRead(agyid).then(
      (reply) => {
        if (!live) return;
        if (!reply.ok) {
          setRead({ kind: "failed", reason: reply.error.msg });
          return;
        }
        setRead({ kind: "lines", raws: reply.lines });
        readOutputs(reply.lines);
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
    const { lines, offsets, steps } = agyTimelineLines(raws, agyid, outputs);
    return { groups: groupTimelineLines(lines, offsets), raw: rawLookup(raws, offsets, steps) };
  }, [raws, agyid, outputs]);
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
