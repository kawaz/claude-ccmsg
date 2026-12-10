// What the watch child does to a run's output (DR-0077 §4, §5, §15): ANSI
// escapes stripped, pieces cut by the boundary, kept in the line up to
// 32 KiB and in a file of at most 5 MiB past it, hashed trimmed, and the
// first lines of the standard error. Each part is fed its input split at
// every place a pipe could split it.
import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  WATCH_FILE_MAX_BYTES,
  WATCH_IDLE_CUT_MAX_MS,
  WATCH_INLINE_MAX_BYTES,
  WATCH_STDERR_HEAD_MAX_BYTES,
} from "@ccmsg/protocol";
import {
  AnsiStripper,
  type FinishedPiece,
  PieceCutter,
  PieceSink,
  spillFileName,
  StderrHead,
  type Timers,
  TrimmedHash,
} from "../src/watch-output.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const tmpDir = perTestTmpDir();

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

describe("AnsiStripper", () => {
  for (const [name, input, want] of [
    ["SGR colours", "\x1b[31mred\x1b[0m plain", "red plain"],
    ["a CSI with parameters and an intermediate", "a\x1b[?25hb\x1b[2 qc", "abc"],
    ["cursor moves and erases", "\x1b[2K\x1b[1Gline", "line"],
    ["an OSC ended by BEL (a title)", "\x1b]0;title\x07after", "after"],
    ["an OSC ended by ST (a hyperlink)", "\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\", "link"],
    ["a DCS", "a\x1bPq#0;2;0;0;0\x1b\\b", "ab"],
    ["a two-byte escape (save cursor, keypad)", "a\x1b7b\x1b=c", "abc"],
    ["an escape with an intermediate (charset)", "a\x1b(Bb", "ab"],
    ["the 8-bit CSI and OSC", "a\u009b31mb\u009d0;t\u009cc", "abc"],
    ["a CSI broken off by a newline keeps the newline", "a\x1b[31\nb", "a\nb"],
    ["ESC ESC [ m", "a\x1b\x1b[mb", "ab"],
    ["an escape inside a string opens a new one", "a\x1b]t\x1b[31mb", "ab"],
    ["controls that are not escapes stay", "a\rb\tc\x07d", "a\rb\tc\x07d"],
    ["text with no escape is unchanged", "日本語 😀\n", "日本語 😀\n"],
  ] as const) {
    test(`${name}, split anywhere`, () => {
      // One stripper across the two chunks, as a run reads its pipe.
      for (let i = 0; i <= input.length; i++) {
        const stripper = new AnsiStripper();
        expect(stripper.push(input.slice(0, i)) + stripper.push(input.slice(i))).toBe(want);
      }
    });
  }

  test("a sequence open at the end of the output is dropped", () => {
    expect(new AnsiStripper().push("done\x1b[3")).toBe("done");
  });

  test("a sequence split over three chunks", () => {
    const stripper = new AnsiStripper();
    expect(stripper.push("a\x1b") + stripper.push("[3") + stripper.push("1mb")).toBe("ab");
  });
});

describe("TrimmedHash", () => {
  const hashOf = (chunks: readonly string[]): string => {
    const hash = new TrimmedHash();
    for (const chunk of chunks) hash.push(chunk);
    return hash.digest();
  };

  for (const [name, text] of [
    ["text inside whitespace", "  \n\thello world \n\n"],
    ["whitespace inside the text kept", "a \n b\t\tc"],
    ["only whitespace", " \n\t \n"],
    ["empty", ""],
    ["unicode spaces (trim's set)", "　 x ﻿y  "],
    ["many lines", "line 1\nline 2\n\nline 3\n   "],
  ] as const) {
    test(`${name}: the hash of the trimmed text, split anywhere`, () => {
      const want = sha256(text.trim());
      for (let i = 0; i <= text.length; i++) {
        for (let j = i; j <= text.length; j++) {
          expect(hashOf([text.slice(0, i), text.slice(i, j), text.slice(j)])).toBe(want);
        }
      }
    });
  }

  test("a long run of trailing whitespace is hashed when text follows it", () => {
    const gap = "\n".repeat(200_000);
    expect(hashOf(["a", gap, "b", gap])).toBe(sha256(`a${gap}b`));
  });

  test("the same text, other surrounding whitespace: the same hash", () => {
    expect(hashOf(["\n\nok\n"])).toBe(hashOf(["ok"]));
    expect(hashOf(["ok 1"])).not.toBe(hashOf(["ok 2"]));
  });
});

describe("PieceSink", () => {
  const sinkIn = (dir: string): PieceSink => new PieceSink({ dir, id: "w1" });

  test("up to 32 KiB stays in the line", () => {
    const sink = sinkIn(tmpDir("ccmsg-wo-"));
    const text = "x".repeat(WATCH_INLINE_MAX_BYTES - 1) + "\n";
    sink.write(text.slice(0, 100));
    sink.write(text.slice(100));
    const piece = sink.finish();
    expect(piece).toEqual({
      bytes: WATCH_INLINE_MAX_BYTES,
      hash: sha256(text.trim()),
      body: { text },
    });
  });

  test("one byte past 32 KiB goes to a file of mode 0600 under the dir", () => {
    const dir = tmpDir("ccmsg-wo-");
    const sink = sinkIn(dir);
    const text = "y".repeat(WATCH_INLINE_MAX_BYTES + 1);
    sink.write(text.slice(0, 10));
    sink.write(text.slice(10));
    const piece = sink.finish();
    if (!("file" in piece.body)) throw new Error("not in a file");
    expect(piece.bytes).toBe(WATCH_INLINE_MAX_BYTES + 1);
    expect(piece.body.kept_bytes).toBe(WATCH_INLINE_MAX_BYTES + 1);
    expect(piece.body.file.startsWith(`${dir}/w1-`)).toBe(true);
    expect(fs.readFileSync(piece.body.file, "utf8")).toBe(text);
    expect(fs.statSync(piece.body.file).mode & 0o777).toBe(0o600);
    expect(piece.hash).toBe(sha256(text));
  });

  test("bytes are UTF-8 bytes: multibyte text crosses 32 KiB by its bytes", () => {
    const sink = sinkIn(tmpDir("ccmsg-wo-"));
    // 3 bytes each: 10923 of them are 32769 bytes.
    sink.write("あ".repeat(10_923));
    const piece = sink.finish();
    expect(piece.bytes).toBe(32_769);
    expect("file" in piece.body).toBe(true);
  });

  test("past 5 MiB the file keeps the first 5 MiB, cut at a character's end; bytes and hash count all", () => {
    const sink = sinkIn(tmpDir("ccmsg-wo-"));
    // 1 byte, then 3-byte characters: 5 MiB - 1 is not a multiple of 3 past
    // the first byte, so the cut falls inside a character.
    const chunk = "あ".repeat(100_000);
    let text = "a";
    sink.write("a");
    while (Buffer.byteLength(text) <= WATCH_FILE_MAX_BYTES + 1000) {
      sink.write(chunk);
      text += chunk;
    }
    const piece = sink.finish();
    if (!("file" in piece.body)) throw new Error("not in a file");
    const kept = fs.readFileSync(piece.body.file);
    expect(piece.bytes).toBe(Buffer.byteLength(text));
    expect(piece.body.kept_bytes).toBe(kept.length);
    expect(kept.length).toBeLessThanOrEqual(WATCH_FILE_MAX_BYTES);
    expect(kept.length).toBeGreaterThan(WATCH_FILE_MAX_BYTES - 3);
    // Whole characters only: it decodes without a replacement character.
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(kept);
    expect(text.startsWith(decoded)).toBe(true);
    expect(piece.hash).toBe(sha256(text.trim()));
  });

  test("a dir it cannot write to: the piece says nothing was kept", () => {
    const sink = sinkIn("/nonexistent-ccmsg-dir");
    sink.write("z".repeat(WATCH_INLINE_MAX_BYTES + 1));
    const piece = sink.finish();
    if (!("file" in piece.body)) throw new Error("not in a file");
    expect(piece.body.file.startsWith("/nonexistent-ccmsg-dir/w1-")).toBe(true);
    expect(piece.body.kept_bytes).toBe(0);
    expect(piece.bytes).toBe(WATCH_INLINE_MAX_BYTES + 1);
  });

  test("spillFileName: the id, when, and random digits", () => {
    expect(spillFileName("w1", new Date(Date.UTC(2026, 11, 10, 1, 2, 3)))).toMatch(
      /^w1-20261210T010203Z-[0-9a-f]{8}\.txt$/,
    );
  });
});

/** Timers a test moves by hand. */
function manualTimers() {
  let now = 0;
  let pending: { at: number; fn: () => void; live: boolean }[] = [];
  const timers: Timers = {
    after(ms, fn) {
      const timer = { at: now + ms, fn, live: true };
      pending.push(timer);
      return {
        cancel: () => {
          timer.live = false;
        },
      };
    },
  };
  return {
    timers,
    /** Move the clock by `ms`, firing what falls due, in order. */
    advance(ms: number): void {
      const until = now + ms;
      for (;;) {
        const due = pending.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        due.live = false;
        now = due.at;
        due.fn();
      }
      now = until;
      pending = pending.filter((t) => t.live);
    },
  };
}

function cutterOf(boundary: "line" | "run" | { idle_ms: number }, dir = "/unused") {
  const clock = manualTimers();
  const pieces: FinishedPiece[] = [];
  const cutter = new PieceCutter({
    boundary,
    place: { dir, id: "w1" },
    timers: clock.timers,
    emit: (piece) => pieces.push(piece),
  });
  const texts = (): string[] =>
    pieces.map((p) => ("text" in p.body ? p.body.text : `<file ${String(p.bytes)}>`));
  return { cutter, clock, pieces, texts };
}

describe("PieceCutter", () => {
  test("line: a piece per line, split anywhere; the rest at the end", () => {
    const output = "one\ntwo\n\nthree";
    for (let i = 0; i <= output.length; i++) {
      const { cutter, texts } = cutterOf("line");
      cutter.push(output.slice(0, i));
      cutter.push(output.slice(i));
      expect(texts()).toEqual(["one\n", "two\n", "\n"]);
      cutter.end();
      expect(texts()).toEqual(["one\n", "two\n", "\n", "three"]);
    }
  });

  test("line: no output, no piece", () => {
    const { cutter, pieces } = cutterOf("line");
    cutter.end();
    expect(pieces).toEqual([]);
  });

  test("line: a line past 32 KiB is one piece in a file", () => {
    const { cutter, pieces } = cutterOf("line", tmpDir("ccmsg-wo-"));
    const long = "L".repeat(WATCH_INLINE_MAX_BYTES * 2);
    cutter.push(long.slice(0, 1000));
    cutter.push(`${long.slice(1000)}\nshort\n`);
    expect(pieces.map((p) => p.bytes)).toEqual([long.length + 1, 6]);
    expect("file" in (pieces[0]?.body ?? {})).toBe(true);
    expect(pieces[1]?.body).toEqual({ text: "short\n" });
  });

  test("run: one piece at the end, the whole output; empty too", () => {
    const { cutter, texts } = cutterOf("run");
    cutter.push("a\nb");
    cutter.push("\nc");
    expect(texts()).toEqual([]);
    cutter.end();
    expect(texts()).toEqual(["a\nb\nc"]);

    const empty = cutterOf("run");
    empty.cutter.end();
    expect(empty.pieces).toEqual([{ bytes: 0, hash: sha256(""), body: { text: "" } }]);
  });

  test("idle: a piece once the output paused, cut after the last newline", () => {
    const { cutter, clock, texts } = cutterOf({ idle_ms: 100 });
    cutter.push("a\nb");
    clock.advance(99);
    cutter.push("c\nd"); // the pause starts again
    clock.advance(99);
    expect(texts()).toEqual([]);
    clock.advance(1);
    // "d" is a line still coming: it waits for the next piece.
    expect(texts()).toEqual(["a\nbc\n"]);
    cutter.push("e\n");
    clock.advance(100);
    expect(texts()).toEqual(["a\nbc\n", "de\n"]);
  });

  test("idle: a pause inside the only line cuts nothing; the line ends it at the end", () => {
    const { cutter, clock, texts } = cutterOf({ idle_ms: 100 });
    cutter.push("prompt> ");
    clock.advance(1000);
    expect(texts()).toEqual([]);
    cutter.end();
    expect(texts()).toEqual(["prompt> "]);
  });

  test("idle: output that does not pause is cut 60 s after its piece began", () => {
    const { cutter, clock, texts } = cutterOf({ idle_ms: 1000 });
    for (let t = 0; t < 70; t++) {
      cutter.push(`${String(t)}\n`);
      clock.advance(500);
      cutter.push("");
      clock.advance(500);
    }
    // 0..59 pushed within the first 60 s; the cut is at 60 s.
    expect(texts()[0]).toBe(Array.from({ length: 60 }, (_, t) => `${String(t)}\n`).join(""));
    expect(texts()).toHaveLength(1);
    clock.advance(1000);
    expect(texts()).toHaveLength(2);
  });

  test("idle: the 60 s cut leaves a line still coming for the next piece", () => {
    const { cutter, clock, texts } = cutterOf({ idle_ms: 1000 });
    cutter.push("a\n");
    for (let t = 0; t < 60; t++) {
      clock.advance(999);
      cutter.push("b");
    }
    clock.advance(100);
    expect(texts()).toEqual(["a\n"]);
    cutter.end();
    expect(texts()).toEqual(["a\n", "b".repeat(60)]);
  });

  test("idle: a line past 32 KiB is not held back; a cut due inside it is made at its end", () => {
    const { cutter, clock, pieces, texts } = cutterOf({ idle_ms: 100 }, tmpDir("ccmsg-wo-"));
    const long = "L".repeat(WATCH_INLINE_MAX_BYTES + 10);
    cutter.push(`head\n${long}`);
    clock.advance(100);
    expect(pieces).toEqual([]);
    cutter.push("tail\nnext");
    // The cut came at the end of the long line, the rest begins the next piece.
    expect(pieces.map((p) => p.bytes)).toEqual([5 + long.length + 5]);
    clock.advance(100);
    expect(texts()).toHaveLength(1);
    cutter.end();
    expect(texts()[1]).toBe("next");
  });

  test("idle: a chunk only of escapes (stripped to nothing) still holds the pause off", () => {
    const { cutter, clock, texts } = cutterOf({ idle_ms: 100 });
    cutter.push("a\n");
    clock.advance(90);
    cutter.push("");
    clock.advance(90);
    expect(texts()).toEqual([]);
    clock.advance(10);
    expect(texts()).toEqual(["a\n"]);
  });
});

describe("StderrHead", () => {
  test("the first 10 lines, split anywhere", () => {
    const err = Array.from({ length: 15 }, (_, i) => `e${String(i)}\n`).join("");
    const want = Array.from({ length: 10 }, (_, i) => `e${String(i)}\n`).join("");
    for (let i = 0; i <= err.length; i++) {
      const head = new StderrHead();
      head.push(err.slice(0, i));
      head.push(err.slice(i));
      expect(head.text()).toBe(want);
    }
  });

  test("fewer lines: all of them, the last without its newline too", () => {
    const head = new StderrHead();
    head.push("only\nline");
    expect(head.text()).toBe("only\nline");
  });

  test("at most 4 KiB, cut at a character's end", () => {
    const head = new StderrHead();
    head.push("あ".repeat(2000));
    head.push("more");
    expect(Buffer.byteLength(head.text())).toBeLessThanOrEqual(WATCH_STDERR_HEAD_MAX_BYTES);
    expect(head.text()).toBe("あ".repeat(Math.floor(WATCH_STDERR_HEAD_MAX_BYTES / 3)));
  });
});

test("WATCH_IDLE_CUT_MAX_MS is the 60 s of §1", () => {
  expect(WATCH_IDLE_CUT_MAX_MS).toBe(60_000);
});
