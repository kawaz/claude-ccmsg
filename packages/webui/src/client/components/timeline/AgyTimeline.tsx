// An agy conversation's Timeline (DR-0066): what the session that started it
// asked, and what agy did and answered, read from the transcript agy itself
// keeps (agy-transcript.ts) and drawn with the Timeline's own parts: the
// asker's request as an agent's spawn prompt is (a message from the parent,
// in the fold group; no person writes into a conversation the tool started),
// the fold group of thinking and tool cards, and the agent's bubbles. Followed
// while it is open (the daemon's agy_transcript_subscribe: the transcript
// whole, then the lines it grows by). A tool's output agy cut short in its
// transcript is read whole from the daemon and shown in its card.
//
// It moves as the session's own Timeline does, with the same hooks and parts
// (DR-0073 §2〜§4): a step is a position (its `step_index`, the lines'
// `uuid`), selected by a click and written last in the path, and landed on
// when the URL has one (usePositionPin / usePositionLanding); it opens at the
// bottom and follows the lines it grows by while the reader is near the
// bottom (useStickToBottom); the toolbar's ⤒ ⤓ and the ↓先頭に移動↓ below the
// view are ScrollButtons'. The transcript is read whole, so a position not in
// it falls back to the bottom and nothing older is read for one.
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useApp } from "../../context.ts";
import { agyName } from "../../agy-note.ts";
import { agyTimelineLines, type StepOutput, truncatedOutputSteps } from "../../agy-transcript.ts";
import { timelineHref, type AgentRef } from "../../locator.ts";
import { useScrollHold } from "../../useScrollHold.ts";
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
import {
  FileToolSidContext,
  FoldOpenContext,
  ItemRawContext,
  TimelineAutoOpenContext,
  TimelinePositionContext,
  TimelineScrollHoldContext,
  type TimelinePosition,
} from "./context.ts";
import { AssistantBubble, UserPromptBubble } from "./bubbles.tsx";
import { MemoFoldGroup } from "./folds.tsx";
import { ItemRawToggle } from "./raw.tsx";
import { ToBottomPill, ToolbarEdgeButtons } from "./ScrollButtons.tsx";
import { useTranslationAvailability } from "./translation.ts";
import { useTailInView } from "./useItemInView.ts";
import { usePositionLanding, usePositionPin } from "./usePositionPin.ts";
import { useStickToBottom } from "./useStickToBottom.ts";
import { useTimelineFolds } from "./useTimelineFolds.ts";
import { defaultTimelineAutoOpen } from "../../timeline-auto-open.ts";

/** The folds open as an agent's Timeline opens them (DR-0073 §5): an agy
 * conversation is one the session handed work to. There is no box to change
 * them here (§9). */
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

/** A position not in the transcript is not searched for in older lines: the
 * transcript is read whole. */
const NOTHING_OLDER = () => Promise.resolve(null);
const NO_MISSING_NOTICE = () => {};

export function AgyTimeline({
  sid,
  agyid,
  conversation,
  visible,
}: {
  sid: string;
  agyid: string;
  /** The conversation as the session's status lists it; undefined while the
   * status is not in, or for a conversation it does not list. */
  conversation: AgyConversationSummary | undefined;
  /** Whether the Timeline tab is on screen (Timeline's `visible`): shown again
   * at the head, it goes to the bottom. */
  visible: boolean;
}) {
  const { store, ws } = useApp();
  const connStatus = useStoreState(store, (s) => s.connStatus);
  const transcript = useStoreState(store, (s) => s.agyTranscripts.get(agyid));
  const urlPosition = useStoreState(store, (s) =>
    s.currentSid === sid ? (s.timelinePosition ?? "head") : "head",
  );
  const agent = useMemo<AgentRef>(() => ({ agyid }), [agyid]);
  // Why the subscribe was refused, or null while it was not.
  const [failure, setFailure] = useState<string | null>(null);
  // Followed while the connection is up; a new connection subscribes again
  // and its reply replaces the lines.
  useEffect(() => {
    if (connStatus !== "connected") return;
    let live = true;
    ws.agyTranscriptSubscribe(sid, agyid).then(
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
      void ws.agyTranscriptUnsubscribe(sid, agyid).catch(() => {});
    };
  }, [sid, agyid, connStatus, store, ws]);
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
      ws.agyStepOutputRead(sid, agyid, step).then(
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
  }, [sid, agyid, truncated, ws]);
  const model = useMemo(() => {
    if (raws === null) return null;
    const { lines, offsets, steps, drawnAt } = agyTimelineLines(raws, agyid, outputs);
    return {
      lines,
      drawnAt,
      groups: groupTimelineLines(lines, offsets),
      raw: rawLookup(raws, offsets, steps),
    };
  }, [raws, agyid, outputs]);
  const groups = useMemo(() => model?.groups ?? [], [model]);
  // A result step's position is landed on, and shown selected, at the card
  // of its call (DR-0073 §7). A click writes the call's step.
  const shownPosition = model?.drawnAt.get(urlPosition) ?? urlPosition;
  const parsed = useMemo(() => model?.lines ?? [], [model]);
  const translationAvailability = useTranslationAvailability();
  const now = useNow();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollHold = useScrollHold(scrollRef);
  const folds = useTimelineFolds(AGY_AUTO_OPEN.revision, groups);
  const pin = usePositionPin({
    sid,
    agent,
    currentPosition: shownPosition,
    currentFilter: null,
  });
  useStickToBottom({
    sid,
    end: transcript?.end ?? 0,
    atHead: shownPosition === "head",
    visible,
    content: groups,
    scrollRef,
    scrollHold,
    onScrollMeasured: pin.onScrollMeasured,
    onUserScrollIntent: pin.onUserScrollIntent,
  });
  // The lines drawn as items, by position: a step's first line, as the
  // landing finds the first element of the step.
  const rowOffsets = useMemo(() => {
    const map = new Map<string, number>();
    for (const group of groups) {
      const entries = group.kind === "fold" ? group.entries : [group];
      for (const { line, offset } of entries) {
        if (line.kind !== "broken" && line.uuid !== undefined && !map.has(line.uuid)) {
          map.set(line.uuid, offset);
        }
      }
    }
    return map;
  }, [groups]);
  const rowOffset = useCallback((uuid: string) => rowOffsets.get(uuid), [rowOffsets]);
  usePositionLanding({
    sid,
    agent,
    currentPosition: shownPosition,
    currentFilter: null,
    timelineStatus: failure !== null ? "error" : model === null ? "loading" : "loaded",
    parsed,
    scrollRef,
    scrollHold,
    tracker: pin.tracker,
    rowOffset,
    openFoldsAt: folds.openFoldsAt,
    mountRevision: folds.mountRevision,
    seek: false,
    seekOlder: NOTHING_OLDER,
    onMissing: NO_MISSING_NOTICE,
  });
  const positionValue = useMemo<TimelinePosition>(
    () => ({ position: shownPosition, select: pin.selectPosition }),
    [shownPosition, pin.selectPosition],
  );
  const tailRef = useRef<HTMLDivElement>(null);
  const tailInView = useTailInView({ scrollRef, tailRef, content: groups });
  // ⤒ / ⤓ and ↓先頭に移動↓ are pressed: a short smooth move (DR-0056).
  const scrollToTop = () => scrollHold.toTop("user");
  const scrollToBottom = () => scrollHold.toBottom("user");
  return (
    <FileToolSidContext.Provider value={sid}>
      <TimelineAutoOpenContext.Provider value={AGY_AUTO_OPEN}>
        <FoldOpenContext.Provider value={folds.store}>
          <ItemRawContext.Provider value={model?.raw ?? null}>
            <TimelineScrollHoldContext.Provider value={scrollHold}>
              <TimelinePositionContext.Provider value={positionValue}>
                <div class="timeline-view" ref={scrollRef}>
                  <div class="tl-agent-header">
                    <span class="tl-agent-header-label" title={agyid}>
                      agy: {agyName(agyid)}
                      {conversation !== undefined ? ` ${agyEngineLabel(conversation)}` : ""}
                    </span>
                    <a class="tl-agent-header-back" href={timelineHref(sid)}>
                      親セッションへ戻る
                    </a>
                  </div>
                  <div class="tl-toolbar">
                    <ToolbarEdgeButtons onTop={scrollToTop} onBottom={scrollToBottom} />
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
                            <ItemRawToggle key={offset} offset={offset} uuid={line.uuid}>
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
                  <ToBottomPill
                    tailRef={tailRef}
                    tailInView={tailInView}
                    // No status lines at the bottom here (the session's mini
                    // panel is the session's own Timeline's).
                    bottomControlsInView={undefined}
                    onPress={scrollToBottom}
                  />
                </div>
              </TimelinePositionContext.Provider>
            </TimelineScrollHoldContext.Provider>
          </ItemRawContext.Provider>
        </FoldOpenContext.Provider>
      </TimelineAutoOpenContext.Provider>
    </FileToolSidContext.Provider>
  );
}
