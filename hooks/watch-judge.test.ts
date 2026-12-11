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
//   - `notify`: "changed" は前の 1 回分と比べ、最初の回も通知する。"nonempty" は空 (trim
//     して空) を通知しない
//   - `boundary: "run"` で 0 以外で終わった回は、通知も比較の値の更新もしない。"line" は
//     届いた時点で通知する
//   - `debounce` は 1 回分ごとに待ちを延ばし (上限 60 秒)、`throttle` は送る間隔の下限、
//     `queue` は待ちの間に来た新しい方から何個をまとめるか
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
import { EMPTY_PIECE_HASH, type WatchRecord, type WatchSpec } from "@ccmsg/protocol/watch";
import { type JudgeHost, retryWaitMs, WatchJudge } from "./watch-judge.ts";

const T0 = Date.parse("2026-12-11T00:00:00Z");
const ID = "w1";
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);

interface Timer {
  at: number;
  fn: (now: number) => void;
  cancelled: boolean;
}

/** A host whose clock the test moves (`advance`), recording what the judge
 * did. */
function world(options: { hold?: boolean } = {}) {
  /** With `hold`, each notice waits until the test releases it (in turn). */
  const held: (() => void)[] = [];
  const clock = { now: T0 };
  const timers: Timer[] = [];
  const starts: { at: number; record: WatchRecord }[] = [];
  const stops: number[] = [];
  const notices: { at: number; text: string }[] = [];
  const notes: string[] = [];
  const reports: WatchRecord[] = [];
  const ends: string[] = [];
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
    notify: async (text) => {
      notices.push({ at: clock.now, text });
      if (options.hold === true) await new Promise<void>((release) => held.push(release));
      return true;
    },
    note: async (text) => {
      notes.push(text);
    },
    report: (record) => {
      reports.push(record);
    },
    ended: (_id, reason) => {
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
    reports,
    ends,
    advance,
    sleepUntil,
    held,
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
function message(at: number, text: string, hash: string): WatchChildEvent {
  return { ev: "message", id: ID, at, bytes: text.length, hash, body: { text } };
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
      await runOnce(w, judge, "", EMPTY_PIECE_HASH, 1);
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
    expect(w.notices.map((n) => n.text.split("\n")[1])).toEqual(["done"]);
    expect(w.notes).toHaveLength(1);
    expect(w.notes[0]).toStartWith("[ccmsg watch] 登録が終わった ");
    expect(w.notes[0]).toContain('"reason":"succeeded"');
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
    expect(w.notices[0]?.text).toStartWith("[ccmsg watch] 観測コマンドが失敗した");
    expect(w.notices[0]?.text).toContain('"exit_code":2');
    expect(w.notices[0]?.text).toContain("標準エラーの先頭:\nboom");
    expect(w.ends).toEqual(["failed"]);
  });

  test("a start that failed is told at once", async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: "never" })), w.host);
    judge.begin(T0);
    judge.onEvent({ ev: "start_failed", id: ID, at: T0, error: "no shell" });
    await settle();
    expect(w.notices[0]?.text).toContain('"error":"no shell"');
    expect(w.ends).toEqual(["failed"]);
  });
});

describe("notify", () => {
  test('"changed" tells the first piece and each change, not a repeat', async () => {
    const w = world();
    const judge = new WatchJudge(recordOf(spec({ restart: { every: "1s" } })), w.host);
    judge.begin(T0);
    for (const [i, hash] of [H1, H1, H2, H2, H1].entries()) {
      await w.advance(T0 + i * 1_000);
      await runOnce(w, judge, hash.slice(0, 1), hash, 0);
    }
    expect(w.notices.map((n) => n.text.split("\n")[1])).toEqual(["1", "2", "1"]);
  });

  test('"nonempty" tells every piece but the empty ones', async () => {
    const w = world();
    const judge = new WatchJudge(
      recordOf(spec({ restart: { every: "1s" }, message: { notify: "nonempty" } })),
      w.host,
    );
    judge.begin(T0);
    for (const [i, hash] of [H1, EMPTY_PIECE_HASH, H1].entries()) {
      await w.advance(T0 + i * 1_000);
      await runOnce(w, judge, hash === EMPTY_PIECE_HASH ? "" : "x", hash, 0);
    }
    expect(w.notices).toHaveLength(2);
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
    // The same as the last told: not told again, the failed one not counted.
    await runOnce(w, judge, "a", H1, 0);
    expect(w.notices.map((n) => n.text.split("\n")[1])).toEqual(["a"]);
  });

  test('with boundary "line", each line is told as it comes, a failed run\'s too', async () => {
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
    judge.onEvent(exit(T0 + 3, 1));
    await settle();
    expect(w.notices).toHaveLength(3);
    expect(w.notices[2]?.text).toStartWith("[ccmsg watch] 観測コマンドが失敗した");
  });
});

describe("debounce, throttle and queue", () => {
  function lines(over: WatchSpec["message"]) {
    const w = world();
    const judge = new WatchJudge(
      recordOf(
        spec({ restart: "never", message: { boundary: "line", notify: "nonempty", ...over } }),
      ),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    const line = async (at: number, text: string): Promise<void> => {
      await w.advance(at);
      judge.onEvent(message(at, text, H1));
      await settle();
    };
    return { w, judge, line };
  }

  test("debounce waits until the pieces pause, and sends the newest `queue` of them", async () => {
    const { w, line } = lines({ debounce: "2s", queue: 2 });
    await line(T0 + 0, "a");
    await line(T0 + 1_000, "b");
    await line(T0 + 2_500, "c");
    await w.advance(T0 + 4_499);
    expect(w.notices).toEqual([]);
    await w.advance(T0 + 4_500);
    expect(w.notices).toHaveLength(1);
    const text = w.notices[0]?.text ?? "";
    expect(text).toContain('"pieces":2');
    expect(text).not.toContain("\na");
    expect(text).toContain("\nb");
    expect(text).toContain("\nc");
  });

  test("debounce waits 60 s at most from the first piece", async () => {
    const { w, line } = lines({ debounce: "5s", queue: 100 });
    for (let at = 0; at <= 70_000; at += 1_000) await line(T0 + at, String(at));
    expect(w.notices.map((n) => n.at - T0)[0]).toBe(60_000);
  });

  test("throttle keeps notices apart, gathering what comes meanwhile", async () => {
    const { w, line } = lines({ throttle: "10s", queue: 5 });
    await line(T0 + 0, "a");
    expect(w.notices.map((n) => n.at - T0)).toEqual([0]);
    await line(T0 + 1_000, "b");
    await line(T0 + 2_000, "c");
    await w.advance(T0 + 9_999);
    expect(w.notices).toHaveLength(1);
    await w.advance(T0 + 10_000);
    expect(w.notices.map((n) => n.at - T0)).toEqual([0, 10_000]);
    expect(w.notices[1]?.text).toContain('"pieces":2');
  });

  test("with neither, each piece goes at once", async () => {
    const { w, line } = lines({});
    await line(T0 + 0, "a");
    await line(T0 + 1, "b");
    expect(w.notices.map((n) => n.at - T0)).toEqual([0, 1]);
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
    const told = (): string[] =>
      w.notices.map((n) => (n.text.split(" ")[2] ?? "").replace(/\(.*$/, ""));
    for (let i = 0; i < 6; i++) {
      await w.advance(T0 + i * 1_000);
      judge.onEvent(started(w.clock.now));
      judge.onEvent(
        exit(w.clock.now, i % 2 === 0 ? 1 : null, i % 2 === 0 ? {} : { signal: "SIGTERM" }),
      );
      await settle();
    }
    expect(w.notices).toHaveLength(2);
    expect(w.notices[0]?.text).toContain('"failures":2');
    expect(w.notices[1]?.text).toContain('"failures":4');
    await w.advance(T0 + 6_000);
    await runOnce(w, judge, "ok", H1, 0);
    expect(told()).toHaveLength(4);
    expect(w.notices[2]?.text).toStartWith("[ccmsg watch] 観測コマンドが失敗から復旧した");
    expect(w.notices[3]?.text.split("\n")[1]).toBe("ok");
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
    expect(w.notices[0]?.text).toContain('"timed_out":true');
    const w2 = world();
    const ok = new WatchJudge(recordOf(spec({ restart: { every: "1s" } })), w2.host);
    ok.begin(T0);
    await runOnce(w2, ok, "", EMPTY_PIECE_HASH, 1);
    await w2.advance(T0 + 1_000);
    await runOnce(w2, ok, "x", H1, 0);
    expect(w2.notices.map((n) => n.text.split(" ")[2])).toEqual(["観測コマンドの出力"]);
  });
});

describe("the order of the texts", () => {
  test("each text waits for the one before it, and the record of the last notice never goes back", async () => {
    const w = world({ hold: true });
    const judge = new WatchJudge(
      recordOf(spec({ restart: "never", message: { boundary: "line", notify: "nonempty" } })),
      w.host,
    );
    judge.begin(T0);
    judge.onEvent(started(T0));
    judge.onEvent(message(T0 + 1, "a\n", H1));
    await w.advance(T0 + 5);
    judge.onEvent(message(T0 + 5, "b\n", H2));
    await settle();
    // The second waits until the first went in.
    expect(w.notices.map((n) => n.text.split("\n")[1])).toEqual(["a"]);
    w.held.shift()?.();
    await settle();
    expect(w.notices.map((n) => n.text.split("\n")[1])).toEqual(["a", "b"]);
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
    expect(w.notices.map((n) => n.text.split(" ")[2])).toEqual([
      "観測コマンドが失敗した",
      "観測コマンドが失敗から復旧した",
      "観測コマンドの出力",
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
    expect(w.notes[0]).toContain('"reason":"until"');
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
      recordOf(spec({ restart: "never", message: { boundary: "line", debounce: "5s" } })),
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
