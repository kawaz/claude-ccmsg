// An agy conversation's Timeline (AgyTimeline): it reads agy's own transcript
// of the conversation from the daemon once it opens, and draws the request and
// the answer as bubbles with the tool cards folded between; a transcript that
// cannot be read says why.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import { AgyTimeline } from "../src/client/components/timeline/AgyTimeline.tsx";
import { withDom } from "./dom.ts";
import { FakeTranscriptWs, Mounted, SID, timelineStore } from "./timeline-harness.ts";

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

async function open(transcripts: ReadonlyMap<string, readonly string[]>) {
  const store = timelineStore();
  const ws = new FakeTranscriptWs(store);
  ws.agyTranscripts = new Map(transcripts);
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
    }),
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { root, ws };
}

describe("AgyTimeline", () => {
  test("reads the conversation's transcript and draws the request, the cards and the answer", async () => {
    const { root, ws } = await open(new Map([[AGYID, RAWS]]));
    expect(ws.agyTranscriptReads).toEqual([AGYID]);
    expect(root.querySelector(".tl-agent-header-label")?.textContent).toBe(
      "agy: agyid:0f1e2d3c (gemini-4-neon-high)",
    );
    expect(root.querySelector(".tl-bubble-right")?.textContent).toContain("README を添削して");
    expect(root.querySelector(".tl-bubble-assistant")?.textContent).toContain(
      "README を書き換えた",
    );
    const group = root.querySelector("details.tl-fold-group");
    expect(group).not.toBeNull();
    if (!(group instanceof HTMLDetailsElement)) throw new Error("expected the fold group");
    await act(() => {
      group.open = true;
      group.dispatchEvent(new Event("toggle"));
    });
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

  test("a transcript that cannot be read says why", async () => {
    const { root } = await open(new Map());
    expect(root.textContent).toContain("agy の transcript を読み込めませんでした");
    expect(root.textContent).toContain("transcript が無い");
  });
});
