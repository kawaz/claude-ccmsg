// An agy conversation's Timeline (AgyTimeline): it reads agy's own transcript
// of the conversation as an agent's Timeline reads its transcript (DR-0073
// §11): the tail by transcript_read with the `agyid`, older pages by the
// buttons at the top, and the lines it grows by while it is open by
// transcript_subscribe with the `agyid`. It draws the request and the answer
// as bubbles with the tool cards folded between; the lines the transcript
// grows by are drawn after; a transcript that cannot be read says why.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { AgyConversationSummary } from "@ccmsg/protocol";
import { AgyTimeline } from "../src/client/components/timeline/AgyTimeline.tsx";
import { useApp } from "../src/client/context.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { withDom } from "./dom.ts";
import { endOf, FakeTranscriptWs, Mounted, page, SID, timelineStore } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
afterEach(async () => {
  await mounted.unmount();
});

const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const AGENT = { agyid: AGYID };
const RAWS = fs
  .readFileSync(path.join(import.meta.dir, "fixtures", "agy-transcript-full.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line !== "");
const CONVERSATION: AgyConversationSummary = {
  agyid: AGYID,
  created_at: "2026-11-29T11:57:50.000Z",
  last_at: "2026-11-29T11:59:20.000Z",
  model: "gemini-4-neon-high",
  process: "none",
  pending: 0,
};

/** The conversation's Timeline over the session's Timeline cache, as
 * TimelinePanes draws it. */
function AgyTimelineOf() {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(AgyTimeline, {
    sid: SID,
    agyid: AGYID,
    conversation: CONVERSATION,
    timeline: tree.timeline,
    active: true,
    visible: true,
  });
}

/** Opens the conversation's Timeline and answers its first read with `lines`
 * from byte `start` (the tail of a transcript `start` bytes longer). */
async function open(
  lines: readonly string[],
  options: { outputs?: ReadonlyMap<string, string>; start?: number } = {},
) {
  const store = timelineStore({ agent: AGENT });
  const ws = new FakeTranscriptWs(store);
  ws.agyStepOutputs = new Map(options.outputs ?? []);
  const root = await mounted.mount(store, ws.handle, h(AgyTimelineOf, {}));
  await ws.lastRead().answer(page(lines, options.start ?? 0));
  return { root, ws, store };
}

/** Each `details` of the Timeline opened, the ones inside opened ones too. */
async function openAll(root: HTMLElement): Promise<void> {
  for (let round = 0; round < 2; round++) {
    for (const details of root.querySelectorAll("details")) {
      await act(() => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
    }
  }
}

function olderButtons(root: HTMLElement): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>(".tl-load-older > button")];
}

function step(index: number, content: string): string {
  return JSON.stringify({ step_index: index, type: "PLANNER_RESPONSE", content });
}

describe("AgyTimeline", () => {
  test("reads the conversation's transcript and draws the request, the cards and the answer", async () => {
    const { root, ws } = await open(RAWS);
    // The tail is read and the transcript followed for this session's
    // Timeline, named by the conversation's agyid (DR-0073 §10・§11).
    expect(ws.reads.map((read) => [read.sid, read.opts])).toEqual([[SID, { agyid: AGYID }]]);
    expect(ws.agentSubscribes).toEqual([{ sid: SID, agent: { agyid: AGYID } }]);
    expect(root.querySelector(".tl-agent-header-label")?.textContent).toBe(
      "agy: agyid:0f1e2d3c (gemini-4-neon-high)",
    );
    // The request: the agent card from the parent, in the fold group. An agent's
    // Timeline opens no agent communication by default (DR-0073 §5・§9), but its
    // request opens by default (§12), so the group and the request's card
    // start open.
    expect(root.querySelector(".tl-bubble-right")).toBeNull();
    expect(root.querySelector(".tl-bubble-assistant")?.textContent).toContain(
      "README を書き換えた",
    );
    const group = root.querySelector("details.tl-fold-group");
    expect(group).not.toBeNull();
    if (!(group instanceof HTMLDetailsElement)) throw new Error("expected the fold group");
    expect(group.open).toBe(true);
    const fold = root.querySelector(".tl-fold-group-body .tl-agent-fold");
    expect(fold?.hasAttribute("open")).toBe(true);
    expect(fold?.querySelector(".tl-bubble-agent-inbound")?.textContent).toContain(
      "README を添削して",
    );
    await openAll(root);
    expect(fold?.querySelector(".tl-fold-label")?.textContent).toBe("spawn prompt ← 親");
    const card = fold?.querySelector(".tl-bubble-agent-inbound");
    expect(card?.textContent).toContain("README を添削して");
    const labels = [...root.querySelectorAll(".tl-fold-group-body summary")].map(
      (s) => s.textContent,
    );
    expect(labels.some((l) => l?.includes("Bash List repository files"))).toBe(true);
    expect(labels.some((l) => l?.includes("Read /work/repo/README.md:1-3"))).toBe(true);
    expect(labels.some((l) => l?.includes("Write /work/repo/README.md"))).toBe(true);
    expect(labels.some((l) => l?.includes("Edit /work/repo/package.json"))).toBe(true);
    expect(labels.some((l) => l?.includes("tool_use: manage_task"))).toBe(true);
    expect(labels.some((l) => l?.includes("SYSTEM_MESSAGE"))).toBe(true);
  });

  test("a tool's output agy cut short is read whole and shown in its card", async () => {
    const file = `file:///home/u/.gemini/antigravity-cli/brain/${AGYID}/.system_generated/steps/2/output.txt`;
    const raws = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "一覧を出して" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "find .", toolSummary: "List" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        content: `Created At: x\nThe tool's output was truncated due to being too long. You can find the full output in a file at ${file}.\n\nHere is a preview:\n./a\n`,
      }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "出した" }),
    ];
    const { root, ws } = await open(raws, {
      outputs: new Map([
        [`${AGYID}|2`, "Created At: x\nCommand output:\n./a\n./middle-of-the-list\n./z\n"],
      ]),
    });
    expect(ws.agyStepOutputReads).toEqual([{ sid: SID, agyid: AGYID, step: 2 }]);
    await openAll(root);
    expect(root.textContent).toContain("./middle-of-the-list");
    expect(root.textContent).not.toContain("Here is a preview");
  });

  test("the lines the transcript grows by are drawn after, and a tool's result fills its card", async () => {
    const first = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "一覧を出して" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "ls", toolSummary: "List" } }],
      }),
    ];
    const grown = [
      JSON.stringify({ step_index: 2, type: "GENERIC", content: "Command output:\nfiles-listed" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "出し終えた" }),
    ];
    const { root, store } = await open(first);
    expect(root.querySelector(".tl-bubble-assistant")).toBeNull();
    const end = endOf(grown, endOf(first, 0));
    await act(() => {
      store.dispatch({
        type: "timeline/tail",
        sid: SID,
        agent: AGENT,
        lines: grown,
        start: endOf(first, 0),
        end,
        size: end,
      });
    });
    expect(root.querySelector(".tl-bubble-assistant")?.textContent).toContain("出し終えた");
    await openAll(root);
    expect(root.textContent).toContain("files-listed");
  });

  // Lines that do not continue the ones read are not drawn: the cache reads on
  // from where it ends (transcript_read's `after`), as the session's own
  // Timeline does (DR-0009 addendum).
  test("lines that do not start where the drawn ones end are not drawn, and the rest is read by after", async () => {
    const first = [JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "一覧を出して" })];
    const { root, store, ws } = await open(first);
    await act(() => {
      store.dispatch({
        type: "timeline/tail",
        sid: SID,
        agent: AGENT,
        lines: [step(5, "飛んだ")],
        start: endOf(first, 0) + 10,
        end: endOf(first, 0) + 60,
        size: endOf(first, 0) + 60,
      });
    });
    expect(root.textContent).not.toContain("飛んだ");
    expect(ws.lastRead().opts).toEqual({ agyid: AGYID, after: endOf(first, 0) });
  });

  test("closing it stops following", async () => {
    const { ws } = await open(RAWS);
    await mounted.unmount();
    expect(ws.agentUnsubscribes).toEqual([{ sid: SID, agent: { agyid: AGYID } }]);
  });

  // The session's Timeline cache holds the conversation's lines while the URL
  // names it: leaving for the session's own Timeline drops them (the store's
  // applyLocatorChanged, as for an agent's).
  test("leaving it for the session's own Timeline lets its lines go", async () => {
    const { store } = await open(RAWS);
    expect(store.getState().sessionTrees.get(SID)?.timeline.lines).toHaveLength(RAWS.length);
    // TimelinePanes draws the session's own Timeline in its place.
    await mounted.unmount();
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    expect(store.getState().sessionTrees.get(SID)?.timeline.status).toBe("idle");
    expect(store.getState().sessionTrees.get(SID)?.timeline.lines).toEqual([]);
  });

  test("a new connection follows it again", async () => {
    const { ws, store } = await open(RAWS);
    await act(() => {
      store.dispatch({ type: "conn/status", status: "disconnected" });
    });
    expect(ws.agentUnsubscribes).toEqual([{ sid: SID, agent: { agyid: AGYID } }]);
    await act(() => {
      store.dispatch({ type: "conn/status", status: "connected" });
    });
    expect(ws.agentSubscribes.map((s) => s.agent)).toEqual([{ agyid: AGYID }, { agyid: AGYID }]);
  });

  test("a transcript that cannot be read says why", async () => {
    const store = timelineStore({ agent: AGENT });
    const ws = new FakeTranscriptWs(store);
    const root = await mounted.mount(store, ws.handle, h(AgyTimelineOf, {}));
    await ws.lastRead().answer({
      ok: false,
      error: { code: "not_found", msg: `agyid ${AGYID} の transcript が無い` },
    });
    expect(root.textContent).toContain("agy の transcript を読み込めませんでした");
    expect(root.textContent).toContain("transcript が無い");
  });
});

// DR-0073 §11 (kawaz 2026-12-08): the conversation's Timeline does not read the
// whole transcript. It reads the tail, as the session's own Timeline does, and
// has the same buttons at the top to read older pages.
describe("AgyTimeline's older pages (DR-0073 §11)", () => {
  const OLDER = [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "見て" }),
    step(1, "答え 1"),
    step(2, "答え 2"),
  ];
  const TAIL = [step(3, "答え 3"), step(4, "答え 4")];
  const TAIL_START = endOf(OLDER, 0);

  test("a tail that does not start the transcript has the session Timeline's buttons, which read older by before", async () => {
    const { root, ws } = await open(TAIL, { start: TAIL_START });
    expect(root.textContent).toContain("答え 4");
    expect(root.textContent).not.toContain("答え 2");
    expect(olderButtons(root).map((button) => button.textContent)).toEqual([
      "↑過去分を上に読み込む↑",
      "↓過去分を下に読み込む↓",
    ]);
    const [above] = olderButtons(root);
    await act(() => above?.click());
    expect(ws.lastRead().opts).toEqual({ agyid: AGYID, before: TAIL_START });
    // Pressed: both disabled, the pressed one says it is reading.
    expect(olderButtons(root).map((button) => [button.disabled, button.textContent])).toEqual([
      [true, "読み込み中…"],
      [true, "↓過去分を下に読み込む↓"],
    ]);
    await ws.lastRead().answer(page(OLDER, 0));
    // The older page is drawn before the tail, and the transcript's start is
    // reached: no buttons.
    const text = root.textContent ?? "";
    expect(text.indexOf("答え 2")).toBeGreaterThan(-1);
    expect(text.indexOf("答え 2")).toBeLessThan(text.indexOf("答え 3"));
    expect(olderButtons(root)).toEqual([]);
  });

  test("a tail that starts the transcript has no buttons", async () => {
    const { root } = await open([...OLDER, ...TAIL]);
    expect(root.querySelector(".tl-load-older")).toBeNull();
  });

  // The items drawn keep their keys when the older page is read in front: a
  // fold opened by the reader stays open (keys by byte offset, as the session's
  // own Timeline keys its lines).
  test("an item drawn before the older page keeps its state after it", async () => {
    const tail = [
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        thinking: "考える",
        tool_calls: [{ name: "manage_task", args: {} }],
      }),
      step(4, "答え 4"),
    ];
    const { root, ws } = await open(tail, { start: TAIL_START });
    const group = root.querySelector("details.tl-fold-group");
    if (!(group instanceof HTMLDetailsElement)) throw new Error("expected the fold group");
    expect(group.open).toBe(false);
    await act(() => {
      group.open = true;
      group.dispatchEvent(new Event("toggle"));
    });
    await act(() => olderButtons(root)[0]?.click());
    await ws.lastRead().answer(page(OLDER, 0));
    const groups = [...root.querySelectorAll("details.tl-fold-group")];
    const same = groups.find((g) => g.textContent?.includes("manage_task"));
    expect(same).toBe(group);
    expect(group.open).toBe(true);
  });

  // DR-0073 §11: 過去分の末尾が fold の行で、窓の先頭の fold の群と結合する場合も、群は
  // 描画済みの key のまま残り、読み手の開閉が保持される。
  test("a fold group that the older page's fold lines join in front keeps its state", async () => {
    const thinking = (index: number, text: string) =>
      JSON.stringify({ step_index: index, type: "PLANNER_RESPONSE", thinking: text });
    const older = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "見て" }),
      thinking(1, "前の考え"),
    ];
    const tail = [thinking(2, "後の考え"), step(3, "答え 3")];
    const { root, ws } = await open(tail, { start: endOf(older, 0) });
    const group = root.querySelector("details.tl-fold-group");
    if (!(group instanceof HTMLDetailsElement)) throw new Error("expected the fold group");
    const opened = !group.open;
    await act(() => {
      group.open = opened;
      group.dispatchEvent(new Event("toggle"));
    });
    await act(() => olderButtons(root)[0]?.click());
    await ws.lastRead().answer(page(older, 0));
    const groups = [...root.querySelectorAll("details.tl-fold-group")];
    expect(groups).toHaveLength(1);
    expect(groups[0]).toBe(group);
    expect(group.open).toBe(opened);
  });
});
