// The agy tool's calls (DR-0066 §3): which fields go with which call, read
// from the one object the model writes.
import { describe, expect, test } from "bun:test";
import {
  AgyFieldsSchema,
  AgyIdSchema,
  agyIdParts,
  agyMark,
  agyModelView,
  readAgyCall,
} from "../src/agy.ts";
import { parseWith } from "../src/parse.ts";

/** The call `input` makes, or why it is none: the fields read by the tool's
 * object, then by the row of §3's table they make. */
function call(input: Record<string, unknown>) {
  const fields = parseWith(AgyFieldsSchema, input);
  if (!fields.ok) return fields;
  return readAgyCall(fields.value);
}

describe("readAgyCall: the rows of §3's table", () => {
  test("a new run takes prompt, description and model, and effort, cwd, dirs and verbose besides", () => {
    const read = call({
      op: "run",
      prompt: "p",
      description: "読む",
      model: "flash",
      effort: "low",
      cwd: "/w",
      dirs: [{ path: "/d", write: true }],
      verbose: true,
    });
    expect(read).toEqual({
      ok: true,
      value: {
        op: "run",
        run: {
          prompt: "p",
          description: "読む",
          model: "flash",
          effort: "low",
          cwd: "/w",
          dirs: [{ path: "/d", write: true }],
          verbose: true,
        },
      },
    });
  });

  // DR-0072 §17: 新しい会話の名前 (description) は必須で、空は不可。続きの run には書けない。
  test("a new run without a description, or with an empty one, is refused", () => {
    expect(call({ op: "run", prompt: "p", model: "m" }).ok).toBe(false);
    expect(call({ op: "run", prompt: "p", description: "", model: "m" }).ok).toBe(false);
    expect(
      call({ op: "run", prompt: "p", description: "長い名前".repeat(100), model: "m" }).ok,
    ).toBe(true);
  });

  test("a run that goes on refuses a description", () => {
    expect(call({ op: "run", agyid: "c1", prompt: "p", description: "d" }).ok).toBe(false);
  });

  test("a new run without model is refused (K2): effort is optional, model is not", () => {
    expect(call({ op: "run", prompt: "p" }).ok).toBe(false);
    expect(call({ op: "run", prompt: "p", description: "d", model: "m" }).ok).toBe(true);
  });

  // Which series agy has, which efforts each has and the effort of a run
  // without one are the daemon's list's (§3): the call keeps what it says.
  test("a new run's series and effort are read as written; an effort not written stays so", () => {
    expect(call({ op: "run", prompt: "p", description: "d", model: "carbon" })).toEqual({
      ok: true,
      value: { op: "run", run: { prompt: "p", description: "d", model: "carbon" } },
    });
    expect(
      call({ op: "run", prompt: "p", description: "d", model: "carbon", effort: "huge" }).ok,
    ).toBe(false);
  });

  test("a run that goes on refuses model, effort, cwd and dirs rather than drop them (K4)", () => {
    expect(call({ op: "run", agyid: "c1", prompt: "p" })).toEqual({
      ok: true,
      value: { op: "run", run: { agyid: "c1", prompt: "p" } },
    });
    for (const extra of [
      { model: "m" },
      { effort: "low" },
      { cwd: "/w" },
      { dirs: [] },
      { seq: 1 },
    ]) {
      const read = call({ op: "run", agyid: "c1", prompt: "p", ...extra });
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.failure.summary).toContain(Object.keys(extra)[0] ?? "");
    }
  });

  test("status of one conversation takes seq and verbose; without agyid it takes nothing", () => {
    expect(call({ op: "status", agyid: "c1", seq: 3, verbose: true })).toEqual({
      ok: true,
      value: { op: "status", status: { agyid: "c1", seq: 3, verbose: true } },
    });
    expect(call({ op: "status" })).toEqual({ ok: true, value: { op: "status", status: null } });
    expect(call({ op: "status", verbose: true }).ok).toBe(false);
    expect(call({ op: "status", seq: 1 }).ok).toBe(false);
  });

  test("abort takes the agyid alone", () => {
    expect(call({ op: "abort", agyid: "c1" })).toEqual({
      ok: true,
      value: { op: "abort", abort: { agyid: "c1" } },
    });
    expect(call({ op: "abort" }).ok).toBe(false);
    expect(call({ op: "abort", agyid: "c1", verbose: true }).ok).toBe(false);
  });

  test("a prompt or model of no text, a relative cwd, a seq below 1 are refused", () => {
    expect(call({ op: "run", prompt: "", description: "d", model: "m" }).ok).toBe(false);
    expect(call({ op: "run", prompt: "p", description: "d", model: "" }).ok).toBe(false);
    expect(call({ op: "run", prompt: "p", description: "d", model: "m", cwd: "w" }).ok).toBe(false);
    expect(call({ op: "status", agyid: "c1", seq: 0 }).ok).toBe(false);
    expect(call({ op: "status", agyid: "c1", seq: 1.5 }).ok).toBe(false);
  });

  test("dirs' write is required", () => {
    expect(
      call({ op: "run", prompt: "p", description: "d", model: "m", dirs: [{ path: "/d" }] }).ok,
    ).toBe(false);
  });
});

describe("AgyIdSchema: only what the daemon uses the id for (§4)", () => {
  test("takes agy's ids of any shape", () => {
    for (const id of ["0b9f1c2e-6a4f-4c43-9c1b-1f0e4b3c2a10", "c1", "x".repeat(250)]) {
      expect(parseWith(AgyIdSchema, id).ok).toBe(true);
    }
  });

  test("refuses an empty id, a slash, a control character and more than 250 bytes", () => {
    for (const id of [
      "",
      "a/b",
      "a\nb",
      "a\u0000b",
      "a\u007fb",
      "x".repeat(251),
      "あ".repeat(84),
    ]) {
      expect(parseWith(AgyIdSchema, id).ok).toBe(false);
    }
  });
});

test("the mark names the conversation (K11)", () => {
  expect(agyMark("c1")).toBe("agyid:c1 から:");
});

describe("agyIdParts: series, version and effort of an id", () => {
  test("the effort is the last word when it is one of agy's; the provider and the version words are left out", () => {
    expect(agyIdParts("gemini-4-carbon-high")).toEqual({
      series: "carbon",
      version: [4],
      effort: "high",
    });
    expect(agyIdParts("gemini-3.8-flash-low")).toEqual({
      series: "flash",
      version: [3, 8],
      effort: "low",
    });
    expect(agyIdParts("claude-opus-5-5-medium")).toEqual({
      series: "opus",
      version: [5, 5],
      effort: "medium",
    });
    expect(agyIdParts("gpt-oss-120b-medium")).toEqual({
      series: "oss-120b",
      version: [],
      effort: "medium",
    });
    expect(agyIdParts("gemini-pro-orchestrator-neon")).toEqual({
      series: "pro-orchestrator-neon",
      version: [],
    });
  });

  test("an id with no word left for a series says none", () => {
    expect(agyIdParts("gemini-4")).toBeUndefined();
    expect(agyIdParts("high")).toBeUndefined();
  });
});

describe("agyModelView: a recorded id as status says it", () => {
  test("the series and the effort of the id, or the effort recorded beside it", () => {
    expect(agyModelView("gemini-4-carbon-high", undefined)).toEqual({
      model: "carbon",
      effort: "high",
    });
    expect(agyModelView("gemini-3.8-flash", "low")).toEqual({ model: "flash", effort: "low" });
    expect(agyModelView("gemini-pro-orchestrator", undefined)).toEqual({
      model: "pro-orchestrator",
    });
    expect(agyModelView("m", undefined)).toEqual({ model: "m" });
  });
});
