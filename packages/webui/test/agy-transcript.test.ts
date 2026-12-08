// agy's own transcript of a conversation read into the Timeline's model
// (agy-transcript.ts): the asker's request and agy's answer as bubbles, its
// thinking, each tool call as the card of the tool it is like with the result
// that answered it, and what agy's harness added as folds. The fixture is a
// shortened, anonymized copy of a real transcript_full.jsonl.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  agyTimelineLines,
  truncatedOutputStep,
  truncatedOutputSteps,
} from "../src/client/agy-transcript.ts";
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
const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";

function segmentsOf(lines: readonly ParsedLine[]): Segment[] {
  return lines.flatMap((line) => (line.kind === "turn" ? line.segments : []));
}

describe("agyTimelineLines", () => {
  const { lines, offsets, sources } = agyTimelineLines(RAWS, AGYID);

  test("one key and one source line per line, the keys unique", () => {
    expect(offsets).toHaveLength(lines.length);
    expect(sources).toHaveLength(lines.length);
    expect(new Set(offsets).size).toBe(offsets.length);
  });

  // DR-0073 §11: the Timeline reads the tail and pages older. A line's key is
  // the byte offset of its step's line (plus its place among the step's
  // lines), so the lines of the tail keep their keys when the older lines are
  // read in front, as the session's own Timeline keys its lines.
  test("the keys are byte offsets: the tail's lines keep them when older lines are read in front", () => {
    const raws = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "見て" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "見た" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        thinking: "考える",
        content: "答える",
        tool_calls: [{ name: "manage_task", args: {} }],
      }),
    ];
    const whole = agyTimelineLines(raws, AGYID);
    const tailStart = new TextEncoder().encode(`${raws[0]}\n${raws[1]}\n`).length;
    const tail = agyTimelineLines(raws.slice(2), AGYID, new Map(), tailStart);
    expect(tail.offsets).toEqual([tailStart, tailStart + 1, tailStart + 2]);
    expect(whole.offsets.slice(-3)).toEqual(tail.offsets);
    expect(tail.sources).toEqual([tailStart, tailStart, tailStart]);
    // Step 1's words are its second place (after its thinking, which it has none of).
    expect(whole.offsets.slice(0, 2)).toEqual([
      0,
      new TextEncoder().encode(`${raws[0]}\n`).length + 1,
    ]);
  });

  test("an empty line is not drawn", () => {
    const read = agyTimelineLines(
      ["", JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "見て" })],
      AGYID,
    );
    expect(read.lines.map((line) => line.kind)).toEqual(["turn"]);
    expect(read.offsets).toEqual([1]);
  });

  // DR-0073 §2: a line's position on the Timeline is its step's step_index,
  // the same for every line of one step; a line that is not a step has none.
  test("each line is at its step's step_index, a line that does not read at none", () => {
    const raws = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "見て" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "考える",
        content: "見る",
        tool_calls: [{ name: "manage_task", args: {} }],
      }),
      "{not json",
      JSON.stringify({ step_index: 3, type: "SYSTEM_MESSAGE", content: "added" }),
    ];
    const read = agyTimelineLines(raws, AGYID);
    expect(read.lines.map((line) => (line.kind === "broken" ? null : line.uuid))).toEqual([
      "0",
      "1",
      "1",
      "1",
      null,
      "3",
    ]);
    expect(lines.every((line) => line.kind === "broken" || line.uuid !== undefined)).toBe(true);
  });

  // step_index は 0 以上の整数。それ以外の行は読めない行として表示する。
  test("a step_index that is not a whole number from 0 reads as unreadable", () => {
    const raws = [
      JSON.stringify({ step_index: -1, type: "USER_INPUT", content: "x" }),
      JSON.stringify({ step_index: 1.5, type: "USER_INPUT", content: "x" }),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "x" }),
    ];
    expect(agyTimelineLines(raws, AGYID).lines.map((line) => line.kind)).toEqual([
      "broken",
      "broken",
      "turn",
    ]);
  });

  // DR-0073 §7: 結果の step (GENERIC) は呼び出しのカードに統合されるため、その
  // 位置はカードの呼び出し側の step で表示する。
  test("a result step is drawn at its call's step", () => {
    const raws = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "manage_task", args: {} },
          { name: "manage_task", args: {} },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", content: "a" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", content: "b" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", content: "応答の無い結果" }),
    ];
    const { drawnAt, lines: drawn } = agyTimelineLines(raws, AGYID);
    expect([...drawnAt]).toEqual([
      ["2", "1"],
      ["3", "1"],
    ]);
    // 呼び出しの無い結果は、自分の位置の行として表示する。
    expect(drawn.some((line) => line.kind === "meta" && line.uuid === "4")).toBe(true);
  });

  // The request is the calling session's, not a person's prompt: it is drawn
  // as an agent's spawn prompt is, in the fold group before the answer
  // (kawaz 2026-11-30).
  test("the request is a spawn prompt in the fold; the answer is the bubble after it", () => {
    const groups = groupTimelineLines(lines, offsets);
    expect(
      groups.map((g) => (g.kind === "fold" ? "fold" : classifyBoundaryLine(g.line)?.kind)),
    ).toEqual(["fold", "assistant-response"]);
    const first = lines[0];
    expect(first?.kind === "turn" ? first.userMessageKind : undefined).toBe("spawn-prompt");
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
    const read = agyTimelineLines(["not json"], AGYID);
    expect(read.lines.map((l) => l.kind)).toEqual(["broken"]);
  });

  test("calls whose results never came keep no result", () => {
    const [call] = RAWS;
    const planner = RAWS[1] ?? "";
    const read = agyTimelineLines([call ?? "", planner], AGYID);
    const bash = segmentsOf(read.lines).find((s) => s.kind === "bash-use");
    expect(bash?.kind === "bash-use" ? bash.result : "missing").toBeNull();
  });
});

/** A run_command whose output agy cut short (as agy writes it: the time lines,
 * the note naming the file, then a preview), at step 2 of conversation
 * `agyid`. */
function truncatedRun(agyid: string): string[] {
  const file = `file:///home/u/.gemini/antigravity-cli/brain/${agyid}/.system_generated/steps/2/output.txt`;
  return [
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args: { CommandLine: "find .", toolSummary: "List" } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content:
        "Created At: 2026-11-29T20:57:54+09:00\nCompleted At: 2026-11-29T20:57:56+09:00\n" +
        `The tool's output was truncated due to being too long. You can find the full output in a file at ${file}.\n\n` +
        "Here is a preview with the middle of the output truncated:\n./a\n...\n./z\n",
    }),
  ];
}

const WHOLE =
  "Created At: 2026-11-29T20:57:54+09:00\nCompleted At: 2026-11-29T20:57:56+09:00\n" +
  "Command exited with code 0.\n\nCommand output:\n./a\n./b\n./z\n";

describe("a tool's output agy cut short", () => {
  test("names the step whose file keeps it, for this conversation only", () => {
    const raws = truncatedRun(AGYID);
    expect(truncatedOutputSteps(raws, AGYID)).toEqual([2]);
    expect(truncatedOutputSteps(raws, "another")).toEqual([]);
    expect(truncatedOutputSteps(RAWS, AGYID)).toEqual([]);
    expect(truncatedOutputStep("Command output:\nok", AGYID)).toBeNull();
  });

  test("the card shows the whole output once read, the preview till then", () => {
    const raws = truncatedRun(AGYID);
    const bashOf = (lines: readonly ParsedLine[]) => {
      const bash = segmentsOf(lines).find((s) => s.kind === "bash-use");
      return bash?.kind === "bash-use" ? bash.result?.text : undefined;
    };
    expect(bashOf(agyTimelineLines(raws, AGYID).lines)).toContain("Here is a preview");
    const read = agyTimelineLines(raws, AGYID, new Map([[2, { kind: "text", text: WHOLE }]]));
    expect(bashOf(read.lines)).toBe(
      "Command exited with code 0.\n\nCommand output:\n./a\n./b\n./z\n",
    );
  });

  test("an output that could not be read keeps the preview and says why", () => {
    const read = agyTimelineLines(
      truncatedRun(AGYID),
      AGYID,
      new Map([[2, { kind: "failed", reason: "出力が無い" }]]),
    );
    const bash = segmentsOf(read.lines).find((s) => s.kind === "bash-use");
    const text = bash?.kind === "bash-use" ? (bash.result?.text ?? "") : "";
    expect(text).toContain("Here is a preview");
    expect(text).toContain("(全文を読めなかった: 出力が無い)");
  });
});

describe("agy's subagents and messages", () => {
  const PARENT = "9f07c950-5307-4049-9f85-7af67b67a202";
  const raws = [
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { Role: "Go Reviewer", TypeName: "research", Prompt: "Go の実装を読んで" },
        },
        { name: "send_message", args: { Recipient: PARENT, Message: "読み終えた" } },
        { name: "send_message", args: { Recipient: PARENT } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      content:
        'Created At: x\nCompleted At: y\nCreated the following subagent:\n{"conversationId": "4c679802"}',
    }),
    JSON.stringify({
      step_index: 3,
      type: "GENERIC",
      status: "ERROR",
      error: `no conversation ${PARENT}`,
    }),
  ];
  const segments = segmentsOf(agyTimelineLines(raws, AGYID).lines);

  test("invoke_subagent is an Agent card named by the role, its result after it", () => {
    expect(segments.slice(0, 2)).toEqual([
      {
        kind: "agent-spawn",
        name: "Go Reviewer",
        agentType: "research",
        model: "",
        description: "",
        prompt: "Go の実装を読んで",
        background: false,
      },
      {
        kind: "tool-result",
        toolUseId: "1-0",
        isError: false,
        text: 'Created the following subagent:\n{"conversationId": "4c679802"}',
      },
    ]);
  });

  test("send_message is a SendMessage card to the conversation it names, its result after it", () => {
    expect(segments.slice(2, 4)).toEqual([
      {
        kind: "agent-send",
        to: "agyid:9f07c950",
        summary: null,
        message: "読み終えた",
        messageType: "message",
      },
      {
        kind: "tool-result",
        toolUseId: "1-1",
        isError: true,
        text: `no conversation ${PARENT}`,
      },
    ]);
  });

  test("a call whose args do not read as the tool's keeps the generic card", () => {
    expect(segments[4]).toEqual({
      kind: "tool-use",
      toolUseId: "1-2",
      name: "send_message",
      input: { Recipient: PARENT },
      result: null,
    });
  });
});
