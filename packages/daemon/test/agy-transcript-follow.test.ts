// Following an agy conversation's transcript (agy-transcript-follow.ts): a
// subscription gets the file's size (the lines before it are read by
// transcript_read, DR-0073 §11), then on each line of agy's output the
// complete lines the file grew by, from where the previous send ended. A
// descendant's transcript (DR-0073 §10) is read on when a watch of the file
// says it changed, while it is followed.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  AgyTranscriptFollows,
  readTranscriptFrom,
  transcriptLineEnd,
  watchTranscript,
  type AgyTranscriptLines,
  type WatchDirectory,
} from "../src/agy-transcript-follow.ts";
import type { AgyAnswer } from "../src/agy.ts";
import type { AgyTranscriptTarget } from "../src/agy-view.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { defined } from "./helpers.ts";

const tmpDir = perTestTmpDir();

interface Pushed {
  conn: string;
  sid: string;
  agyid: string;
  read: AgyTranscriptLines;
}

/** What a subscription's reply carries: where its events start. */
type Started = AgyAnswer<{ size: number }>;

/** A watch a test fires by hand, and whether it was closed. */
interface HandWatch {
  file: string;
  fire: () => void;
  closed: boolean;
}

/** The target of `file`: of a descendant or not, under a brain root of its own. */
function targetOf(file: string, descendant: boolean): AgyTranscriptTarget {
  return { file, dir: path.dirname(file), brainRoot: path.dirname(file), descendant };
}

/** A subscription's stat of the size held by the test: let go to state the
 * file's size, or failed. */
interface HeldRead {
  release: () => void;
  /** States `size` as the size: the one stated before what the test writes
   * next. */
  releaseAt: (size: number) => void;
  fail: () => void;
}

/** Follows of transcript `file` for conversation `c1`, a conversation the
 * daemon started, and `k1`, a descendant of it (any other agyid is read for no
 * session), with what they push kept in order, a way to wait for the next
 * push, and the watches made. `holdReads` holds each subscription's stat of
 * the size until the test lets it go, to order a subscribe against an
 * unsubscribe. `watchable` false makes every watch fail. */
function follows(file: string, options: { holdReads?: boolean; watchable?: boolean } = {}) {
  const pushed: Pushed[] = [];
  const waiters: Array<() => void> = [];
  const watches: HandWatch[] = [];
  const held: HeldRead[] = [];
  const heldWaiters: Array<() => void> = [];
  const f = new AgyTranscriptFollows<string>({
    fileOf: (_sid, agyid) =>
      Promise.resolve(
        agyid === "c1" || agyid === "k1"
          ? { ok: true, value: targetOf(file, agyid === "k1") }
          : { ok: false, code: "not_found", msg: `${agyid} は無い` },
      ),
    size: (stated) => {
      if (options.holdReads !== true) return transcriptLineEnd(stated);
      return new Promise<number>((resolve, reject) => {
        held.push({
          release: () => resolve(transcriptLineEnd(stated)),
          releaseAt: (size) => resolve(size),
          fail: () => reject(new Error("読み込みに失敗した")),
        });
        heldWaiters.shift()?.();
      });
    },
    read: readTranscriptFrom,
    watch: (target, changed) => {
      if (options.watchable === false) return null;
      const watch: HandWatch = { file: target.file, fire: changed, closed: false };
      watches.push(watch);
      return {
        close: () => {
          watch.closed = true;
        },
      };
    },
    push: (conn, sid, agyid, read) => {
      pushed.push({ conn, sid, agyid, read });
      waiters.shift()?.();
    },
    log: { error: () => {} },
  });
  const nextPush = () => new Promise<void>((resolve) => waiters.push(resolve));
  /** The oldest stat of the size held, once one is. */
  const nextHeld = async (): Promise<HeldRead> => {
    if (held.length === 0) await new Promise<void>((resolve) => heldWaiters.push(resolve));
    return defined(held.shift(), "a held read");
  };
  /** How many watches are open now. */
  const open = () => watches.filter((w) => !w.closed).length;
  return { f, pushed, nextPush, watches, nextHeld, open };
}

/** Starts subscribing `conn` to `agyid`: the reply comes as the promise. */
function subscribing(
  f: AgyTranscriptFollows<string>,
  agyid: string,
  conn: string,
): { replied: Promise<Started>; done: Promise<void> } {
  let settle: (answer: Started) => void = () => {};
  const replied = new Promise<Started>((resolve) => {
    settle = resolve;
  });
  const done = f.subscribe("s1", agyid, conn, settle);
  return { replied, done };
}

async function subscribe(
  f: AgyTranscriptFollows<string>,
  agyid: string,
  conn: string,
): Promise<Started> {
  const { replied, done } = subscribing(f, agyid, conn);
  await done;
  return replied;
}

function transcript(): string {
  const file = path.join(tmpDir("ccmsg-agy-follow-"), "transcript_full.jsonl");
  fs.writeFileSync(file, '{"step_index":0}\n{"step_index":1}\n');
  return file;
}

describe("AgyTranscriptFollows", () => {
  // DR-0073 §11: the lines before the reply's size are read by transcript_read
  // (the tail and the older pages), not sent whole in the reply.
  test("the reply has the transcript's size, and each write sends what it grew by from there", async () => {
    const file = transcript();
    const { f, pushed, nextPush } = follows(file);
    expect(await subscribe(f, "c1", "tab")).toEqual({ ok: true, value: { size: 34 } });
    fs.appendFileSync(file, '{"step_index":2}\n');
    const pushedOnce = nextPush();
    f.wrote("c1");
    await pushedOnce;
    expect(pushed).toEqual([
      {
        conn: "tab",
        sid: "s1",
        agyid: "c1",
        read: { lines: ['{"step_index":2}'], start: 34, end: 51, size: 51 },
      },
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
      { lines: ['{"step_index":2}'], start: 34, end: 51, size: 51 },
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

  // DR-0073 §11: 購読は完成した行の次の位置から追従する。書きかけの行は、完成した時点で
  // 行全体を配信する。
  test("a subscription starts where the complete lines end, and a line being written is sent whole", async () => {
    const file = transcript();
    fs.appendFileSync(file, '{"step_in');
    const { f, pushed, nextPush } = follows(file);
    expect(await subscribe(f, "c1", "tab")).toEqual({ ok: true, value: { size: 34 } });
    const pushedOnce = nextPush();
    fs.appendFileSync(file, 'dex":2}\n');
    f.wrote("c1");
    await pushedOnce;
    expect(pushed.map((p) => p.read)).toEqual([
      { lines: ['{"step_index":2}'], start: 34, end: 51, size: 51 },
    ]);
  });

  // 根の会話で、サイズの取得の後・追従の開始の前に届いた出力の行は、追従の開始後の
  // 1 回の読み込みで配信する。
  test("a line written while a subscription of a conversation the daemon started was starting is sent", async () => {
    const file = transcript();
    const { f, pushed, nextPush, nextHeld } = follows(file, { holdReads: true });
    const { replied, done } = subscribing(f, "c1", "tab");
    const held = await nextHeld();
    const size = await transcriptLineEnd(file);
    fs.appendFileSync(file, '{"step_index":2}\n');
    f.wrote("c1");
    const pushedOnce = nextPush();
    held.releaseAt(size);
    await done;
    expect(await replied).toEqual({ ok: true, value: { size: 34 } });
    await pushedOnce;
    expect(pushed.map((p) => p.read.lines)).toEqual([['{"step_index":2}']]);
  });

  test("each tab is sent from its own place, and one that left is sent nothing", async () => {
    const file = transcript();
    const { f, pushed, nextPush } = follows(file);
    await subscribe(f, "c1", "a");
    fs.appendFileSync(file, '{"step_index":2}\n');
    await subscribe(f, "c1", "b");
    fs.appendFileSync(file, '{"step_index":3}\n');
    f.wrote("c1");
    // The tabs' reads run side by side, and a tab's lines may come in one
    // event or more (the read each subscription makes once it is set reads
    // what was written meanwhile): what each tab was sent, in order.
    const linesOf = (conn: string) =>
      pushed.filter((p) => p.conn === conn).flatMap((p) => p.read.lines);
    while (linesOf("a").length < 2 || linesOf("b").length < 1) await nextPush();
    expect(linesOf("a")).toEqual(['{"step_index":2}', '{"step_index":3}']);
    expect(linesOf("b")).toEqual(['{"step_index":3}']);
    const sent = pushed.length;
    f.unsubscribe("c1", "a");
    f.unsubscribeAll("b");
    fs.appendFileSync(file, '{"step_index":4}\n');
    f.wrote("c1");
    await subscribe(f, "c1", "c");
    expect(pushed).toHaveLength(sent);
  });

  test("a conversation that is not the daemon's is refused, and one agy has not written yet is empty", async () => {
    const dir = tmpDir("ccmsg-agy-follow-");
    const { f } = follows(path.join(dir, "not-yet.jsonl"));
    expect(await subscribe(f, "c9", "tab")).toEqual({
      ok: false,
      code: "not_found",
      msg: "c9 は無い",
    });
    expect(await subscribe(f, "c1", "tab")).toEqual({ ok: true, value: { size: 0 } });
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

// DR-0073 §10 と §1: 購読の開始の途中で解除・切断・失敗が起きても、購読が
// あれば監視があり、購読が無ければ監視は無い。
describe("AgyTranscriptFollows の購読と監視の順序", () => {
  test("(a) サイズの取得の途中で接続が切れると、購読も監視も残らない", async () => {
    const file = transcript();
    const { f, nextHeld, open, pushed } = follows(file, { holdReads: true });
    const { replied, done } = subscribing(f, "k1", "tab");
    const read = await nextHeld();
    expect(open()).toBe(1);
    f.unsubscribeAll("tab");
    read.release();
    await done;
    expect((await replied).ok).toBe(true);
    expect(open()).toBe(0);
    expect(f.watching("k1")).toBe(false);
    fs.appendFileSync(file, '{"step_index":2}\n');
    f.wrote("k1");
    expect(pushed).toEqual([]);
  });

  test("(b) b のサイズの取得の途中で a が解除しても、b の購読と監視が残る", async () => {
    const file = transcript();
    const { f, nextHeld, open, pushed, nextPush, watches } = follows(file, { holdReads: true });
    const a = subscribing(f, "k1", "a");
    (await nextHeld()).release();
    await a.done;
    const b = subscribing(f, "k1", "b");
    const readOfB = await nextHeld();
    f.unsubscribe("k1", "a");
    expect(open()).toBe(1);
    readOfB.release();
    await b.done;
    expect((await b.replied).ok).toBe(true);
    expect(open()).toBe(1);
    fs.appendFileSync(file, '{"step_index":2}\n');
    const pushedOnce = nextPush();
    defined(
      watches.find((w) => !w.closed),
      "open watch",
    ).fire();
    await pushedOnce;
    expect(pushed.map((p) => p.conn)).toEqual(["b"]);
    f.unsubscribe("k1", "b");
    expect(open()).toBe(0);
  });

  test("(c) サイズの取得に失敗した購読は、開始中の別の購読が使う監視を閉じない", async () => {
    const file = transcript();
    const { f, nextHeld, open } = follows(file, { holdReads: true });
    const a = subscribing(f, "k1", "a");
    const readOfA = await nextHeld();
    const b = subscribing(f, "k1", "b");
    const readOfB = await nextHeld();
    readOfB.fail();
    await b.done;
    expect((await b.replied).ok).toBe(false);
    expect(open()).toBe(1);
    readOfA.release();
    await a.done;
    expect((await a.replied).ok).toBe(true);
    expect(open()).toBe(1);
  });

  test("拒否された購読は、同じ接続・同じ agyid の以前の購読を解除する", async () => {
    const file = transcript();
    let refuse = false;
    const g = new AgyTranscriptFollows<string>({
      fileOf: () =>
        Promise.resolve(
          refuse
            ? { ok: false, code: "not_found", msg: "範囲外" }
            : { ok: true, value: targetOf(file, true) },
        ),
      size: transcriptLineEnd,
      read: readTranscriptFrom,
      watch: () => ({ close: () => {} }),
      push: () => {},
      log: { error: () => {} },
    });
    await subscribe(g, "k1", "tab");
    refuse = true;
    expect((await subscribe(g, "k1", "tab")).ok).toBe(false);
    expect(g.watching("k1")).toBe(false);
  });

  test("監視を設定できない子孫の購読は拒否し、購読として残さない", async () => {
    const { f } = follows(transcript(), { watchable: false });
    const reply = await subscribe(f, "k1", "tab");
    expect(reply.ok).toBe(false);
  });
});

/** A directory watch a test drives: the directories watched in order, and
 * a way to say an entry of one of them changed. */
function handDirectories() {
  const watched: Array<{ dir: string; listener: (name: string | null) => void; closed: boolean }> =
    [];
  const watchDir: WatchDirectory = (dir, listener) => {
    const entry = { dir, listener, closed: false };
    watched.push(entry);
    return {
      close: () => {
        entry.closed = true;
      },
    };
  };
  /** Says entry `name` of the latest watch of `dir` changed. */
  const notify = (dir: string, name: string | null) =>
    defined(
      watched.findLast((w) => w.dir === dir),
      `a watch of ${dir}`,
    ).listener(name);
  return { watched, watchDir, notify };
}

// The directory watched is chosen by what exists on disk, and what notifies is
// the test's: the runtime's fs.watch can miss a change made right after the
// watch is created (docs/findings/2026-12-08-agy-child-transcript-watch.md).
describe("watchTranscript", () => {
  function conversationIn(root: string) {
    const dir = path.join(root, "k1");
    const logs = path.join(dir, ".system_generated", "logs");
    return {
      dir,
      logs,
      target: {
        file: path.join(logs, "transcript_full.jsonl"),
        dir,
        brainRoot: root,
        descendant: true,
      } satisfies AgyTranscriptTarget,
    };
  }

  test("logs/ があれば logs/ を監視し、transcript の変更だけを通知する", () => {
    const { logs, target } = conversationIn(tmpDir("ccmsg-agy-follow-"));
    fs.mkdirSync(logs, { recursive: true });
    const { watched, watchDir, notify } = handDirectories();
    let changes = 0;
    const watch = watchTranscript(target, () => changes++, { error: () => {} }, watchDir);
    expect(watch).not.toBeNull();
    expect(watched.map((w) => w.dir)).toEqual([logs]);
    notify(logs, "other.jsonl");
    expect(changes).toBe(0);
    notify(logs, "transcript_full.jsonl");
    notify(logs, null);
    expect(changes).toBe(2);
    watch?.close();
    expect(watched.every((w) => w.closed)).toBe(true);
    notify(logs, "transcript_full.jsonl");
    expect(changes).toBe(2);
  });

  // logs/ が未作成の子 (DR-0073 §10): 存在する最も近い親ディレクトリを監視し、
  // logs/ が作成された時点で監視を移して通知する。
  test("logs/ が未作成の間は存在する最も近い親を監視し、作成後は logs/ へ移して通知する", () => {
    const root = tmpDir("ccmsg-agy-follow-");
    const { dir, logs, target } = conversationIn(root);
    const { watched, watchDir, notify } = handDirectories();
    let changes = 0;
    const watch = watchTranscript(target, () => changes++, { error: () => {} }, watchDir);
    expect(watched.map((w) => w.dir)).toEqual([root]);
    fs.mkdirSync(dir);
    notify(root, "k1");
    expect(watched.map((w) => [w.dir, w.closed])).toEqual([
      [root, true],
      [dir, false],
    ]);
    expect(changes).toBe(0);
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(target.file, '{"step_index":0}\n');
    notify(dir, ".system_generated");
    // .system_generated と logs/ は同時に作成されている: logs/ まで移り、通知する。
    expect(watched.map((w) => [w.dir, w.closed])).toEqual([
      [root, true],
      [dir, true],
      [logs, false],
    ]);
    expect(changes).toBe(1);
    // 置き換えた監視からの遅れた通知は無視する。
    notify(dir, ".system_generated");
    expect(changes).toBe(1);
    notify(logs, "transcript_full.jsonl");
    expect(changes).toBe(2);
    watch?.close();
  });

  test("brain のルートも存在しない場合は監視を設定できない", () => {
    const errors: string[] = [];
    const { target } = conversationIn(path.join(tmpDir("ccmsg-agy-follow-"), "brain"));
    const { watched, watchDir } = handDirectories();
    expect(
      watchTranscript(target, () => {}, { error: (msg) => errors.push(msg) }, watchDir),
    ).toBeNull();
    expect(watched).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
  });

  test("監視の設定に失敗した場合は null を返す", () => {
    const { logs, target } = conversationIn(tmpDir("ccmsg-agy-follow-"));
    fs.mkdirSync(logs, { recursive: true });
    const errors: string[] = [];
    const refusing: WatchDirectory = () => {
      throw new Error("EMFILE");
    };
    expect(
      watchTranscript(target, () => {}, { error: (msg) => errors.push(msg) }, refusing),
    ).toBeNull();
    expect(errors.length).toBeGreaterThan(0);
  });
});
