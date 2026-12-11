// Where the mark of the time since the last turn at the end of the Timeline
// counts from (DR-0054 §4), mounted in a Timeline: the last row of the
// conversation, not the rows Claude Code writes as the process stops and the
// new one starts (a restart, by a person or the daemon, or a resume without a
// prompt), so the time after a restart is the time since the conversation
// last moved. A row of the conversation after the start counts from there.
// The pure rule is fixed in last-conversation-time.test.ts.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { SessionStatusSnapshot } from "@ccmsg/protocol";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import type { Store } from "../src/client/useStore.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { withDom } from "./dom.ts";
import {
  assistantContentRow,
  attachmentRow,
  line as jsonl,
  metadataRow,
  queueOperationRow,
  systemRow,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  endOf,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
  uuidOf,
} from "./timeline-harness.ts";

withDom();

const ANSWERED = "2027-01-12T12:00:00.000Z";
/** 14h35m after the answer. */
const STARTED = "2027-01-13T02:35:00.000Z";
const IDLE: SessionStatusSnapshot = {
  todos: [],
  workflows: [],
  background: [],
  turn: { state: "idle", since: STARTED },
};

const TURN = [
  jsonl(
    userContentRow("question 1", { uuid: uuidOf("u", 1), timestamp: "2027-01-12T11:59:00.000Z" }),
  ),
  jsonl(
    assistantContentRow([textBlock("answer 1")], { uuid: uuidOf("a", 1), timestamp: ANSWERED }),
  ),
  jsonl(systemRow({ timestamp: ANSWERED })),
];

const NOTICE =
  "<task-notification>\n<task-id>b0000001</task-id>\n<status>stopped</status>\n<summary>a task</summary>\n</task-notification>";

const SESSION_START_HOOK = jsonl(
  attachmentRow(
    {
      type: "hook_success",
      hookName: "SessionStart:resume",
      hookEvent: "SessionStart",
      toolUseID: "t",
      content: "",
      command: "hook.sh",
      exitCode: 0,
      durationMs: 5,
      stdout: "",
      stderr: "",
    },
    { timestamp: STARTED },
  ),
);

/** A restart's rows: the stopping process queues the notice of a task it
 * kills, the new one runs its SessionStart hook and keeps the notice of the
 * tasks it found stopped in the transcript only. */
const RESTART = [
  jsonl(
    queueOperationRow({
      operation: "enqueue",
      content: NOTICE.replace("stopped", "killed"),
      timestamp: STARTED,
    }),
  ),
  jsonl(queueOperationRow({ operation: "dequeue", timestamp: STARTED })),
  SESSION_START_HOOK,
  jsonl(
    userContentRow(NOTICE, {
      timestamp: STARTED,
      origin: { kind: "task-notification" },
      promptSource: "system",
      queueTranscriptOnly: true,
    }),
  ),
  jsonl(metadataRow("last-prompt", { lastPrompt: "question 1" })),
];

const mounted = new Mounted();

beforeEach(() => {
  localStorage.clear();
  // 5 minutes after the start: the mark's clock is the one it read when it
  // was drawn.
  setSystemTime(Date.parse(STARTED) + 5 * 60_000);
});
afterEach(async () => {
  await mounted.unmount();
  setSystemTime();
});

function TimelineOf() {
  const { store } = useApp();
  const sessionTree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (sessionTree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: sessionTree.timeline,
    search: sessionTree.timelineSearch,
    sessionStatus: IDLE,
    agent: null,
    active: true,
    visible: true,
  });
}

async function open(rows: readonly string[]): Promise<{ root: HTMLElement; store: Store }> {
  const store = timelineStore();
  const ws = new FakeTranscriptWs(store);
  const root = await mounted.mount(store, ws.handle, h(TimelineOf, {}));
  await ws.lastRead().answer(page(rows));
  return { root, store };
}

/** The mark's time in brackets (`14h35m`), or null with no mark. */
function idleDetail(root: HTMLElement): string | null {
  const mark = root.querySelector<HTMLElement>("[data-tl-marker='idle']");
  if (mark === null) return null;
  return mark.querySelector(".tl-elapsed-label")?.getAttribute("data-detail") ?? "";
}

describe("the time since the last turn after a restart", () => {
  test("counts from the last row of the conversation, not the restart's rows", async () => {
    const { root } = await open([...TURN, ...RESTART]);
    expect(idleDetail(root)).toBe("14h40m");
  });

  // The daemon's restart of a stale session (DR-0079): no prompt, so the new
  // process writes its SessionStart hook's record and no turn.
  test("counts from the last row of the conversation after a resume without a prompt", async () => {
    const { root } = await open([...TURN, SESSION_START_HOOK]);
    expect(idleDetail(root)).toBe("14h40m");
  });

  test("a row of the conversation after the start counts from there", async () => {
    const rows = [...TURN, ...RESTART];
    const { root, store } = await open(rows);
    // 3m20s before the mark's clock (5 minutes after the start).
    const prompted = new Date(Date.parse(STARTED) + 100_000).toISOString();
    const end = endOf(rows, 0);
    const lines = [
      jsonl(userContentRow("question 2", { uuid: uuidOf("u", 2), timestamp: prompted })),
      jsonl(
        assistantContentRow([textBlock("answer 2")], { uuid: uuidOf("a", 2), timestamp: prompted }),
      ),
    ];
    const next = endOf(lines, end);
    await act(() => {
      store.dispatch({ type: "timeline/tail", sid: SID, lines, start: end, end: next, size: next });
    });
    expect(idleDetail(root)).toBe("3m20s");
  });
});
