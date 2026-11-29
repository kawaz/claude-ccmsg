// An agy conversation's Timeline (DR-0066): what the session that started it
// asked, and what agy did and answered, read from the transcript agy itself
// keeps (agy-transcript.ts) and drawn with the Timeline's own parts: the
// asker's request as an agent's spawn prompt is (a message from the parent,
// in the fold group; no person writes into a conversation the tool started),
// the fold group of thinking and tool cards, and the agent's bubbles. Followed while it is open (the daemon's
// agy_transcript_subscribe: the transcript whole, then the lines it grows
// by). A tool's output agy cut short in its transcript is read whole from the
// daemon and shown in its card.
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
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
import { useStoreState } from "../../useStore.ts";
import { ErrorView } from "../ErrorView.tsx";
import { agyEngineLabel } from "../agent-tree-view.ts";
import type { ItemRawLookup } from "./useTranscriptModel.ts";
import { FileToolSidContext, ItemRawContext, TimelineAutoOpenContext } from "./context.ts";
import { AssistantBubble, UserPromptBubble } from "./bubbles.tsx";
import { MemoFoldGroup } from "./folds.tsx";
import { ItemRawToggle } from "./raw.tsx";
import { useTranslationAvailability } from "./translation.ts";
import { defaultTimelineAutoOpen } from "../../timeline-auto-open.ts";

/** The folds open as an agent's Timeline opens them (its agent messages, among
 * them the request from the session that called agy, open; its thinking
 * closed): an agy conversation is one the session handed work to. */
const AGY_AUTO_OPEN = { settings: defaultTimelineAutoOpen(true), revision: 0 };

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
  const { store, ws } = useApp();
  const connStatus = useStoreState(store, (s) => s.connStatus);
  const transcript = useStoreState(store, (s) => s.agyTranscripts.get(agyid));
  // Why the subscribe was refused, or null while it was not.
  const [failure, setFailure] = useState<string | null>(null);
  // Followed while the connection is up; a new connection subscribes again
  // and its reply replaces the lines.
  useEffect(() => {
    if (connStatus !== "connected") return;
    let live = true;
    ws.agyTranscriptSubscribe(agyid).then(
      (reply) => {
        if (!live) return;
        if (!reply.ok) {
          setFailure(reply.error.msg);
          return;
        }
        setFailure(null);
        store.dispatch({
          type: "agy-transcript/loaded",
          agyid,
          lines: reply.lines,
          end: reply.end,
        });
      },
      (error: unknown) => {
        if (live) setFailure(String(error));
      },
    );
    return () => {
      live = false;
      void ws.agyTranscriptUnsubscribe(agyid).catch(() => {});
    };
  }, [agyid, connStatus, store, ws]);
  // The lines go with the Timeline, not with a connection.
  useEffect(
    () => () => {
      store.dispatch({ type: "agy-transcript/cleared", agyid });
    },
    [agyid, store],
  );
  const raws = transcript?.raws ?? null;
  // The whole outputs of the tool calls agy cut short, by the step they are
  // kept under, each asked once while the Timeline is open: agy writes a
  // step's output file once.
  const truncated = useMemo(
    () => (raws === null ? [] : truncatedOutputSteps(raws, agyid)),
    [raws, agyid],
  );
  const [outputs, setOutputs] = useState<ReadonlyMap<number, StepOutput>>(new Map());
  const asked = useRef(new Set<number>());
  useEffect(() => {
    const settle = (step: number, output: StepOutput) =>
      setOutputs((before) => new Map(before).set(step, output));
    for (const step of truncated) {
      if (asked.current.has(step)) continue;
      asked.current.add(step);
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
  }, [agyid, truncated, ws]);
  const model = useMemo(() => {
    if (raws === null) return null;
    const { lines, offsets, steps } = agyTimelineLines(raws, agyid, outputs);
    return { groups: groupTimelineLines(lines, offsets), raw: rawLookup(raws, offsets, steps) };
  }, [raws, agyid, outputs]);
  const translationAvailability = useTranslationAvailability();
  const now = useNow();
  return (
    <FileToolSidContext.Provider value={sid}>
      <TimelineAutoOpenContext.Provider value={AGY_AUTO_OPEN}>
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
            {failure !== null ? (
              <ErrorView
                mark="!"
                tone="danger"
                title="agy の transcript を読み込めませんでした"
                detail={failure}
              />
            ) : model === null ? (
              <p class="tl-loading">読み込み中…</p>
            ) : (
              <div class="tl-lines">
                {model.groups.length === 0 ? (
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
      </TimelineAutoOpenContext.Provider>
    </FileToolSidContext.Provider>
  );
}
