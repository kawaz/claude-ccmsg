// A session's conversation with agy in its Timeline (DR-0066): the run and
// the response appended back are agent cards as SendMessage's are, a response
// kept in a file is read whole from the daemon, and the wake after it is not
// drawn.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { timelineAutoOpenStorageKey } from "../src/client/timeline-auto-open.ts";
import { useStoreState } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  AGYID,
  agyAnswerRow,
  agyCallRow,
  agyNoteRows,
  agyNoteText,
  agyTakenText,
  agyWakeRow,
} from "./agy-rows.ts";
import { stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { FakeTranscriptWs, Mounted, page, SID, timelineStore } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    timelineAutoOpenStorageKey(SID, undefined),
    JSON.stringify({ thinking: true, ccmsg: true, agent: true, edit: true, items: true }),
  );
  restores = [stubGlobal("navigation", { navigate() {} })];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

function TimelineOf() {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent: null,
    active: true,
    visible: true,
  });
}

async function openWith(
  lines: readonly string[],
  responses: ReadonlyMap<string, string> = new Map(),
): Promise<{ root: HTMLElement; ws: FakeTranscriptWs }> {
  const store = timelineStore();
  const ws = new FakeTranscriptWs(store);
  ws.agyResponses = new Map(responses);
  const root = await mounted.mount(store, ws.handle, h(TimelineOf, null));
  const read = ws.reads.at(-1);
  if (read === undefined) throw new Error("expected the initial read");
  await read.answer(page(lines));
  // The kept response's read settles after the first render.
  await act(async () => {
    await Promise.resolve();
  });
  return { root, ws };
}

const SENT = "00000000-0000-4000-8000-00000000a001";
const HELD = "00000000-0000-4000-8000-00000000a002";

/** A run of conversation `agyid` and its response; the kept responses read
 * are held across tests (module scope), so each test of one names its own. */
function exchange(response: string, agyid = AGYID): string[] {
  return [
    jsonl(userContentRow("agy に聞いて")),
    agyCallRow(
      { op: "run", model: "gemini-4-neon-high", effort: "high", prompt: "1+2 は?" },
      "tu_run",
    ),
    agyAnswerRow("tu_run", agyTakenText(agyid, 1)),
    jsonl(assistantContentRow([textBlock("頼んだ")])),
    ...agyNoteRows(
      agyNoteText(agyid, { seq: 1, at: "t", status: "SUCCESS", response }),
      SENT,
      HELD,
    ),
    agyWakeRow(),
    jsonl(assistantContentRow([textBlock("届いた")])),
  ];
}

/** The agent cards (open, as auto open A opens them). */
function agentCards(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".tl-bubble-agent")];
}

describe("agy in the Timeline", () => {
  test("the run and the response are agent cards, the wake is not drawn", async () => {
    const { root } = await openWith(exchange("3\n"));
    const cards = agentCards(root);
    expect(cards.map((card) => card.classList.contains("tl-bubble-agent-outbound"))).toEqual([
      true,
      false,
    ]);
    const [run, response] = cards;
    expect(run?.textContent).toContain("agyid:0f1e2d3c");
    expect(run?.textContent).toContain("(gemini-4-neon-high/high)");
    expect(run?.textContent).toContain("新しい会話");
    expect(run?.textContent).toContain("seq 1");
    expect(run?.textContent).toContain("1+2 は?");
    expect(response?.textContent).toContain("agyid:0f1e2d3c");
    expect(response?.textContent).toContain("SUCCESS");
    expect(response?.textContent).toContain("3");
    expect(root.textContent).not.toContain("Another Claude session sent a message");
  });

  test("a response kept in a file is read whole by its conversation and seq", async () => {
    const { root, ws } = await openWith(
      exchange("output is 7580 bytes, file: /state/agy/x/response-1.txt"),
      new Map([[`${AGYID}|1`, "全文の応答です"]]),
    );
    expect(ws.agyResponseReads).toEqual([{ agyid: AGYID, seq: 1 }]);
    expect(agentCards(root)[1]?.textContent).toContain("全文の応答です");
  });

  test("a kept response that cannot be read says so beside what the note said", async () => {
    const { root } = await openWith(
      exchange("output is 9000 bytes, file: /state/agy/x/response-1.txt", "unreadable"),
    );
    const text = agentCards(root)[1]?.textContent ?? "";
    expect(text).toContain("output is 9000 bytes");
    expect(text).toContain("全文を読めなかった");
  });
});
