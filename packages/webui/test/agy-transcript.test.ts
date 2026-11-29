// agy's own transcript of a conversation read into the Timeline's model
// (agy-transcript.ts): the asker's request and agy's answer as bubbles, its
// thinking, each tool call as the card of the tool it is like with the result
// that answered it, and what agy's harness added as folds. The fixture is a
// shortened, anonymized copy of a real transcript_full.jsonl.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { agyTimelineLines } from "../src/client/agy-transcript.ts";
import {
  classifyBoundaryLine,
  groupTimelineLines,
  type ParsedLine,
  type Segment,
} from "../src/client/transcript-model.ts";

const RAWS = fs
  .readFileSync(path.join(import.meta.dir, "fixtures", "agy-transcript-full.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line !== "");

function segmentsOf(lines: readonly ParsedLine[]): Segment[] {
  return lines.flatMap((line) => (line.kind === "turn" ? line.segments : []));
}

describe("agyTimelineLines", () => {
  const { lines, offsets, steps } = agyTimelineLines(RAWS);

  test("one key and one step per line, the keys unique", () => {
    expect(offsets).toHaveLength(lines.length);
    expect(steps).toHaveLength(lines.length);
    expect(new Set(offsets).size).toBe(offsets.length);
  });

  test("the request and the answer are the two bubbles, the rest folds between", () => {
    const groups = groupTimelineLines(lines, offsets);
    expect(
      groups.map((g) => (g.kind === "fold" ? "fold" : classifyBoundaryLine(g.line)?.kind)),
    ).toEqual(["user-prompt", "fold", "assistant-response"]);
    const [request] = segmentsOf(lines);
    expect(request).toEqual({
      kind: "text",
      role: "user",
      text: "README を添削して、直接書き換えてください。\n\n- 対象: README.md",
    });
  });

  test("run_command is a Bash card with its output, read_file a Read card of the file", () => {
    const segments = segmentsOf(lines);
    expect(segments.find((s) => s.kind === "bash-use")).toEqual({
      kind: "bash-use",
      toolUseId: "1-0",
      command: "ls -la",
      description: "List repository files",
      background: false,
      result: {
        text: "Command exited with code 0.\n\nCommand output:\nREADME.md\npackage.json\n",
        isError: false,
      },
      hasResult: true,
    });
    expect(segments.find((s) => s.kind === "file-read")).toEqual({
      kind: "file-read",
      toolUseId: "1-1",
      path: "/work/repo/README.md",
      offset: 1,
      limit: 3,
      result: { kind: "text", content: "# repo\n\nA tool that does one thing." },
    });
  });

  test("write_file and edit_file are Write and Edit cards, a failed one with its error after", () => {
    const kinds = segmentsOf(lines).map((s) => s.kind);
    expect(kinds).toContain("thinking");
    const write = segmentsOf(lines).find((s) => s.kind === "file-write");
    expect(write).toEqual({
      kind: "file-write",
      path: "/work/repo/README.md",
      content: "# repo\n\nDoes one thing well.\n",
    });
    const edit = lines.find(
      (l) => l.kind === "turn" && l.segments.some((s) => s.kind === "file-edit"),
    );
    expect(edit?.kind === "turn" ? edit.segments : []).toEqual([
      {
        kind: "file-edit",
        path: "/work/repo/package.json",
        oldString: '"version": "1.0.0"',
        newString: '"version": "1.0.1"',
      },
      {
        kind: "tool-result",
        toolUseId: "4-1",
        isError: true,
        text: "Encountered error in step execution: target content not found",
      },
    ]);
  });

  test("a tool with no card of its own is the generic card with its result", () => {
    expect(segmentsOf(lines).find((s) => s.kind === "tool-use")).toEqual({
      kind: "tool-use",
      toolUseId: "7-0",
      name: "manage_task",
      input: { Action: "complete" },
      result: { text: "Task marked complete.", isError: false },
    });
  });

  test("what agy's harness added is a fold of its own, and no result stands alone", () => {
    const metas = lines.flatMap((l) => (l.kind === "meta" ? [l.summary] : []));
    expect(metas).toEqual(["SYSTEM_MESSAGE"]);
  });

  test("a line that is not a step reads as unreadable", () => {
    const read = agyTimelineLines(["not json"]);
    expect(read.lines.map((l) => l.kind)).toEqual(["broken"]);
  });

  test("calls whose results never came keep no result", () => {
    const [call] = RAWS;
    const planner = RAWS[1] ?? "";
    const read = agyTimelineLines([call ?? "", planner]);
    const bash = segmentsOf(read.lines).find((s) => s.kind === "bash-use");
    expect(bash?.kind === "bash-use" ? bash.result : "missing").toBeNull();
  });
});
