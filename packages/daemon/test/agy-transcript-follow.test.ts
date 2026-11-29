// Following an agy conversation's transcript (agy-transcript-follow.ts): a
// subscription gets the file whole, then on each line of agy's output the
// complete lines the file grew by, from where the previous send ended.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { AgyTranscriptFollows, type AgyTranscriptLines } from "../src/agy-transcript-follow.ts";
import type { AgyViewAnswer } from "../src/agy-view.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const tmpDir = perTestTmpDir();

interface Pushed {
  conn: string;
  agyid: string;
  read: AgyTranscriptLines;
}

/** Follows of transcript `file` for conversation `c1` (any other agyid is
 * not the daemon's), with what they push kept in order and a way to wait for
 * the next push. */
function follows(file: string) {
  const pushed: Pushed[] = [];
  const waiters: Array<() => void> = [];
  const f = new AgyTranscriptFollows<string>({
    fileOf: (agyid) =>
      Promise.resolve(
        agyid === "c1"
          ? { ok: true, value: file }
          : { ok: false, code: "not_found", msg: `${agyid} は無い` },
      ),
    push: (conn, agyid, read) => {
      pushed.push({ conn, agyid, read });
      waiters.shift()?.();
    },
    log: { error: () => {} },
  });
  const nextPush = () => new Promise<void>((resolve) => waiters.push(resolve));
  return { f, pushed, nextPush };
}

async function subscribe(
  f: AgyTranscriptFollows<string>,
  agyid: string,
  conn: string,
): Promise<AgyViewAnswer<AgyTranscriptLines>> {
  let answer: AgyViewAnswer<AgyTranscriptLines> | undefined;
  await f.subscribe(agyid, conn, (a) => {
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
});
