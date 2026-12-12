// The lines between the hooks module and its watch child (DR-0077 §15) as
// their schemas read them: what each side may write, and what is refused.
import { describe, expect, test } from "bun:test";
import { parseWith } from "../src/parse.ts";
import {
  WatchChildEventLineSchema,
  WatchChildRequestLineSchema,
  watchStatePath,
} from "../src/watch-child.ts";

const line = (value: object): string => JSON.stringify(value);

const start = {
  op: "start",
  id: "w1",
  cmd: "echo hi",
  cwd: "/work",
  dir: "/state/watch/p1",
  boundary: "line",
  match: {
    ignores: [],
    masks: [],
    scopes: [],
    patterns: ["."],
    changed: true,
    before: 0,
    after: 0,
    after_in_read: false,
  },
  state: { runs: 0 },
} as const;

describe("WatchChildRequestLineSchema", () => {
  test("a start reads with each boundary, a run timeout or none", () => {
    for (const boundary of ["line", "run", { idle_ms: 500 }]) {
      expect(parseWith(WatchChildRequestLineSchema, line({ ...start, boundary })).ok).toBe(true);
    }
    expect(
      parseWith(WatchChildRequestLineSchema, line({ ...start, run_timeout_ms: 1000 })).ok,
    ).toBe(true);
  });

  test("a start reads with the hash of the message selected last, or none", () => {
    expect(
      parseWith(WatchChildRequestLineSchema, line({ ...start, hash: "f".repeat(64) })).ok,
    ).toBe(true);
    expect(parseWith(WatchChildRequestLineSchema, line({ ...start, hash: "f" })).ok).toBe(false);
  });

  test("stop, sent and forget read with their fields", () => {
    expect(parseWith(WatchChildRequestLineSchema, line({ op: "stop", id: "w1" })).ok).toBe(true);
    expect(
      parseWith(WatchChildRequestLineSchema, line({ op: "sent", id: "w1", group: 3 })).ok,
    ).toBe(true);
    expect(
      parseWith(WatchChildRequestLineSchema, line({ op: "forget", id: "w1", dir: "/d" })).ok,
    ).toBe(true);
  });

  for (const [name, value] of [
    ["an op it does not have", { op: "restart", id: "w1" }],
    ["an id that cannot be part of a file name", { ...start, id: "../x" }],
    ["an empty id", { ...start, id: "" }],
    ["an empty cmd", { ...start, cmd: "" }],
    ["a relative cwd", { ...start, cwd: "work" }],
    ["a relative dir", { ...start, dir: "state" }],
    ["a boundary it does not have", { ...start, boundary: "word" }],
    ["an idle of 0 ms", { ...start, boundary: { idle_ms: 0 } }],
    ["a fractional run timeout", { ...start, run_timeout_ms: 1.5 }],
    ["a state that is not an object", { ...start, state: [1] }],
    ["a field it does not know", { ...start, notify: "changed" }],
    ["a start without its match", { ...start, match: undefined }],
    [
      "a match without a field (the module fills them all)",
      { ...start, match: { ...start.match, changed: undefined } },
    ],
    ["a match of a negative before", { ...start, match: { ...start.match, before: -1 } }],
    [
      "a match without after_in_read",
      { ...start, match: { ...start.match, after_in_read: undefined } },
    ],
    ["a sent without its id", { op: "sent", group: 1 }],
    ["a sent without its group", { op: "sent", id: "w1" }],
    ["a sent of group 0", { op: "sent", id: "w1", group: 0 }],
    ["a forget without its dir", { op: "forget", id: "w1" }],
  ] as const) {
    test(`refused: ${name}`, () => {
      expect(parseWith(WatchChildRequestLineSchema, line(value)).ok).toBe(false);
    });
  }

  test("refused: a line that is not JSON", () => {
    expect(parseWith(WatchChildRequestLineSchema, "start w1").ok).toBe(false);
  });
});

describe("WatchChildEventLineSchema", () => {
  const hash = "0".repeat(64);
  for (const [name, value] of [
    ["started", { ev: "started", id: "w1", at: 1, pid: 42, state_path: "/d/w1.state.json" }],
    [
      "a message in its line",
      { ev: "message", id: "w1", at: 1, bytes: 3, hash, body: { text: "hi\n" }, group: 1 },
    ],
    [
      "a message in a file",
      {
        ev: "message",
        id: "w1",
        at: 1,
        bytes: 9e6,
        hash,
        body: { file: "/d/f", kept_bytes: 5 },
        group: 1,
      },
    ],
    [
      "an exit by its code",
      {
        ev: "exit",
        id: "w1",
        at: 1,
        code: 0,
        signal: null,
        killed_by: null,
        stderr_head: "",
      },
    ],
    [
      "an exit by a signal, stopped",
      {
        ev: "exit",
        id: "w1",
        at: 1,
        code: null,
        signal: "SIGTERM",
        killed_by: "stop",
        stderr_head: "e\n",
      },
    ],
    [
      "a message with the messages before it, that joins the notice before",
      {
        ev: "message",
        id: "w1",
        at: 2,
        bytes: 3,
        hash,
        body: { text: "hit" },
        before: [{ at: 1, bytes: 1, body: { text: "b" } }],
        group: 2,
        joins: 1,
      },
    ],
    ["an after", { ev: "after", id: "w1", at: 1, bytes: 1, body: { text: "a" }, group: 2 }],
    ["an after_end", { ev: "after_end", id: "w1", at: 1, group: 2 }],
    ["start_failed", { ev: "start_failed", id: "w1", at: 1, error: "ENOENT" }],
    ["refused without an id", { ev: "refused", reason: "not a request" }],
  ] as const) {
    test(`reads ${name}`, () => {
      expect(parseWith(WatchChildEventLineSchema, line(value)).ok).toBe(true);
    });
  }

  test("refused: a hash that is not SHA-256 hex, a body of both kinds", () => {
    const message = {
      ev: "message",
      id: "w1",
      at: 1,
      bytes: 1,
      hash,
      body: { text: "x" },
      group: 1,
    };
    expect(parseWith(WatchChildEventLineSchema, line({ ...message, hash: "abc" })).ok).toBe(false);
    expect(
      parseWith(
        WatchChildEventLineSchema,
        line({ ...message, body: { text: "x", file: "/f", kept_bytes: 1 } }),
      ).ok,
    ).toBe(false);
    // joins names the group it joins; a message and an after name their group; an after has no hash.
    expect(parseWith(WatchChildEventLineSchema, line({ ...message, joins: true })).ok).toBe(false);
    expect(parseWith(WatchChildEventLineSchema, line({ ...message, group: undefined })).ok).toBe(
      false,
    );
    expect(
      parseWith(
        WatchChildEventLineSchema,
        line({ ev: "after", id: "w1", at: 1, bytes: 1, hash, body: { text: "a" }, group: 1 }),
      ).ok,
    ).toBe(false);
    expect(
      parseWith(
        WatchChildEventLineSchema,
        line({ ev: "after", id: "w1", at: 1, bytes: 1, body: { text: "a" } }),
      ).ok,
    ).toBe(false);
    // An after_end names its group, and carries no message.
    expect(
      parseWith(WatchChildEventLineSchema, line({ ev: "after_end", id: "w1", at: 1 })).ok,
    ).toBe(false);
    expect(
      parseWith(
        WatchChildEventLineSchema,
        line({ ev: "after_end", id: "w1", at: 1, group: 1, body: { text: "a" } }),
      ).ok,
    ).toBe(false);
  });
});

test("watchStatePath: the registration's file in its dir", () => {
  expect(watchStatePath("/state/watch/p1", "w1")).toBe("/state/watch/p1/w1.state.json");
});
