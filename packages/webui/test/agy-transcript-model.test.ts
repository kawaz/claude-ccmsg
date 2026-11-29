// A session's conversation with agy in its Timeline (DR-0066): the `agy`
// tool's run and the response appended back read as agent communication
// (agy-note.ts, transcript-model.ts), a response's held and sent rows draw
// once, and the wake after it draws nothing.
import { describe, expect, test } from "bun:test";
import {
  agyName,
  agyRunCall,
  agyRunOutcome,
  isAgyWakeText,
  keptResponseBytes,
  readAgyNote,
} from "../src/client/agy-note.ts";
import {
  agentCommunicationCount,
  groupTimelineLines,
  lineByteOffsets,
  parseTranscriptLines,
  resolveToolResults,
  type ParsedLine,
  type Segment,
} from "../src/client/transcript-model.ts";
import { autoOpenCategoriesForLine } from "../src/client/timeline-auto-open.ts";
import { commentOnOfFoldLine } from "../src/client/comment-view.ts";
import {
  attachmentRow,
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

const SENT = "00000000-0000-4000-8000-00000000a001";
const HELD = "00000000-0000-4000-8000-00000000a002";

function read(raws: string[]): ParsedLine[] {
  return resolveToolResults(parseTranscriptLines(raws));
}

/** The segments of the lines the Timeline draws, in order. */
function drawnSegments(raws: string[]): Segment[] {
  const lines = read(raws);
  const groups = groupTimelineLines(lines, lineByteOffsets(0, raws));
  return groups
    .flatMap((group) => (group.kind === "fold" ? group.entries : [group]))
    .flatMap(({ line }) => (line.kind === "turn" ? line.segments : []));
}

describe("agyRunCall", () => {
  test("a new conversation's run names its model as written, full name or family", () => {
    expect(
      agyRunCall("mcp__ccmsg-v1__agy", {
        op: "run",
        model: "gemini-4-neon-high",
        prompt: "見て",
        dirs: [{ path: "/w", write: true }],
      }),
    ).toEqual({ agyid: null, model: "gemini-4-neon-high", effort: null, prompt: "見て" });
    expect(
      agyRunCall("mcp__ccmsg-v1__agy", { op: "run", model: "neon", effort: "high", prompt: "p" }),
    ).toEqual({ agyid: null, model: "neon", effort: "high", prompt: "p" });
  });

  test("a run that goes on a conversation names it", () => {
    expect(agyRunCall("mcp__ccmsg-v1__agy", { op: "run", agyid: AGYID, prompt: "続き" })).toEqual({
      agyid: AGYID,
      model: null,
      effort: null,
      prompt: "続き",
    });
  });

  test("status, abort, another tool and an input without a prompt are no run", () => {
    expect(agyRunCall("mcp__ccmsg-v1__agy", { op: "status", agyid: AGYID })).toBeNull();
    expect(agyRunCall("mcp__ccmsg-v1__agy", { op: "abort", agyid: AGYID })).toBeNull();
    expect(agyRunCall("mcp__ccmsg-v1__send", { op: "run", prompt: "p" })).toBeNull();
    expect(agyRunCall("mcp__ccmsg-v1__agy", { op: "run", model: "m" })).toBeNull();
  });
});

describe("agyRunOutcome", () => {
  test("no answer yet, a run taken, and one not taken", () => {
    expect(agyRunOutcome(null)).toEqual({ kind: "pending" });
    expect(agyRunOutcome({ text: agyTakenText(AGYID, 2), isError: false })).toEqual({
      kind: "taken",
      agyid: AGYID,
      seq: 2,
    });
    expect(agyRunOutcome({ text: "agy は設定されていない", isError: false })).toEqual({
      kind: "not-taken",
      text: "agy は設定されていない",
    });
  });
});

describe("readAgyNote", () => {
  test("the mark and the result under it", () => {
    expect(
      readAgyNote(agyNoteText(AGYID, { seq: 1, at: "t", status: "SUCCESS", response: "3\n" })),
    ).toEqual({
      agyid: AGYID,
      body: JSON.stringify({ seq: 1, at: "t", status: "SUCCESS", response: "3\n" }),
      seq: 1,
      status: "SUCCESS",
      response: "3\n",
      error: null,
    });
  });

  test("a body that is not a result keeps the body alone", () => {
    expect(readAgyNote(`agyid:${AGYID} から:\nnot json`)).toEqual({
      agyid: AGYID,
      body: "not json",
      seq: null,
      status: null,
      response: null,
      error: null,
    });
  });

  test("a text without the mark is no note", () => {
    expect(readAgyNote("ccmsg:someone から:\n{}")).toBeNull();
    expect(readAgyNote("agyid: から:\n{}")).toBeNull();
    expect(readAgyNote("hello")).toBeNull();
  });
});

test("keptResponseBytes reads the size of a response kept in a file, and nothing else", () => {
  expect(keptResponseBytes("output is 7580 bytes, file: /s/agy/x/response-1.txt")).toBe(7580);
  expect(keptResponseBytes("output is 12 bytes, but here it is")).toBeNull();
  expect(keptResponseBytes("3\n")).toBeNull();
});

test("agyName names a conversation by the first 8 characters of its id", () => {
  expect(agyName(AGYID)).toBe("agyid:0f1e2d3c");
});

test("isAgyWakeText is the peer frame around the body `.` alone", () => {
  expect(isAgyWakeText("Another Claude session sent a message:\n.\n\nThis came from…")).toBe(true);
  expect(isAgyWakeText("Another Claude session sent a message:\n.")).toBe(true);
  expect(isAgyWakeText("Another Claude session sent a message:\n.. hi\n\nThis came")).toBe(false);
  expect(isAgyWakeText(".")).toBe(false);
});

describe("the Timeline's model of a conversation with agy", () => {
  const noteText = agyNoteText(AGYID, { seq: 1, at: "t", status: "SUCCESS", response: "3\n" });
  const exchange = [
    agyCallRow({ op: "run", model: "gemini-4-neon-high", prompt: "1+2 は?" }, "tu_run"),
    agyAnswerRow("tu_run", agyTakenText(AGYID, 1)),
    ...agyNoteRows(noteText, SENT, HELD),
    agyWakeRow(),
  ];

  test("the run carries the tool's answer, the note draws once, and the wake not at all", () => {
    const drawn = drawnSegments(exchange).filter(
      (segment) => segment.kind === "agy-run" || segment.kind === "agy-response",
    );
    expect(drawn).toEqual([
      {
        kind: "agy-run",
        toolUseId: "tu_run",
        call: { agyid: null, model: "gemini-4-neon-high", effort: null, prompt: "1+2 は?" },
        result: { text: agyTakenText(AGYID, 1), isError: false },
      },
      {
        kind: "agy-response",
        note: {
          agyid: AGYID,
          body: JSON.stringify({ seq: 1, at: "t", status: "SUCCESS", response: "3\n" }),
          seq: 1,
          status: "SUCCESS",
          response: "3\n",
          error: null,
        },
        noteId: SENT,
      },
    ]);
    const texts = drawnSegments(exchange).flatMap((s) => (s.kind === "text" ? [s.text] : []));
    expect(texts.some((text) => text.includes("Another Claude session sent a message"))).toBe(
      false,
    );
  });

  test("a note whose held row is not in the window draws from its sent row", () => {
    const [, sent] = agyNoteRows(noteText, SENT, HELD);
    expect(drawnSegments([sent]).map((s) => s.kind)).toEqual(["agy-response"]);
  });

  test("two notes are two responses", () => {
    const second = agyNoteText(AGYID, { seq: 2, at: "t", status: "SUCCESS", response: "5\n" });
    const rows = [
      ...agyNoteRows(noteText, SENT, HELD),
      ...agyNoteRows(
        second,
        "00000000-0000-4000-8000-00000000b001",
        "00000000-0000-4000-8000-00000000b002",
      ),
    ];
    expect(drawnSegments(rows).filter((s) => s.kind === "agy-response")).toHaveLength(2);
  });

  test("a peer's message of words is not taken for the wake", () => {
    const rows = [
      jsonl(
        userContentRow("Another Claude session sent a message:\nhello\n\nThis came from…", {
          isMeta: true,
          promptSource: "system",
          origin: { kind: "peer", from: "unknown" },
        }),
      ),
    ];
    expect(drawnSegments(rows).map((s) => s.kind)).toEqual(["text"]);
  });

  test("another plugin's note stays the attachment it is", () => {
    const lines = read([
      jsonl(attachmentRow({ type: "plugin_note", plugin: "other", content: ["a note"] })),
    ]);
    expect(lines.map((l) => l.kind)).toEqual(["meta"]);
  });

  test("an agent's appended note reads as the response too", () => {
    const lines = read([
      jsonl(
        userContentRow([textBlock(noteText)], {
          isMeta: true,
          origin: { kind: "plugin", name: "ccmsg-v1" },
          uuid: SENT,
        }),
      ),
    ]);
    const [only] = lines;
    expect(only?.kind === "turn" ? only.segments.map((s) => s.kind) : []).toEqual(["agy-response"]);
  });

  test("the run and the response count as agent messages, open with A and take comments", () => {
    const lines = read(exchange);
    const run = lines[0];
    const note = lines[2];
    if (run === undefined || note === undefined) throw new Error("expected the rows");
    expect(agentCommunicationCount({ offset: 0, line: run })).toBe(1);
    expect(agentCommunicationCount({ offset: 0, line: note })).toBe(1);
    expect(autoOpenCategoriesForLine(run).has("A")).toBe(true);
    expect(autoOpenCategoriesForLine(note).has("A")).toBe(true);
    expect(commentOnOfFoldLine(run)).not.toBeNull();
    expect(commentOnOfFoldLine(note)).not.toBeNull();
  });
});
