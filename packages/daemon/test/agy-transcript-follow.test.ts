// Following an agy conversation's transcript (agy-transcript-follow.ts): a
// subscription gets the file whole, then on each line of agy's output the
// complete lines the file grew by, from where the previous send ended. A
// descendant's transcript (DR-0073 §10) is read on when a watch of the file
// says it changed, while it is followed.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  AgyTranscriptFollows,
  watchTranscript,
  type AgyTranscriptLines,
} from "../src/agy-transcript-follow.ts";
import type { AgyViewAnswer } from "../src/agy-view.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { defined } from "./helpers.ts";

const tmpDir = perTestTmpDir();

interface Pushed {
  conn: string;
  agyid: string;
  read: AgyTranscriptLines;
}

/** A watch a test fires by hand, and whether it was closed. */
interface HandWatch {
  file: string;
  fire: () => void;
  closed: boolean;
}

/** Follows of transcript `file` for conversation `c1`, a conversation the
 * daemon started, and `k1`, a descendant of it (any other agyid is read for no
 * session), with what they push kept in order, a way to wait for the next
 * push, and the watches made. */
function follows(file: string) {
  const pushed: Pushed[] = [];
  const waiters: Array<() => void> = [];
  const watches: HandWatch[] = [];
  const f = new AgyTranscriptFollows<string>({
    fileOf: (_sid, agyid) =>
      Promise.resolve(
        agyid === "c1" || agyid === "k1"
          ? { ok: true, value: { file, descendant: agyid === "k1" } }
          : { ok: false, code: "not_found", msg: `${agyid} は無い` },
      ),
    watch: (watched, changed) => {
      const watch: HandWatch = { file: watched, fire: changed, closed: false };
      watches.push(watch);
      return {
        close: () => {
          watch.closed = true;
        },
      };
    },
    push: (conn, agyid, read) => {
      pushed.push({ conn, agyid, read });
      waiters.shift()?.();
    },
    log: { error: () => {} },
  });
  const nextPush = () => new Promise<void>((resolve) => waiters.push(resolve));
  return { f, pushed, nextPush, watches };
}

async function subscribe(
  f: AgyTranscriptFollows<string>,
  agyid: string,
  conn: string,
): Promise<AgyViewAnswer<AgyTranscriptLines>> {
  let answer: AgyViewAnswer<AgyTranscriptLines> | undefined;
  await f.subscribe("s1", agyid, conn, (a) => {
    answer = a;
  });
  if (answer === undefined) throw new Error("subscribe did not reply");
  return answer;
}

function transcript(): string {
  const file = path.join(tmpDir("ccmsg-agy-follow-"), "transcript_full.jsonl");
  fs.writeFileSync(file, '{"step_index":0}\n{"step_index":1}\n');
  return file;
}

describe("AgyTranscriptFollows", () => {
  test("the reply has the transcript whole, and each write sends what it grew by", async () => {
    const file = transcript();
    const { f, pushed, nextPush } = follows(file);
    expect(await subscribe(f, "c1", "tab")).toEqual({
      ok: true,
      value: { lines: ['{"step_index":0}', '{"step_index":1}'], start: 0, end: 34 },
    });
    fs.appendFileSync(file, '{"step_index":2}\n');
    const pushedOnce = nextPush();
    f.wrote("c1");
    await pushedOnce;
    expect(pushed).toEqual([
      { conn: "tab", agyid: "c1", read: { lines: ['{"step_index":2}'], start: 34, end: 51 } },
    ]);
  });

  test("a line without its newline is sent once it is whole", async () => {
    const file = transcript();
    const { f, pushed, nextPush } = follows(file);
    await subscribe(f, "c1", "tab");
    fs.appendFileSync(file, '{"step_in');
    f.wrote("c1");
    fs.appendFileSync(file, 'dex":2}\n');
    const pushedOnce = nextPush();
    f.wrote("c1");
    await pushedOnce;
    expect(pushed.map((p) => p.read)).toEqual([
      { lines: ['{"step_index":2}'], start: 34, end: 51 },
    ]);
  });

  test("a transcript agy writes anew (a rename) is read on from where it was", async () => {
    const file = transcript();
    const { f, pushed, nextPush } = follows(file);
    await subscribe(f, "c1", "tab");
    const next = `${file}.tmp`;
    fs.writeFileSync(next, '{"step_index":0}\n{"step_index":1}\n{"step_index":2}\n');
    fs.renameSync(next, file);
    const pushedOnce = nextPush();
    f.wrote("c1");
    await pushedOnce;
    expect(pushed.map((p) => p.read.lines)).toEqual([['{"step_index":2}']]);
  });

  test("each tab is sent from its own place, and one that left is sent nothing", async () => {
    const file = transcript();
    const { f, pushed, nextPush } = follows(file);
    await subscribe(f, "c1", "a");
    fs.appendFileSync(file, '{"step_index":2}\n');
    await subscribe(f, "c1", "b");
    const both = Promise.all([nextPush(), nextPush()]);
    fs.appendFileSync(file, '{"step_index":3}\n');
    f.wrote("c1");
    await both;
    // The tabs' reads run side by side: which is sent first is not fixed.
    const byConn = [...pushed].sort((x, y) => x.conn.localeCompare(y.conn));
    expect(byConn.map((p) => [p.conn, p.read.lines])).toEqual([
      ["a", ['{"step_index":2}', '{"step_index":3}']],
      ["b", ['{"step_index":3}']],
    ]);
    f.unsubscribe("c1", "a");
    f.unsubscribeAll("b");
    fs.appendFileSync(file, '{"step_index":4}\n');
    f.wrote("c1");
    await subscribe(f, "c1", "c");
    expect(pushed).toHaveLength(2);
  });

  test("a conversation that is not the daemon's is refused, and one agy has not written yet is empty", async () => {
    const dir = tmpDir("ccmsg-agy-follow-");
    const { f } = follows(path.join(dir, "not-yet.jsonl"));
    expect(await subscribe(f, "c9", "tab")).toEqual({
      ok: false,
      code: "not_found",
      msg: "c9 は無い",
    });
    expect(await subscribe(f, "c1", "tab")).toEqual({
      ok: true,
      value: { lines: [], start: 0, end: 0 },
    });
  });

  test("a descendant's transcript is watched while followed and read on when it changes", async () => {
    const file = transcript();
    const { f, pushed, nextPush, watches } = follows(file);
    await subscribe(f, "k1", "a");
    await subscribe(f, "k1", "b");
    expect(watches.map((w) => [w.file, w.closed])).toEqual([[file, false]]);
    // Two appends, one notification: read from where each tab left off.
    fs.appendFileSync(file, '{"step_index":2}\n');
    fs.appendFileSync(file, '{"step_index":3}\n');
    const both = Promise.all([nextPush(), nextPush()]);
    defined(watches[0], "watch").fire();
    await both;
    expect(pushed.map((p) => p.read.lines)).toEqual([
      ['{"step_index":2}', '{"step_index":3}'],
      ['{"step_index":2}', '{"step_index":3}'],
    ]);
    f.unsubscribe("k1", "a");
    expect(watches[0]?.closed).toBe(false);
    f.unsubscribeAll("b");
    expect(watches[0]?.closed).toBe(true);
  });

  test("a conversation the daemon started is not watched: its output says when it grew", async () => {
    const { f, watches } = follows(transcript());
    await subscribe(f, "c1", "tab");
    expect(watches).toEqual([]);
  });
});

describe("watchTranscript", () => {
  test("says each write of the file, and a file put in its place", async () => {
    const file = transcript();
    const changes: Array<() => void> = [];
    const changed = () => new Promise<void>((resolve) => changes.push(resolve));
    const watch = watchTranscript(file, () => changes.shift()?.(), { error: () => {} });
    try {
      expect(watch).not.toBeNull();
      const appended = changed();
      fs.appendFileSync(file, '{"step_index":2}\n');
      await appended;
      const replaced = changed();
      fs.writeFileSync(`${file}.tmp`, '{"step_index":0}\n');
      fs.renameSync(`${file}.tmp`, file);
      await replaced;
    } finally {
      watch?.close();
    }
  });

  test("a directory not made yet is not watched", () => {
    const errors: string[] = [];
    const file = path.join(tmpDir("ccmsg-agy-follow-"), "logs", "transcript_full.jsonl");
    expect(watchTranscript(file, () => {}, { error: (msg) => errors.push(msg) })).toBeNull();
    expect(errors).toHaveLength(1);
  });
});
