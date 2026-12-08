// An agy conversation's Timeline (DR-0066): what the session that started it
// asked, and what agy did and answered, read from the transcript agy itself
// keeps (agy-transcript.ts) and drawn with the Timeline's own parts: the
// asker's request as an agent's spawn prompt is (a message from the parent,
// in the fold group; no person writes into a conversation the tool started),
// the fold group of thinking and tool cards, and the agent's bubbles. A tool's
// output agy cut short in its transcript is read whole from the daemon and
// shown in its card.
//
// It reads and moves as the session's own Timeline does, with the same hooks
// and parts:
// - the transcript is read as an agent's is (DR-0073 §11): the tail by
//   transcript_read, older pages by the buttons at the top (LoadOlder.tsx),
//   and the lines it grows by while it is open by transcript_subscribe
//   (useTranscriptLoader / useLiveTailSubscription with the `agyid`), into the
//   session's Timeline cache (the store's TimelineState of `sid`)
// - a step is a position (its `step_index`, the lines' `uuid`), selected by a
//   click and written last in the path, and landed on when the URL has one
//   (usePositionPin / usePositionLanding, DR-0073 §2〜§4); a position not in
//   the lines read falls back to the bottom, as on an agent's Timeline (no
//   `seek`, DR-0073 §8)
// - it opens at the bottom and follows the lines it grows by while the reader
//   is near the bottom (useStickToBottom); the toolbar's ⤒ ⤓ and the
//   ↓先頭に移動↓ below the view are ScrollButtons'.
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useApp } from "../../context.ts";
import { agyName } from "../../agy-note.ts";
import { agyTimelineLines, type StepOutput, truncatedOutputSteps } from "../../agy-transcript.ts";
import { anchorFoldGroups, anchorOf } from "../../fold-tree.ts";
import { timelineHref, type AgentRef } from "../../locator.ts";
import type { TimelineState } from "../../store.ts";
import { useScrollHold } from "../../useScrollHold.ts";
import {
  classifyBoundaryLine,
  groupTimelineLines,
  lineByteOffsets,
  rawTranscriptRowsFrom,
  utf8ByteLength,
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
import { LoadOlderButtons, useLoadOlder } from "./LoadOlder.tsx";
import { ItemRawToggle } from "./raw.tsx";
import { ToBottomPill, ToolbarEdgeButtons } from "./ScrollButtons.tsx";
import { useTranslationAvailability } from "./translation.ts";
import { useTailInView } from "./useItemInView.ts";
import { useLiveTailSubscription } from "./useLiveTailSubscription.ts";
import { usePositionLanding, usePositionPin } from "./usePositionPin.ts";
import { useStickToBottom } from "./useStickToBottom.ts";
import { useTimelineFolds } from "./useTimelineFolds.ts";
import { useTranscriptLoader } from "./useTranscriptLoader.ts";
import { defaultTimelineAutoOpen } from "../../timeline-auto-open.ts";

/** The folds open as an agent's Timeline opens them (DR-0073 §5・§12): an agy
 * conversation is one the session handed work to. There is no box to change
 * them here (§9). */
const AGY_AUTO_OPEN = { settings: defaultTimelineAutoOpen(true), revision: 0 };

/** Each Timeline line's raw step, for its jsonl toggle, keyed as the session's
 * own Timeline keys them (useTranscriptModel.ts): the lines read, by the byte
 * offset of each, and each Timeline line's key to the line it is drawn from. */
function rawLookup(
  raws: readonly string[],
  start: number,
  offsets: readonly number[],
  sources: readonly number[],
): ItemRawLookup {
  const rows = new Map(
    rawTranscriptRowsFrom(raws, lineByteOffsets(start, raws), raws.map(utf8ByteLength)).map(
      (row) => [row.offset, row],
    ),
  );
  const keyed = new Map<number, readonly number[]>();
  offsets.forEach((key, i) => keyed.set(key, [sources[i] ?? start]));
  return { rows, sources: keyed };
}

/** An agent's Timeline has no `seek=true` (DR-0073 §8): a position not in the
 * lines read is not searched for in older pages. */
const NOTHING_OLDER = () => Promise.resolve(null);
const NO_MISSING_NOTICE = () => {};

export function AgyTimeline({
  sid,
  agyid,
  conversation,
  timeline,
  active,
  visible,
}: {
  sid: string;
  agyid: string;
  /** The conversation as the session's status lists it; undefined while the
   * status is not in, or for a conversation it does not list. */
  conversation: AgyConversationSummary | undefined;
  /** The session's Timeline cache (the store's TimelineState of `sid`): the
   * conversation's transcript while its Timeline is open (the store resets it
   * when the agent the URL names changes). */
  timeline: TimelineState;
  /** Whether the session is the one on screen (Timeline's `active`): the
   * transcript is read and followed only then. */
  active: boolean;
  /** Whether the Timeline tab is on screen (Timeline's `visible`): shown again
   * at the head, it goes to the bottom. */
  visible: boolean;
}) {
  const { store, ws } = useApp();
  // URL の entry に新規に到達したか (戻る / 進む・リロードでは位置を書き換えない、DR-0075)。
  const entryArrivedAnew = useStoreState(store, (s) => s.entryArrivedAnew);
  const urlPosition = useStoreState(store, (s) =>
    s.currentSid === sid ? (s.timelinePosition ?? "head") : "head",
  );
  const agent = useMemo<AgentRef>(() => ({ agyid }), [agyid]);
  useLiveTailSubscription({ sid, active, agent, timeline });
  const loader = useTranscriptLoader({ sid, agent, active, timeline });
  const raws = timeline.lines;
  const start = timeline.start;
  // The whole outputs of the tool calls agy cut short, by the step they are
  // kept under, each asked once while the Timeline is open: agy writes a
  // step's output file once.
  const truncated = useMemo(() => truncatedOutputSteps(raws, agyid), [raws, agyid]);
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
    const { lines, offsets, sources, drawnAt } = agyTimelineLines(raws, agyid, outputs, start);
    return {
      lines,
      drawnAt,
      groups: groupTimelineLines(lines, offsets),
      raw: rawLookup(raws, start, offsets, sources),
    };
  }, [raws, start, agyid, outputs]);
  // The fold groups keep the keys they were drawn with when older lines join
  // them in front (DR-0073 §11): their open state and the scroll's anchor
  // stay. The keys of the last render are what the groups are kept at.
  const drawnFolds = useRef<ReadonlySet<number>>(new Set());
  const groups = useMemo(() => anchorFoldGroups(model.groups, drawnFolds.current), [model.groups]);
  useLayoutEffect(() => {
    drawnFolds.current = new Set(groups.flatMap((g) => (g.kind === "fold" ? [anchorOf(g)] : [])));
  }, [groups]);
  // A result step's position is landed on, and shown selected, at the card
  // of its call (DR-0073 §7). A click writes the call's step.
  const shownPosition = model.drawnAt.get(urlPosition) ?? urlPosition;
  const parsed = model.lines;
  const translationAvailability = useTranslationAvailability();
  const now = useNow();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const linesRef = useRef<HTMLDivElement | null>(null);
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
    end: timeline.end,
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
    timelineStatus: timeline.status,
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
    arrivedAnew: entryArrivedAnew,
  });
  const older = useLoadOlder({ loadOlder: loader.loadOlder, scrollRef, linesRef, scrollHold });
  const positionValue = useMemo<TimelinePosition>(
    () => ({ position: shownPosition, select: pin.selectPosition }),
    [shownPosition, pin.selectPosition],
  );
  const tailRef = useRef<HTMLDivElement>(null);
  const tailInView = useTailInView({ scrollRef, tailRef, content: groups });
  // ⤒ / ⤓ and ↓先頭に移動↓ are pressed: a short smooth move (DR-0056).
  const scrollToTop = () => scrollHold.toTop("user");
  const scrollToBottom = () => scrollHold.toBottom("user");
  // Read for the first time: nothing to draw yet (a page of older lines being
  // read keeps the lines read drawn), as the session's own Timeline.
  const firstRead =
    timeline.status === "idle" || (timeline.status === "loading" && parsed.length === 0);
  return (
    <FileToolSidContext.Provider value={sid}>
      <TimelineAutoOpenContext.Provider value={AGY_AUTO_OPEN}>
        <FoldOpenContext.Provider value={folds.store}>
          <ItemRawContext.Provider value={model.raw}>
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
                  {firstRead ? (
                    <p class="tl-loading">読み込み中…</p>
                  ) : (
                    <>
                      <LoadOlderButtons
                        timeline={timeline}
                        hidden={false}
                        pressed={older.pressed}
                        onLoad={(placement) => void older.load(placement)}
                      />
                      {timeline.status === "error" ? (
                        <ErrorView
                          mark="!"
                          tone="danger"
                          title="agy の transcript を読み込めませんでした"
                          detail={timeline.error}
                        />
                      ) : (
                        <div class="tl-lines" ref={linesRef}>
                          {groups.length === 0 ? (
                            <p class="tl-empty">(空の transcript)</p>
                          ) : (
                            groups.map((group) => {
                              if (group.kind === "fold") {
                                return (
                                  <MemoFoldGroup
                                    key={anchorOf(group)}
                                    entries={group.entries}
                                    {...(group.anchor !== undefined
                                      ? { anchor: group.anchor }
                                      : {})}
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
                    </>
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
