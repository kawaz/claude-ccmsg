// An agy conversation's Timeline (AgyTimeline): it follows agy's own
// transcript of the conversation from the daemon while it is open, and draws
// the request and the answer as bubbles with the tool cards folded between;
// the lines the transcript grows by are drawn after; a transcript that cannot
// be read says why.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import { AgyTimeline } from "../src/client/components/timeline/AgyTimeline.tsx";
import { withDom } from "./dom.ts";
import { endOf, FakeTranscriptWs, Mounted, SID, timelineStore } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
afterEach(async () => {
  await mounted.unmount();
});

const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const RAWS = fs
  .readFileSync(path.join(import.meta.dir, "fixtures", "agy-transcript-full.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line !== "");

async function open(
  transcripts: ReadonlyMap<string, readonly string[]>,
  outputs: ReadonlyMap<string, string> = new Map(),
) {
  const store = timelineStore();
  const ws = new FakeTranscriptWs(store);
  ws.agyTranscripts = new Map(transcripts);
  ws.agyStepOutputs = new Map(outputs);
  const root = await mounted.mount(
    store,
    ws.handle,
    h(AgyTimeline, {
      sid: SID,
      agyid: AGYID,
      conversation: {
        agyid: AGYID,
        created_at: "2026-11-29T11:57:50.000Z",
        last_at: "2026-11-29T11:59:20.000Z",
        model: "gemini-4-neon-high",
        process: "none",
        pending: 0,
      },
      visible: true,
    }),
  );
  await ws.answerAgySubscribe();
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

describe("AgyTimeline", () => {
  test("reads the conversation's transcript and draws the request, the cards and the answer", async () => {
    const { root, ws } = await open(new Map([[AGYID, RAWS]]));
    // The daemon reads it for this session's Timeline (DR-0073 §10).
    expect(ws.agySubscribes.map((p) => [p.sid, p.agyid])).toEqual([[SID, AGYID]]);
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
    const { root, ws } = await open(
      new Map([[AGYID, raws]]),
      new Map([[`${AGYID}|2`, "Created At: x\nCommand output:\n./a\n./middle-of-the-list\n./z\n"]]),
    );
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
    const { root, store } = await open(new Map([[AGYID, first]]));
    expect(root.querySelector(".tl-bubble-assistant")).toBeNull();
    await act(() => {
      store.dispatch({
        type: "agy-transcript/tail",
        agyid: AGYID,
        lines: grown,
        start: endOf(first, 0),
        end: endOf(grown, endOf(first, 0)),
      });
    });
    expect(root.querySelector(".tl-bubble-assistant")?.textContent).toContain("出し終えた");
    await openAll(root);
    expect(root.textContent).toContain("files-listed");
  });

  test("lines that do not start where the drawn ones end are not drawn", async () => {
    const first = [JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "一覧を出して" })];
    const { root, store } = await open(new Map([[AGYID, first]]));
    await act(() => {
      store.dispatch({
        type: "agy-transcript/tail",
        agyid: AGYID,
        lines: [JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "飛んだ" })],
        start: endOf(first, 0) + 10,
        end: endOf(first, 0) + 60,
      });
    });
    expect(root.textContent).not.toContain("飛んだ");
  });

  test("closing it stops following and lets its lines go", async () => {
    const { ws, store } = await open(new Map([[AGYID, RAWS]]));
    expect(store.getState().agyTranscripts.has(AGYID)).toBe(true);
    await mounted.unmount();
    expect(ws.agyUnsubscribes).toEqual([AGYID]);
    expect(store.getState().agyTranscripts.has(AGYID)).toBe(false);
  });

  test("a new connection follows it again", async () => {
    const { ws, store } = await open(new Map([[AGYID, RAWS]]));
    await act(() => {
      store.dispatch({ type: "conn/status", status: "disconnected" });
    });
    expect(ws.agyUnsubscribes).toEqual([AGYID]);
    await act(() => {
      store.dispatch({ type: "conn/status", status: "connected" });
    });
    expect(ws.agySubscribes.map((p) => p.agyid)).toEqual([AGYID, AGYID]);
  });

  test("a transcript that cannot be read says why", async () => {
    const { root } = await open(new Map());
    expect(root.textContent).toContain("agy の transcript を読み込めませんでした");
    expect(root.textContent).toContain("transcript が無い");
  });
});
