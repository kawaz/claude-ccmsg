// One registration of the tool watch as the module judges it (DR-0077 §3–§6,
// 統括の判断), against a clock the test moves and a stand-in for the watch
// child and the conversation.
//
// 保証内容:
//   - `every`: `since` (無ければ登録の時刻) から数えた決まった時刻に起動し、実行の長さで
//     ずれない。前の実行と重ねず、逃した時刻 (実行の長引き・スリープ) は 1 回にまとめる。
//     読み込み直しの後は、今の時刻の分を起動済みなら次の時刻を待つ
//   - `on_error`: 0 以外の終了で 1 秒から倍々 (上限 5 分) の間隔で起動し直し、0 で終わったら
//     終わりの文 (`succeeded`、起こさない) を足して登録を終える
//   - `never`: 1 回だけ実行して終える。失敗は `fail_after` によらずその場で通知する。
//     終わりの文は足さない
//   - 子が選んだ message (match は子が行う) を通知し、その判定のハッシュを比較の前回の値として
//     record に持ち、次の起動で子に渡す
//   - `boundary: "run"` で 0 以外で終わった回は、通知も比較の値の更新もしない。"line" は
//     届いた時点で通知する
//   - `buffer.debounce` は通知に足すたびに待ちを `wait` だけ延ばし、`max_wait` (default は上限
//     無し) か `max_count` (待ちの中の通知の数) でも待ちを終える。待ちが終わった通知は閉じ (子に
//     sent を伝え、以後足さない)、`throttle` (送る間隔の下限) の時刻まで待って送る。throttle を
//     待つ間に閉じた通知が溜まったら、新しい方から `queue` 個を 1 回にまとめる (数えるのは通知で、
//     通知に足した message ではない)
//   - extends: 選ばれた message は前の message (before) と共に新しい通知になり、その後の after は
//     閉じるまでの間だけ同じ通知に足す。閉じた後に届いた after は捨てる。joins の message は、
//     joins の group の通知がまだ閉じていなければそこに足し、閉じていれば新しい通知にする
//   - debounce.wait が 0 で after が 1 以上の時、通知は子が after_end (その group の after を、選ば
//     れた message と同じ読み込みの分まで書き終えた) を書くまで閉じない。after_end で閉じて送り、
//     次の読み込みの after は足さない。同じ読み込みで joins した message は同じ通知に入る。実行の
//     終わりと max_wait・max_count でも閉じる
//   - 子 (MessageSelector) と module をつないだ時系列: 閉じた通知の sent が子に遅れて届いても、
//     閉じた後に選ばれた message の after は止まらず、その通知に入る。debounce.wait が 0 の時、
//     after は同じ読み込みの分だけが入り、次の読み込みの message は次の通知の before になる
//   - `fail_after` 回続いた失敗を 1 回通知し、さらに同じ回数続いた時に 1 回だけ再通知する。
//     失敗を通知した時だけ復旧を通知する。signal と run_timeout も失敗に数える
//   - `until` で実行を止め、終わりの文 (`until`) を足して終える。`since` まで起動しない
//   - 状態のファイルに書く record は、起動の直前の状態 (前回の実行) である
//   - 会話に足す文 (通知・終わりの文) は登録ごとに作った順に 1 つずつ足し、前の追加が終わる
//     まで次を足さない。前回の通知の記録は過去に戻らない。復旧の通知は、先の追加が保留中でも
//     復旧した回の出力より前に入る (W19)
//   - 実行していない時に届いた終わり (回と回の間に子が終わった) は何も変えない
import { describe, expect, test } from "bun:test";
import type { WatchChildEvent } from "@ccmsg/protocol/watch-child";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import {
  WATCH_FILE_EXPIRY,
  WATCH_NOTICE_INLINE_MAX_BYTES,
  type WatchRecord,
  type WatchSpec,
  watchPlanOf,
} from "@ccmsg/protocol/watch";
import {
  type WatchNoticeHead,
  WatchNoticeHeadSchema,
  type WatchNoticeLine,
  WatchNoticeLineSchema,
} from "@ccmsg/protocol/watch-notice";
import { compileMatch, MessageSelector } from "../packages/cli/src/watch-match.ts";
import { type JudgeHost, retryWaitMs, WatchJudge } from "./watch-judge.ts";

const T0 = Date.parse("2026-12-11T00:00:00Z");
const ID = "w1";
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);

interface Timer {
  at: number;
  fn: (now: number) => void;
  cancelled: boolean;
}

/** A host whose clock the test moves (`advance`), recording what the judge
 * did. */
function world(options: { hold?: boolean; writeError?: string; holdWrite?: boolean } = {}) {
  /** With `hold`, each notice waits until the test releases it (in turn). */
  const held: (() => void)[] = [];
  /** With `holdWrite`, each notice's file waits until the test releases it. */
  const heldWrites: (() => void)[] = [];
  const clock = { now: T0 };
  const timers: Timer[] = [];
  const starts: { at: number; record: WatchRecord }[] = [];
  const stops: number[] = [];
  const notices: { at: number; text: string }[] = [];
  const notes: string[] = [];
  /** What each notice's file was asked to hold. */
  const written: string[] = [];
  const reports: WatchRecord[] = [];
  const ends: string[] = [];
  const sents: number[] = [];
  /** The groups each sent named, in order. */
  const sentGroups: number[] = [];
  /** What the judge did, in order: a notice begun and gone in, a report
   * (with whether it had a last notice), the end. */
  const order: string[] = [];
  const host: JudgeHost = {
    after: (ms, fn) => {
      const timer = { at: clock.now + ms, fn, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    start: (record) => {
      starts.push({ at: clock.now, record });
    },
    stop: () => {
      stops.push(clock.now);
    },
    sent: (_id, group) => {
      sents.push(clock.now);
      sentGroups.push(group);
    },
    notify: async (text) => {
      notices.push({ at: clock.now, text });
      order.push("notify-start");
      if (options.hold === true) await new Promise<void>((release) => held.push(release));
      order.push("notify-end");
      return true;
    },
    writeNotice: async (content) => {
      written.push(content);
      order.push("write");
      if (options.holdWrite === true) {
        await new Promise<void>((release) => heldWrites.push(release));
        order.push("write-end");
      }
      return options.writeError !== undefined
        ? { error: options.writeError }
        : { path: "/s/watch/1-2/w1-notice.jsonl" };
    },
    note: async (text) => {
      notes.push(text);
      const reason = /"reason":"(\w+)"/.exec(text)?.[1];
      order.push(`note:${reason ?? "?"}`);
    },
    report: (record) => {
      reports.push(record);
      order.push(record.last_notice === undefined ? "report" : "report+notice");
    },
    ended: (_id, reason) => {
      order.push(`ended:${reason}`);
      ends.push(reason);
    },
    sessionId: () => "sid-1",
  };
  /** Move the clock to `to`, firing the timers due on the way, in order. */
  async function advance(to: number): Promise<void> {
    for (;;) {
      const due = timers.filter((t) => !t.cancelled && t.at <= to).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.cancelled = true;
      clock.now = Math.max(clock.now, due.at);
      due.fn(clock.now);
      await settle();
    }
    clock.now = to;
    await settle();
  }
  /** Move the clock to `to` at once, firing what is due then, as a sleep
   * does: each timer fires late, at `to`. */
  async function sleepUntil(to: number): Promise<void> {
    clock.now = to;
    for (;;) {
      const due = timers.filter((t) => !t.cancelled && t.at <= to)[0];
      if (due === undefined) break;
      due.cancelled = true;
      due.fn(to);
      await settle();
    }
  }
  return {
    clock,
    host,
    starts,
    stops,
    notices,
    notes,
    written,
    reports,
    ends,
    sents,
    sentGroups,
    order,
    advance,
    sleepUntil,
    held,
    heldWrites,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function recordOf(spec: WatchSpec, extra: Partial<WatchRecord> = {}): WatchRecord {
  return {
    id: ID,
    spec,
    registered_at: T0,
    cwd: "/w",
    dir: "/s/watch/1-2",
    session_id: "sid-1",
    runs: 0,
    failures: 0,
    fail_noticed: 0,
    ...extra,
  };
}

function spec(over: Partial<WatchSpec> & Pick<WatchSpec, "restart">): WatchSpec {
  return { description: "d", cmd: "c", ...over };
}

/** Events of one run: started at `at`, its pieces, its exit. */
function started(at: number): WatchChildEvent {
  return { ev: "started", id: ID, at, pid: 100, state_path: "/s/watch/1-2/w1.state.json" };
}
function message(
  at: number,
  text: string,
  hash: string,
  more: { before?: readonly string[]; group?: number; joins?: number } = {},
): WatchChildEvent {
  return {
    ev: "message",
    id: ID,
    at,
    bytes: text.length,
    hash,
    body: { text },
    ...(more.before !== undefined
      ? { before: more.before.map((b) => ({ at, bytes: b.length, body: { text: b } })) }
      : {}),
    group: more.group ?? 1,
    ...(more.joins !== undefined ? { joins: more.joins } : {}),
  };
}
function after(at: number, text: string, group = 1): WatchChildEvent {
  return { ev: "after", id: ID, at, bytes: text.length, body: { text }, group };
}
function afterEnd(at: number, group = 1): WatchChildEvent {
  return { ev: "after_end", id: ID, at, group };
}
/** The head of a text: its first line, read by the schema. */
function headOf(text: string | undefined): WatchNoticeHead | undefined {
  const read = parseWith(jsonText(WatchNoticeHeadSchema), (text ?? "").split("\n")[0] ?? "");
  return read.ok ? read.value : undefined;
}
/** The lines of a notice's messages, read by the schema (a line that does
 * not read is left out, and fails the test that counts them). */
function linesOf(text: string): WatchNoticeLine[] {
  return text
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const read = parseWith(jsonText(WatchNoticeLineSchema), line);
      return read.ok ? [read.value] : [];
    });
}
/** The bodies of a notice's messages, in order. */
function bodies(text: string): string[] {
  return linesOf(text).map((line) => ("body" in line ? line.body : line.file));
}
function exit(
  at: number,
  code: number | null,
  more: Partial<Extract<WatchChildEvent, { ev: "exit" }>> = {},
): WatchChildEvent {
  return {
    ev: "exit",
    id: ID,
    at,
    code,
    signal: null,
    killed_by: null,
    stderr_head: "",
    ...more,
  };
}

/** Run once from now: started, `text` as the run's piece, ended with `code`. */
async function runOnce(
  w: ReturnType<typeof world>,
  judge: WatchJudge,
  text: string,
  hash: string,
  code: number,
  took = 0,
): Promise<void> {
  const at = w.clock.now;
  judge.onEvent(started(at));
  judge.onEvent(message(at + took, text, hash));
  judge.onEvent(exit(at + took, code));
  await settle();
}

describe("every", () => {
  test("starts at the fixed times from the registration, whatever a run takes", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "10s" } })), w.host);
    judge.begin(T0);
    expect(w.starts.map((s) => s.at)).toEqual([T0]);
    // The first run takes 3 s, the second 7 s: the times stay 10 s apart.
    judge.onEvent(started(T0));
    await w.advance(T0 + 3_000);
    judge.onEvent(exit(T0 + 3_000, 0));
    await w.advance(T0 + 10_000);
    judge.onEvent(started(T0 + 10_000));
    await w.advance(T0 + 17_000);
    judge.onEvent(exit(T0 + 17_000, 0));
    await w.advance(T0 + 30_000);
    expect(w.starts.map((s) => s.at - T0)).toEqual([0, 10_000, 20_000]);
  });

  test("counts from since, and starts nothing before it", async () => {
    const w = world();
    const since = new Date(T0 + 60_000).toISOString();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "30s" }, lifetime: { since } })),
      w.host,
    );
    judge.begin(T0);
    await w.advance(T0 + 59_999);
    expect(w.starts).toEqual([]);
    await w.advance(T0 + 60_000);
    expect(w.starts.map((s) => s.at - T0)).toEqual([60_000]);
  });

  test("a run that outlasts several times is followed by one start, then the fixed times", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "10s" } })), w.host);
    judge.begin(T0);
    judge.onEvent(started(T0));
    await w.advance(T0 + 35_000);
    // Nothing started while the run is on.
    expect(w.starts).toHaveLength(1);
    judge.onEvent(exit(T0 + 35_000, 0));
    await settle();
    expect(w.starts.map((s) => s.at - T0)).toEqual([0, 35_000]);
    await runOnce(w, judge, "a", H1, 0);
    await w.advance(T0 + 40_000);
    expect(w.starts.map((s) => s.at - T0)).toEqual([0, 35_000, 40_000]);
  });

  test("a sleep over many times wakes to one start", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "1m" } })), w.host);
    judge.begin(T0);
    await runOnce(w, judge, "a", H1, 0);
    await w.sleepUntil(T0 + 10 * 60_000 + 5_000);
    expect(w.starts.map((s) => s.at - T0)).toEqual([0, 605_000]);
    await runOnce(w, judge, "a", H1, 0);
    await w.advance(T0 + 11 * 60_000);
    expect(w.starts.map((s) => s.at - T0)).toEqual([0, 605_000, 660_000]);
  });

  test("started again after a reload, a time already run waits for the next", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "10s" } }), {
        runs: 3,
        last_run: { started_at: T0 + 20_000, ended_at: T0 + 21_000, code: 0, signal: null },
      }),
      w.host,
    );
    w.clock.now = T0 + 25_000;
    judge.begin(T0 + 25_000);
    expect(w.starts).toEqual([]);
    await w.advance(T0 + 30_000);
    expect(w.starts.map((s) => s.at - T0)).toEqual([30_000]);
  });

  test("the state the file is written with is the one before the run", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "10s" } })), w.host);
    judge.begin(T0);
    await runOnce(w, judge, "a", H1, 3);
    await w.advance(T0 + 10_000);
    expect(w.starts[0]?.record.runs).toBe(0);
    expect(w.starts[0]?.record.last_run).toBeUndefined();
    expect(w.starts[1]?.record.runs).toBe(1);
    expect(w.starts[1]?.record.last_run).toMatchObject({ started_at: T0, code: 3 });
  });
});

describe("on_error", () => {
  test("starts again 1 s, 2 s, 4 s … after failures, at most 5 min apart", async () => {
    expect([1, 2, 3, 4, 9, 10, 40].map(retryWaitMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 256_000, 300_000, 300_000,
    ]);
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: "on_error", message: { fail_after: 100 } })),
      w.host,
    );
    judge.begin(T0);
    for (const wait of [1_000, 2_000, 4_000]) {
      await runOnce(w, judge, "", H3, 1);
      const before = w.starts.length;
      await w.advance(w.clock.now + wait - 1);
      expect(w.starts).toHaveLength(before);
      await w.advance(w.clock.now + 1);
      expect(w.starts).toHaveLength(before + 1);
    }
  });

  test("ends with the text that it succeeded, not waking, once it exits 0", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: "on_error" })), w.host);
    judge.begin(T0);
    await runOnce(w, judge, "done", H1, 0);
    expect(w.notices.map((n) => bodies(n.text)[0])).toEqual(["done"]);
    expect(w.notes).toHaveLength(1);
    expect(headOf(w.notes[0])).toMatchObject({ type: "end", reason: "succeeded" });
    expect(w.ends).toEqual(["succeeded"]);
    await w.advance(T0 + 600_000);
    expect(w.starts).toHaveLength(1);
  });
});

describe("never", () => {
  test("runs once, tells its output, and ends with no text of its end", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: "never" })), w.host);
    judge.begin(T0);
    await runOnce(w, judge, "out", H1, 0);
    expect(w.notices).toHaveLength(1);
    expect(w.notes).toEqual([]);
    expect(w.ends).toEqual(["done"]);
  });

  test("a failure is told at once, whatever fail_after", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: "never", message: { fail_after: 5 } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0, "partial", H1));
    judge.onEvent(exit(T0 + 10, 2, { stderr_head: "boom\n" }));
    await settle();
    // boundary "run": the failed run's output is not told.
    expect(w.notices).toHaveLength(1);
    expect(headOf(w.notices[0]?.text)).toMatchObject({
      type: "failure",
      exit_code: 2,
      stderr_head: "boom",
    });
    expect(w.ends).toEqual(["failed"]);
  });

  test("a start that failed is told at once", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: "never" })), w.host);
    judge.begin(T0);
    judge.onEvent({ ev: "start_failed", id: ID, at: T0, error: "no shell" });
    await settle();
    expect(headOf(w.notices[0]?.text)).toMatchObject({ type: "failure", error: "no shell" });
    expect(w.ends).toEqual(["failed"]);
  });
});

describe("the messages the child selected", () => {
  test("each is told, its hash kept for the next start (the child compares)", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "1s" } })), w.host);
    judge.begin(T0);
    await runOnce(w, judge, "1", H1, 0);
    await w.advance(T0 + 1_000);
    // What the child sends is told: a repeat would not have been sent.
    await runOnce(w, judge, "1", H1, 0);
    await w.advance(T0 + 2_000);
    expect(w.notices.map((n) => bodies(n.text)[0])).toEqual(["1", "1"]);
    expect(w.starts.map((s) => s.record.hash)).toEqual([undefined, H1, H1]);
    expect(judge.record.hash).toBe(H1);
  });

  test("a run with no message selected tells nothing and keeps the hash", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1s" } }), { hash: H2 }),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(exit(T0 + 1, 0));
    await w.advance(T0 + 1_000);
    expect(w.notices).toEqual([]);
    expect(w.starts[1]?.record.hash).toBe(H2);
  });

  test('with boundary "run", a failed run is neither told nor compared', async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1s" }, message: { fail_after: 9 } })),
      w.host,
    );
    judge.begin(T0);
    await runOnce(w, judge, "a", H1, 0);
    await w.advance(T0 + 1_000);
    await runOnce(w, judge, "b", H2, 1);
    await w.advance(T0 + 2_000);
    expect(w.notices.map((n) => bodies(n.text)[0])).toEqual(["a"]);
    // The failed run's message does not move what the next run is compared to.
    expect(w.starts[2]?.record.hash).toBe(H1);
  });

  test('with boundary "line", each line is told as it comes, a failed run\'s too, and its hash kept at once', async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: "never", message: { boundary: "line" } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0 + 1, "x\n", H1));
    await settle();
    judge.onEvent(message(T0 + 2, "y\n", H2));
    await settle();
    expect(w.notices).toHaveLength(2);
    expect(judge.record.hash).toBe(H2);
    judge.onEvent(exit(T0 + 3, 1));
    await settle();
    expect(w.notices).toHaveLength(3);
    expect(headOf(w.notices[2]?.text)?.type).toBe("failure");
  });
});

describe("buffer", () => {
  function lines(over: NonNullable<WatchSpec["message"]>) {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: "never", message: { boundary: "line", ...over } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    const line = async (at: number, text: string): Promise<void> => {
      await w.advance(at);
      judge.onEvent(message(at, text, H1));
      await settle();
    };
    const event = async (at: number, ev: WatchChildEvent): Promise<void> => {
      await w.advance(at);
      judge.onEvent(ev);
      await settle();
    };
    return { w, judge, line, event };
  }

  test("debounce.wait waits until the notices pause, and sends the newest `queue` of them", async () => {
    const { w, line } = lines({ buffer: { debounce: { wait: "2s" }, queue: 2 } });
    await line(T0 + 0, "a");
    await line(T0 + 1_000, "b");
    await line(T0 + 2_500, "c");
    await w.advance(T0 + 4_499);
    expect(w.notices).toEqual([]);
    await w.advance(T0 + 4_500);
    expect(w.notices).toHaveLength(1);
    const text = w.notices[0]?.text ?? "";
    expect(headOf(text)).toMatchObject({ message: 2, match: 2, extend: 0 });
    expect(bodies(text)).toEqual(["b", "c"]);
  });

  test("debounce.wait has no limit without max_wait", async () => {
    const { w, line } = lines({ buffer: { debounce: { wait: "5s" }, queue: 100 } });
    for (let at = 0; at <= 120_000; at += 1_000) await line(T0 + at, String(at));
    expect(w.notices).toEqual([]);
    await w.advance(T0 + 125_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([125_000]);
  });

  test("debounce.max_wait sends at that long from the first notice waiting", async () => {
    const { w, line } = lines({
      buffer: { debounce: { wait: "5s", max_wait: "1m" }, queue: 100 },
    });
    for (let at = 0; at <= 70_000; at += 1_000) await line(T0 + at, String(at));
    expect(w.notices.map((n) => n.at - T0)[0]).toBe(60_000);
  });

  test("debounce.max_count sends once that many notices came in the wait, kept or not", async () => {
    const { w, line } = lines({ buffer: { debounce: { wait: "10s", max_count: 3 }, queue: 1 } });
    await line(T0 + 0, "a");
    await line(T0 + 1_000, "b");
    expect(w.notices).toEqual([]);
    await line(T0 + 2_000, "c");
    expect(w.notices.map((n) => n.at - T0)).toEqual([2_000]);
    expect(bodies(w.notices[0]?.text ?? "")).toEqual(["c"]);
    // The count starts again after the send.
    await line(T0 + 3_000, "d");
    await w.advance(T0 + 12_999);
    expect(w.notices).toHaveLength(1);
    await w.advance(T0 + 13_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([2_000, 13_000]);
  });

  test("throttle keeps notices apart, gathering what comes meanwhile", async () => {
    const { w, line } = lines({ buffer: { throttle: "10s", queue: 5 } });
    await line(T0 + 0, "a");
    expect(w.notices.map((n) => n.at - T0)).toEqual([0]);
    await line(T0 + 1_000, "b");
    await line(T0 + 2_000, "c");
    await w.advance(T0 + 9_999);
    expect(w.notices).toHaveLength(1);
    await w.advance(T0 + 10_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([0, 10_000]);
    expect(headOf(w.notices[1]?.text)).toMatchObject({ message: 2 });
  });

  test("with no wait, each notice goes at once", async () => {
    const { w, line } = lines({});
    await line(T0 + 0, "a");
    await line(T0 + 1, "b");
    expect(w.notices.map((n) => n.at - T0)).toEqual([0, 1]);
  });

  test("a send tells the child the notice it adds after to went out", async () => {
    const { w, line } = lines({
      match: { extends: { after: 1 } },
      buffer: { debounce: { wait: "1s" } },
    });
    await line(T0, "a");
    expect(w.sents).toEqual([]);
    await w.advance(T0 + 1_000);
    expect(w.sents).toEqual([T0 + 1_000]);
    // Without an after, the child adds to no notice: nothing to tell it.
    const none = lines({ buffer: { debounce: { wait: "1s" } } });
    await none.line(T0, "a");
    await none.w.advance(T0 + 1_000);
    expect(none.w.notices).toHaveLength(1);
    expect(none.w.sents).toEqual([]);
  });
});

describe("the end of the debounce wait and the throttle", () => {
  function lines(over: NonNullable<WatchSpec["message"]>) {
    const w = world();
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: "never",
          message: { boundary: "line", match: { extends: { after: 5 } }, ...over },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    const event = async (at: number, ev: WatchChildEvent): Promise<void> => {
      await w.advance(at);
      judge.onEvent(ev);
      await settle();
    };
    return { w, judge, event };
  }

  test("a notice max_count closed waits for the throttle", async () => {
    const { w, event } = lines({
      buffer: { debounce: { wait: "2s", max_count: 1 }, throttle: "10s" },
    });
    await event(T0, message(T0, "a", H1, { group: 1 }));
    await event(T0 + 1_000, message(T0 + 1_000, "b", H2, { group: 2 }));
    await w.advance(T0 + 20_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([0, 10_000]);
    // Each was closed as its count came, the child told then.
    expect(w.sents.map((at) => at - T0)).toEqual([0, 1_000]);
  });

  test("max_wait closes the notice at its time while the throttle holds the send: what comes after goes to the next notice", async () => {
    const { w, event } = lines({
      buffer: { debounce: { wait: "2s", max_wait: "3s" }, throttle: "10s", queue: 5 },
    });
    await event(T0, message(T0, "x", H1, { group: 1 }));
    await w.advance(T0 + 2_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([2_000]);
    await event(T0 + 3_000, message(T0 + 3_000, "hit", H2, { group: 2 }));
    await event(T0 + 4_000, after(T0 + 4_000, "a1", 2));
    await event(T0 + 5_500, after(T0 + 5_500, "a2", 2));
    await w.advance(T0 + 6_000);
    // Closed at max_wait (3 s from hit), the child told; the send waits for the throttle.
    expect(w.sents.map((at) => at - T0)).toEqual([2_000, 6_000]);
    expect(w.notices).toHaveLength(1);
    await event(T0 + 6_500, after(T0 + 6_500, "a3", 2));
    await event(T0 + 7_000, message(T0 + 7_000, "hit 2", H3, { group: 3, joins: 2 }));
    await w.advance(T0 + 12_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([2_000, 12_000]);
    expect(bodies(w.notices[1]?.text ?? "")).toEqual(["hit", "a1", "a2", "hit 2"]);
  });

  test("notices closed while the throttle waits are sent the newest `queue` of them", async () => {
    const { w, event } = lines({
      buffer: { debounce: { wait: "1s" }, throttle: "10s", queue: 2 },
    });
    await event(T0, message(T0, "a", H1, { group: 1 }));
    await w.advance(T0 + 1_000);
    for (const [i, text] of ["b", "c", "d"].entries()) {
      await event(
        T0 + 2_000 + i * 2_000,
        message(T0 + 2_000 + i * 2_000, text, H2, { group: 2 + i }),
      );
    }
    await w.advance(T0 + 20_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([1_000, 11_000]);
    expect(bodies(w.notices[1]?.text ?? "")).toEqual(["c", "d"]);
  });
});

describe("while a notice is going in", () => {
  test("the notices closed meanwhile wait for it, and go as the newest `queue` of them once it went in", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(spec({ restart: "never", message: { boundary: "line", buffer: { queue: 1 } } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    for (let i = 1; i <= 20; i++) {
      judge.onEvent(message(T0, String(i), H1, { group: i }));
      await settle();
    }
    // The first is going in, held; the other 19 wait.
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["1"]]);
    w.held.shift()?.();
    await settle();
    await w.advance(w.clock.now);
    w.held.shift()?.();
    await settle();
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["1"], ["20"]]);
    expect(w.held).toEqual([]);
  });

  test("the throttle still holds the next send after the one going in is done", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: "never",
          message: { boundary: "line", buffer: { throttle: "10s", queue: 5 } },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0, "a", H1));
    await settle();
    await w.advance(T0 + 1_000);
    judge.onEvent(message(T0 + 1_000, "b", H2, { group: 2 }));
    await settle();
    await w.advance(T0 + 2_000);
    w.held.shift()?.();
    await settle();
    await w.advance(T0 + 9_999);
    expect(w.notices).toHaveLength(1);
    await w.advance(T0 + 10_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([0, 10_000]);
  });
});

describe("the hash the daemon is told", () => {
  test("it is that of the last message selected in a notice that went in: one selected after, whose notice did not go in before a reload, is selected again", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1m" }, message: { boundary: "line" } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0 + 1, "x", H1));
    await settle();
    // x's notice is going in; y is selected meanwhile, its notice waits.
    judge.onEvent(message(T0 + 2, "y", H2, { group: 2 }));
    await settle();
    expect(judge.record.hash).toBe(H2);
    w.held.shift()?.();
    await settle();
    // The report after x went in carries x's hash, not y's.
    expect(w.reports.at(-1)?.hash).toBe(H1);
    expect(w.reports.at(-1)?.last_notice?.delivered).toBe(true);
    // Reloaded now, y's content is selected again.
    const copy = w.reports.at(-1) ?? judge.record;
    const compiled = compileMatch(watchPlanOf(copy.spec, T0).match);
    if (!compiled.ok) throw new Error(compiled.error);
    const child = new MessageSelector(compiled.value, copy.hash);
    expect(child.take({ at: T0 + 3, bytes: 1, text: "y", body: { text: "y" } })?.kind).toBe(
      "message",
    );
    expect(child.take({ at: T0 + 4, bytes: 1, text: "x", body: { text: "x" } })?.kind).toBe(
      "message",
    );
  });

  test("a message selected in the wait moves the module's hash but is not reported until a notice went in: a reload in the wait starts with the hash before it, and the same content is selected again", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: { every: "1m" },
          message: { boundary: "line", buffer: { debounce: { wait: "5s" } } },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0 + 1, "x", H1));
    await settle();
    expect(judge.record.hash).toBe(H1);
    // The daemon's copy is the last report: none since the message.
    const copy = w.reports.at(-1);
    expect(copy?.hash).toBeUndefined();
    // The module is loaded again in the wait: the daemon starts it from its copy.
    const again = world();
    const reloaded = new WatchJudge(copy ?? judge.record, again.host);
    reloaded.begin(T0 + 2_000);
    await again.advance(T0 + 60_000);
    const start = again.starts.at(-1)?.record;
    expect(start?.hash).toBeUndefined();
    const compiled = compileMatch(watchPlanOf(start?.spec ?? judge.record.spec, T0).match);
    if (!compiled.ok) throw new Error(compiled.error);
    const child = new MessageSelector(compiled.value, start?.hash);
    expect(child.take({ at: T0 + 60_000, bytes: 1, text: "x", body: { text: "x" } })?.kind).toBe(
      "message",
    );
  });
});

describe("two ends while a notice is going in: the first begun is the only one", () => {
  /** An on_error registration with `until` at 5 s, its notice of t=0 held. */
  async function held() {
    const w = world({ hold: true });
    const until = new Date(T0 + 5_000).toISOString();
    const judge = new WatchJudge(
      recordOf(spec({ restart: "on_error", lifetime: { until }, message: { boundary: "line" } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0, "a", H1));
    await settle();
    await w.advance(T0 + 4_999);
    return { w, judge };
  }
  const ends = (order: readonly string[]): string[] =>
    order.filter((o) => o.startsWith("ended:") || o.startsWith("note:"));

  test("until, then the run exits 0: only until ends it", async () => {
    const { w, judge } = await held();
    await w.advance(T0 + 5_000);
    judge.onEvent(exit(T0 + 5_000, 0));
    await settle();
    expect(ends(w.order)).toEqual([]);
    w.held.shift()?.();
    await settle();
    expect(ends(w.order)).toEqual(["note:until", "ended:until"]);
    expect(w.ends).toEqual(["until"]);
  });

  test("the run exits 0, then until: only the success ends it", async () => {
    const { w, judge } = await held();
    judge.onEvent(exit(T0 + 4_999, 0));
    await settle();
    await w.advance(T0 + 5_000);
    w.held.shift()?.();
    await settle();
    expect(ends(w.order)).toEqual(["note:succeeded", "ended:succeeded"]);
    expect(w.stops).toEqual([]);
  });

  test("abort while until waits for the notice: abort ends it, and until adds nothing", async () => {
    const { w, judge } = await held();
    await w.advance(T0 + 5_000);
    judge.abort("abort");
    w.held.shift()?.();
    await settle();
    expect(ends(w.order)).toEqual(["ended:abort"]);
  });

  test("abort while the success waits for the notice: abort ends it, and the success adds nothing", async () => {
    const { w, judge } = await held();
    judge.onEvent(exit(T0 + 4_999, 0));
    await settle();
    judge.abort("abort");
    w.held.shift()?.();
    await settle();
    expect(ends(w.order)).toEqual(["ended:abort"]);
  });
});

describe("a natural end while a notice is going in", () => {
  test("the exit of a never run waits for the notice being sent, its record and its report, then ends", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: "never",
          message: { boundary: "line", buffer: { debounce: { wait: "1s" } } },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0, "a", H1));
    await w.advance(T0 + 1_000);
    // The wait ended: the notice is being added, held.
    expect(w.order.filter((o) => o.startsWith("notify"))).toEqual(["notify-start"]);
    judge.onEvent(exit(T0 + 1_100, 0));
    await settle();
    expect(w.ends).toEqual([]);
    w.held.shift()?.();
    await settle();
    expect(w.order.slice(w.order.indexOf("notify-start"))).toEqual([
      "notify-start",
      "notify-end",
      "report+notice",
      "ended:done",
    ]);
    expect(judge.record.last_notice).toMatchObject({ at: T0 + 1_000, delivered: true });
  });

  test("until waits for the notice being sent before it ends the registration", async () => {
    const w = world({ hold: true });
    const until = new Date(T0 + 1_500).toISOString();
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: { every: "10s" },
          lifetime: { until },
          message: { boundary: "line", buffer: { debounce: { wait: "1s" } } },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0, "a", H1));
    await w.advance(T0 + 1_500);
    expect(w.ends).toEqual([]);
    w.held.shift()?.();
    await settle();
    expect(w.order.slice(w.order.indexOf("notify-start"))).toEqual([
      "notify-start",
      "notify-end",
      "report+notice",
      "note:until",
      "ended:until",
    ]);
  });
});

describe("the child and the module together", () => {
  test("a sent that reaches the child late does not stop the after of a message selected after the notice closed", async () => {
    const w = world();
    const record = recordOf(
      spec({
        restart: "never",
        message: {
          boundary: "line",
          match: { patterns: ["HIT"], extends: { after: 2 } },
          buffer: { debounce: { wait: "1s" }, queue: 5 },
        },
      }),
    );
    const compiled = compileMatch(watchPlanOf(record.spec, T0).match);
    if (!compiled.ok) throw new Error(compiled.error);
    const child = new MessageSelector(compiled.value, undefined);
    const judge = new WatchJudge(record, w.host);
    judge.begin(T0);
    judge.onEvent(started(T0));
    /** The child cuts `text` at `at`, and the module reads what it wrote. */
    const cut = async (at: number, text: string): Promise<void> => {
      await w.advance(at);
      const selection = child.take({ at, bytes: text.length, text, body: { text } });
      if (selection === undefined) return;
      if (selection.kind === "after") {
        judge.onEvent({
          ev: "after",
          id: ID,
          at,
          bytes: text.length,
          body: { text },
          group: selection.group,
        });
      } else {
        judge.onEvent({
          ev: "message",
          id: ID,
          at,
          bytes: text.length,
          hash: selection.hash,
          body: { text },
          group: selection.group,
          ...(selection.joins !== undefined ? { joins: selection.joins } : {}),
        });
      }
      await settle();
    };
    await cut(T0, "HIT 1");
    // The wait ends: the module closes HIT 1's notice and writes sent 1,
    // which the child has not read yet when it cuts HIT 2.
    await w.advance(T0 + 1_000);
    expect(w.sentGroups).toEqual([1]);
    await cut(T0 + 1_100, "HIT 2");
    child.sent(w.sentGroups[0] ?? 0);
    await cut(T0 + 1_200, "a");
    await cut(T0 + 1_300, "b");
    await w.advance(T0 + 5_000);
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["HIT 1"], ["HIT 2", "a", "b"]]);
  });

  test("no debounce wait: the after of the read the selected one came in go with it, those of the next read do not", async () => {
    const w = world();
    const record = recordOf(
      spec({
        restart: "never",
        message: {
          boundary: "line",
          match: { patterns: ["ERROR"], extends: { before: 1, after: 2 } },
          buffer: { queue: 5 },
        },
      }),
    );
    const compiled = compileMatch(watchPlanOf(record.spec, T0).match);
    if (!compiled.ok) throw new Error(compiled.error);
    const child = new MessageSelector(compiled.value, undefined);
    const judge = new WatchJudge(record, w.host);
    judge.begin(T0);
    judge.onEvent(started(T0));
    /** The child reads `texts` (lines) at once at `at`, and the module reads
     * what it wrote for them, as watch-child.ts writes it. */
    const read = async (at: number, texts: readonly string[]): Promise<void> => {
      await w.advance(at);
      for (const text of texts) {
        const selection = child.take({ at, bytes: text.length, text, body: { text } });
        if (selection === undefined) continue;
        const body = { text };
        if (selection.kind === "after") {
          judge.onEvent({
            ev: "after",
            id: ID,
            at,
            bytes: text.length,
            body,
            group: selection.group,
          });
          if (selection.last) judge.onEvent(afterEnd(at, selection.group));
          continue;
        }
        judge.onEvent({
          ev: "message",
          id: ID,
          at,
          bytes: text.length,
          hash: selection.hash,
          body,
          ...(selection.before.length > 0
            ? {
                before: selection.before.map((p) => ({ at: p.at, bytes: p.bytes, body: p.body })),
              }
            : {}),
          group: selection.group,
          ...(selection.joins !== undefined ? { joins: selection.joins } : {}),
        });
      }
      const ended = child.endRead();
      if (ended !== undefined) judge.onEvent(afterEnd(at, ended));
      await settle();
    };
    await read(T0, ["x", "ERROR 1", "a"]);
    // The read ended before the 2 after: the notice went with what it had.
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["x", "ERROR 1", "a"]]);
    expect(w.sentGroups).toEqual([1]);
    await read(T0 + 100, ["b", "c", "ERROR 2", "d", "ERROR 3", "e", "f", "g"]);
    // The sent of the first notice reaches the child late: it stops nothing.
    child.sent(1);
    await read(T0 + 200, ["h"]);
    await w.advance(T0 + 5_000);
    expect(w.notices.map((n) => bodies(n.text))).toEqual([
      ["x", "ERROR 1", "a"],
      ["c", "ERROR 2", "d", "ERROR 3", "e", "f"],
    ]);
  });
});

describe("no debounce wait, with after: the after of the same read", () => {
  function lines(
    restart: WatchSpec["restart"],
    buffer?: NonNullable<WatchSpec["message"]>["buffer"],
  ) {
    const w = world();
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart,
          message: {
            boundary: "line",
            match: { patterns: ["ERROR"], extends: { after: 2 } },
            ...(buffer !== undefined ? { buffer } : {}),
          },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    const event = async (ev: WatchChildEvent): Promise<void> => {
      judge.onEvent(ev);
      await settle();
    };
    return { w, judge, event };
  }

  test("the notice waits for the child's after_end, then goes with the after it got", async () => {
    const { w, event } = lines("never");
    await event(message(T0, "ERROR", H1));
    await event(after(T0, "a"));
    await event(after(T0, "b"));
    expect(w.notices).toEqual([]);
    expect(w.sentGroups).toEqual([]);
    await event(afterEnd(T0));
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["ERROR", "a", "b"]]);
    expect(w.sentGroups).toEqual([1]);
  });

  test("a message that joins in the read goes into the same notice", async () => {
    const { w, event } = lines("never");
    await event(message(T0, "ERROR 1", H1));
    await event(after(T0, "a"));
    await event(message(T0, "ERROR 2", H2, { group: 2, joins: 1 }));
    await event(after(T0, "b", 2));
    await event(afterEnd(T0, 2));
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["ERROR 1", "a", "ERROR 2", "b"]]);
    expect(w.sentGroups).toEqual([2]);
  });

  test("an after_end of a group not open, and an after of a later read, change nothing", async () => {
    const { w, event } = lines({ every: "1m" });
    await event(message(T0, "ERROR", H1));
    await event(afterEnd(T0, 7));
    expect(w.notices).toEqual([]);
    await event(afterEnd(T0));
    await event(after(T0 + 100, "late"));
    await event(afterEnd(T0 + 100));
    await w.advance(T0 + 5_000);
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["ERROR"]]);
  });

  test("a notice begun after the one before closed in the same read is a notice of its own", async () => {
    const { w, event } = lines({ every: "1m" }, { queue: 1 });
    await event(message(T0, "ERROR 1", H1));
    await event(after(T0, "a"));
    await event(after(T0, "b"));
    await event(afterEnd(T0));
    await event(message(T0, "ERROR 2", H2, { group: 2 }));
    await event(afterEnd(T0, 2));
    await w.advance(T0 + 5_000);
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["ERROR 1", "a", "b"], ["ERROR 2"]]);
  });

  test("the end of the run closes it", async () => {
    const { w, event } = lines({ every: "1m" });
    await event(message(T0, "ERROR", H1));
    await event(after(T0, "a"));
    expect(w.notices).toEqual([]);
    await event(exit(T0 + 10, 0));
    expect(w.notices.map((n) => bodies(n.text))).toEqual([["ERROR", "a"]]);
  });

  test("max_wait and max_count close it before the after_end", async () => {
    const waited = lines({ every: "1m" }, { debounce: { max_wait: "1s" } });
    await waited.event(message(T0, "ERROR", H1));
    await waited.w.advance(T0 + 999);
    expect(waited.w.notices).toEqual([]);
    await waited.w.advance(T0 + 1_000);
    expect(waited.w.notices.map((n) => bodies(n.text))).toEqual([["ERROR"]]);
    expect(waited.w.sentGroups).toEqual([1]);
    const counted = lines({ every: "1m" }, { debounce: { max_count: 1 } });
    await counted.event(message(T0, "ERROR", H1));
    expect(counted.w.notices.map((n) => bodies(n.text))).toEqual([["ERROR"]]);
  });
});

describe("extends (the messages before and after a selected one)", () => {
  function lines(over: NonNullable<WatchSpec["message"]>) {
    const w = world();
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: "never",
          message: { boundary: "line", match: { extends: { before: 2, after: 5 } }, ...over },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    const event = async (at: number, ev: WatchChildEvent): Promise<void> => {
      await w.advance(at);
      judge.onEvent(ev);
      await settle();
    };
    return { w, judge, event };
  }
  const BUFFER = { debounce: { wait: "2s" }, queue: 10 };

  test("one notice: the messages before, the selected one, then each after, each after putting the send off", async () => {
    const { w, event } = lines({ buffer: BUFFER });
    await event(T0, message(T0, "hit", H1, { before: ["b1", "b2"] }));
    await event(T0 + 1_500, after(T0 + 1_500, "a1"));
    await event(T0 + 3_000, after(T0 + 3_000, "a2"));
    await w.advance(T0 + 4_999);
    expect(w.notices).toEqual([]);
    await w.advance(T0 + 5_000);
    const text = w.notices[0]?.text ?? "";
    expect(headOf(text)).toMatchObject({ message: 5, match: 1, extend: 4 });
    expect(bodies(text)).toEqual(["b1", "b2", "hit", "a1", "a2"]);
    // The before were cut at the selected one's time; each after is measured
    // from it.
    expect(linesOf(text)).toEqual([
      { cluster: 0, ts_delta: 0, body: "b1" },
      { cluster: 0, ts_delta: 0, body: "b2" },
      { cluster: 0, ts: "2026-12-11T00:00:00.000Z", body: "hit" },
      { cluster: 0, ts_delta: 1_500, body: "a1" },
      { cluster: 0, ts_delta: 3_000, body: "a2" },
    ]);
  });

  test("a message that joins is added to the notice not yet sent, and counts as one notice", async () => {
    const { w, event } = lines({ buffer: { debounce: { wait: "2s", max_count: 2 }, queue: 10 } });
    await event(T0, message(T0, "hit 1", H1));
    await event(T0 + 1_000, after(T0 + 1_000, "a"));
    await event(T0 + 1_500, message(T0 + 1_500, "hit 2", H2, { group: 2, joins: 1 }));
    await event(T0 + 2_000, after(T0 + 2_000, "b", 2));
    expect(w.notices).toEqual([]);
    await w.advance(T0 + 4_000);
    expect(bodies(w.notices[0]?.text ?? "")).toEqual(["hit 1", "a", "hit 2", "b"]);
    expect(w.sentGroups).toEqual([2]);
  });

  test("max_wait closes the notice: what comes after it is dropped, a message that joins begins a new one", async () => {
    const { w, event } = lines({
      buffer: { debounce: { wait: "2s", max_wait: "3s" }, queue: 10 },
    });
    await event(T0, message(T0, "hit 1", H1));
    await event(T0 + 1_500, after(T0 + 1_500, "a1"));
    await event(T0 + 2_900, after(T0 + 2_900, "a2"));
    await w.advance(T0 + 3_000);
    expect(bodies(w.notices[0]?.text ?? "")).toEqual(["hit 1", "a1", "a2"]);
    expect(w.sents).toEqual([T0 + 3_000]);
    await event(T0 + 3_100, after(T0 + 3_100, "a3"));
    await event(T0 + 3_200, message(T0 + 3_200, "hit 2", H2, { group: 2, joins: 1 }));
    await w.advance(T0 + 6_200);
    expect(w.notices).toHaveLength(2);
    expect(bodies(w.notices[1]?.text ?? "")).toEqual(["hit 2"]);
  });

  test("max_count cuts the notice the same way", async () => {
    const { w, event } = lines({ buffer: { debounce: { wait: "2s", max_count: 1 }, queue: 10 } });
    await event(T0, message(T0, "hit", H1, { before: ["b"] }));
    expect(bodies(w.notices[0]?.text ?? "")).toEqual(["b", "hit"]);
    await event(T0 + 100, after(T0 + 100, "a"));
    await w.advance(T0 + 5_000);
    expect(w.notices).toHaveLength(1);
  });

  test("the end of the run ends the adding: the notice waits for its send", async () => {
    const { w, judge, event } = lines({ buffer: BUFFER });
    await event(T0, message(T0, "hit", H1));
    judge.onEvent(exit(T0 + 100, 0));
    await settle();
    // A natural end sends what waits at once (W18).
    expect(bodies(w.notices[0]?.text ?? "")).toEqual(["hit"]);
  });
});

describe("the shape of a notice: clusters, ts and ts_delta", () => {
  function judged(over: NonNullable<WatchSpec["message"]>, options = {}) {
    const w = world(options);
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1h" }, message: { boundary: "line", ...over } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    const event = async (at: number, ev: WatchChildEvent): Promise<void> => {
      await w.advance(at);
      judge.onEvent(ev);
      await settle();
    };
    return { w, judge, event };
  }
  function selected(
    at: number,
    body: Extract<WatchChildEvent, { ev: "message" }>["body"],
    group: number,
    before: readonly (readonly [number, string])[] = [],
  ): WatchChildEvent {
    return {
      ev: "message",
      id: ID,
      at,
      bytes: "text" in body ? body.text.length : 80_000,
      hash: H1,
      body,
      ...(before.length > 0
        ? {
            before: before.map(([b, text]) => ({ at: b, bytes: text.length, body: { text } })),
          }
        : {}),
      group,
    };
  }
  const FILE = "/s/watch/1-2/w1-20261211T000000Z-0a1b2c3d.txt";

  test("the notices gathered in the wait are its clusters, each measured from its selected message", async () => {
    const { w, event } = judged({
      match: { extends: { before: 2, after: 1 } },
      buffer: { debounce: { wait: "2s" }, queue: 10 },
    });
    const S0 = T0 + 190;
    const S1 = T0 + 250;
    const S2 = T0 + 600;
    await event(
      S0,
      selected(S0, { text: "matched\n" }, 1, [
        [S0 - 8, "before\n"],
        [S0 - 5, "before\n"],
      ]),
    );
    await event(S0 + 30, after(S0 + 30, "after\n", 1));
    await event(S1, selected(S1, { text: "matched\n" }, 2));
    await event(S1 + 125, after(S1 + 125, "after\n", 2));
    await event(
      S2,
      selected(S2, { file: FILE, kept_bytes: 80_000 }, 3, [
        [S2 - 215, "before\n"],
        [S2 - 210, "before\n"],
      ]),
    );
    await event(S2 + 50, after(S2 + 50, "after\n", 3));
    await w.advance(S2 + 50 + 2_000);
    expect(w.notices).toHaveLength(1);
    const text = w.notices[0]?.text ?? "";
    expect(headOf(text)).toMatchObject({
      type: "cmd_output",
      message: 10,
      match: 3,
      extend: 7,
      file_expiry: WATCH_FILE_EXPIRY,
    });
    expect(linesOf(text)).toEqual([
      { cluster: 0, ts_delta: -8, body: "before\n" },
      { cluster: 0, ts_delta: -5, body: "before\n" },
      { cluster: 0, ts: "2026-12-11T00:00:00.190Z", body: "matched\n" },
      { cluster: 0, ts_delta: 30, body: "after\n" },
      { cluster: 1, ts: "2026-12-11T00:00:00.250Z", body: "matched\n" },
      { cluster: 1, ts_delta: 125, body: "after\n" },
      { cluster: 2, ts_delta: -215, body: "before\n" },
      { cluster: 2, ts_delta: -210, body: "before\n" },
      { cluster: 2, ts: "2026-12-11T00:00:00.600Z", file: FILE, bytes: 80_000 },
      { cluster: 2, ts_delta: 50, body: "after\n" },
    ]);
  });

  test("a selected message that joins goes on its cluster, and the after past it are measured from it", async () => {
    const { w, event } = judged({
      match: { extends: { after: 5 } },
      buffer: { debounce: { wait: "2s" } },
    });
    await event(T0, message(T0, "hit 1", H1, { group: 1 }));
    await event(T0 + 10, after(T0 + 10, "a", 1));
    await event(T0 + 20, message(T0 + 20, "hit 2", H2, { group: 2, joins: 1 }));
    await event(T0 + 25, after(T0 + 25, "b", 2));
    await w.advance(T0 + 2_025);
    expect(linesOf(w.notices[0]?.text ?? "")).toEqual([
      { cluster: 0, ts: "2026-12-11T00:00:00.000Z", body: "hit 1" },
      { cluster: 0, ts_delta: 10, body: "a" },
      { cluster: 0, ts: "2026-12-11T00:00:00.020Z", body: "hit 2" },
      { cluster: 0, ts_delta: 5, body: "b" },
    ]);
  });

  test("a message selected while its run was on says nothing of how the run ended, sent after it or not", async () => {
    const { w, event } = judged({ buffer: { debounce: { wait: "2s" } } });
    await event(T0, message(T0, "x", H1));
    await event(T0 + 100, exit(T0 + 100, 2));
    await w.advance(T0 + 2_000);
    expect(linesOf(w.notices[0]?.text ?? "")).toEqual([
      { cluster: 0, ts: "2026-12-11T00:00:00.000Z", body: "x" },
    ]);
    expect(headOf(w.notices[0]?.text)).not.toHaveProperty("started_at");
  });

  test("messages whose lines are over 256 KiB go into a file, and the conversation has the head alone", async () => {
    const { w, event } = judged({ buffer: { debounce: { wait: "2s" }, queue: 20 } });
    const big = "y".repeat(30_000);
    for (let i = 0; i < 9; i++) await event(T0 + i, message(T0 + i, big, H1, { group: i + 1 }));
    await w.advance(T0 + 2_008);
    expect(w.notices).toHaveLength(1);
    const text = w.notices[0]?.text ?? "";
    expect(text.split("\n")).toHaveLength(1);
    const jsonl = w.written[0] ?? "";
    expect(jsonl.length).toBeGreaterThan(WATCH_NOTICE_INLINE_MAX_BYTES);
    expect(headOf(text)).toMatchObject({
      type: "cmd_output",
      message: 9,
      match: 9,
      extend: 0,
      file: "/s/watch/1-2/w1-notice.jsonl",
      bytes: jsonl.length,
      file_expiry: WATCH_FILE_EXPIRY,
    });
    expect(bodies(`head\n${jsonl.trimEnd()}`)).toEqual(Array.from({ length: 9 }, () => big));
    // The file is written before the notice goes in, in its turn.
    expect(w.order.indexOf("write")).toBeLessThan(w.order.indexOf("notify-start"));
  });

  test("a file that could not be written: the head says why, and the notice still went", async () => {
    const { w, event } = judged(
      { buffer: { debounce: { wait: "2s" }, queue: 20 } },
      { writeError: "ENOSPC" },
    );
    const big = "y".repeat(30_000);
    for (let i = 0; i < 9; i++) await event(T0 + i, message(T0 + i, big, H1, { group: i + 1 }));
    await w.advance(T0 + 2_008);
    const head = headOf(w.notices[0]?.text);
    expect(head).toMatchObject({ message: 9, file_error: "ENOSPC" });
    expect(head).not.toHaveProperty("file");
  });

  describe("while its file is being written", () => {
    /** 9 messages of 30 KiB that go into one notice, its file held until
     * the test releases it; a failure is told at the first. */
    async function writing() {
      const { w, judge, event } = judged(
        { buffer: { debounce: { wait: "2s" }, queue: 20 }, fail_after: 1 },
        { holdWrite: true },
      );
      const big = "y".repeat(30_000);
      for (let i = 0; i < 9; i++) await event(T0 + i, message(T0 + i, big, H1, { group: i + 1 }));
      return { w, judge, event };
    }

    test.each(["abort", "user_abort", "moved"] as const)(
      "a stop (%s) meanwhile: the notice does not go in once the file is written, nor what waited behind it",
      async (reason) => {
        const { w, judge, event } = await writing();
        await w.advance(T0 + 2_008);
        expect(w.order).toContain("write");
        // The failure told after it waits for it.
        await event(T0 + 2_009, exit(T0 + 2_009, 1));
        judge.abort(reason);
        await settle();
        w.heldWrites.shift()?.();
        await settle();
        expect(w.notices).toEqual([]);
        expect(w.order.filter((step) => step !== "report" && step !== "report+notice")).toEqual([
          "write",
          `ended:${reason}`,
          "write-end",
        ]);
      },
    );

    test("a natural end meanwhile waits for the file, adds the notice, then ends (W18)", async () => {
      const w = world({ holdWrite: true });
      const judge = new WatchJudge(
        recordOf(
          spec({
            restart: "never",
            message: { boundary: "line", buffer: { debounce: { wait: "2s" }, queue: 20 } },
          }),
        ),
        w.host,
      );
      judge.begin(T0);
      judge.onEvent(started(T0));
      const big = "y".repeat(30_000);
      for (let i = 0; i < 9; i++) judge.onEvent(message(T0 + i, big, H1, { group: i + 1 }));
      judge.onEvent(exit(T0 + 10, 0));
      await settle();
      expect(w.order).toContain("write");
      expect(w.ends).toEqual([]);
      w.heldWrites.shift()?.();
      // The file, the notice, its record and report, then the end.
      await settle();
      await settle();
      expect(w.notices).toHaveLength(1);
      expect(headOf(w.notices[0]?.text)).toMatchObject({
        message: 9,
        file: "/s/watch/1-2/w1-notice.jsonl",
      });
      expect(w.order.filter((step) => step !== "report" && step !== "report+notice")).toEqual([
        "write",
        "write-end",
        "notify-start",
        "notify-end",
        "ended:done",
      ]);
    });
  });
});

describe("fail_after", () => {
  test("tells the failure at the fail_after-th in a row, once more at twice that, then the recovery", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1s" }, message: { fail_after: 2 } })),
      w.host,
    );
    judge.begin(T0);
    const told = (): string[] => w.notices.map((n) => headOf(n.text)?.type ?? "?");
    for (let i = 0; i < 6; i++) {
      await w.advance(T0 + i * 1_000);
      judge.onEvent(started(w.clock.now));
      judge.onEvent(
        exit(w.clock.now, i % 2 === 0 ? 1 : null, i % 2 === 0 ? {} : { signal: "SIGTERM" }),
      );
      await settle();
    }
    expect(w.notices).toHaveLength(2);
    expect(headOf(w.notices[0]?.text)).toMatchObject({ type: "failure", failures: 2 });
    expect(headOf(w.notices[1]?.text)).toMatchObject({ type: "failure", failures: 4 });
    await w.advance(T0 + 6_000);
    await runOnce(w, judge, "ok", H1, 0);
    expect(told()).toHaveLength(4);
    expect(told()).toEqual(["failure", "failure", "recovery", "cmd_output"]);
    expect(bodies(w.notices[3]?.text ?? "")).toEqual(["ok"]);
  });

  test("a run run_timeout stopped is a failure; no recovery is told when no failure was", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1s" }, run_timeout: "1s", message: { fail_after: 1 } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(exit(T0 + 1_000, null, { signal: "SIGKILL", killed_by: "run_timeout" }));
    await settle();
    expect(headOf(w.notices[0]?.text)).toMatchObject({ type: "failure", timed_out: true });
    const w2 = world();
    const ok = new WatchJudge(recordOf(spec({ restart: { every: "1s" } })), w2.host);
    ok.begin(T0);
    await runOnce(w2, ok, "", H3, 1);
    await w2.advance(T0 + 1_000);
    await runOnce(w2, ok, "x", H1, 0);
    expect(w2.notices.map((n) => headOf(n.text)?.type)).toEqual(["cmd_output"]);
  });
});

describe("the order of the texts", () => {
  test("each text waits for the one before it, and the record of the last notice never goes back", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(spec({ restart: "never", message: { boundary: "line" } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0 + 1, "a\n", H1));
    await w.advance(T0 + 5);
    judge.onEvent(message(T0 + 5, "b\n", H2));
    await settle();
    // The second waits until the first went in.
    expect(w.notices.map((n) => bodies(n.text)[0])).toEqual(["a\n"]);
    w.held.shift()?.();
    await settle();
    // Once it went in, the next send is armed from the host's time.
    await w.advance(w.clock.now);
    expect(w.notices.map((n) => bodies(n.text)[0])).toEqual(["a\n", "b\n"]);
    w.held.shift()?.();
    await settle();
    expect(judge.record.last_notice?.at).toBe(T0 + 5);
  });

  test("a recovery goes in before the output of the run that recovered, while an earlier text is still going in (W19)", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1s" }, message: { fail_after: 1 } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(exit(T0, 1));
    await settle();
    // The failure notice is held; the next run recovers meanwhile.
    expect(w.notices).toHaveLength(1);
    await w.advance(T0 + 1_000);
    judge.onEvent(started(T0 + 1_000));
    judge.onEvent(message(T0 + 1_000, "ok", H1));
    judge.onEvent(exit(T0 + 1_000, 0));
    await settle();
    expect(w.notices).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      w.held.shift()?.();
      await settle();
    }
    expect(w.notices.map((n) => headOf(n.text)?.type)).toEqual([
      "failure",
      "recovery",
      "cmd_output",
    ]);
  });
});

describe("the watch child", () => {
  test("an exit with no run on (the child ended between runs) changes nothing", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "10s" } })), w.host);
    judge.begin(T0);
    await runOnce(w, judge, "a", H1, 0);
    judge.onEvent(exit(T0 + 1_000, null, { stderr_head: "watch の子プロセスが終わった" }));
    await w.advance(T0 + 10_000);
    expect(judge.record.failures).toBe(0);
    expect(w.starts.map((s) => s.at - T0)).toEqual([0, 10_000]);
  });
});

describe("until and abort", () => {
  test("until stops the run on, adds the text of the end, and starts no more", async () => {
    const w = world();
    const until = new Date(T0 + 15_000).toISOString();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "10s" }, lifetime: { until } })),
      w.host,
    );
    judge.begin(T0);
    await runOnce(w, judge, "a", H1, 0);
    await w.advance(T0 + 10_000);
    judge.onEvent(started(T0 + 10_000));
    await w.advance(T0 + 15_000);
    expect(w.stops).toEqual([T0 + 15_000]);
    expect(headOf(w.notes[0])).toMatchObject({ type: "end", reason: "until" });
    expect(w.ends).toEqual(["until"]);
    judge.onEvent(exit(T0 + 15_001, null, { signal: "SIGTERM", killed_by: "stop" }));
    await w.advance(T0 + 60_000);
    expect(w.starts).toHaveLength(2);
    expect(w.notices).toHaveLength(1);
  });

  test("a registration begun past its until ends at once", async () => {
    const w = world();
    const until = new Date(T0 + 1_000).toISOString();
    const judge = new WatchJudge(recordOf(spec({ restart: "never", lifetime: { until } })), w.host);
    judge.begin(T0 + 2_000);
    await settle();
    expect(w.starts).toEqual([]);
    expect(w.ends).toEqual(["until"]);
  });

  test("abort stops the run, drops what was gathered, and adds nothing", async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(
        spec({
          restart: "never",
          message: { boundary: "line", buffer: { debounce: { wait: "5s" } } },
        }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0, "x\n", H1));
    judge.abort("abort");
    await w.advance(T0 + 10_000);
    expect(w.stops).toEqual([T0]);
    expect(w.notices).toEqual([]);
    expect(w.notes).toEqual([]);
    expect(w.ends).toEqual(["abort"]);
  });
});
