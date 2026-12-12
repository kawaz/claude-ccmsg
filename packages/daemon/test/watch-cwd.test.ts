// The tool watch's `owner: "cwd"` registrations as the daemon holds them
// (DR-0077 §8, §18, §20), with the clock replaced: kept on disk with the cwd
// they belong to, moved to a newer session of that cwd once `handoff_delay`
// passed from its start, and to the newest session of the cwd when the
// process that runs them ends.
//
// 保証内容:
//   - "cwd" の登録は、実行している run と、属する cwd (名乗りの所在) と、見つけたセッション (最初は
//     登録したセッション) と共に保存される
//   - 同じ cwd で登録より後かつ実行しているプロセスより後に起動したセッションには、その起動から
//     handoff_delay が経つまで移さず、経ったら移す (出力のファイルの置き場はそのプロセスのもの、
//     session_id はそのセッション、実行の回数は 0 から)。移した元のプロセスの報告は登録を戻さず、
//     止めたこと ("moved") を答える
//   - 新しいセッションには起動時に cwd の "cwd" の登録の一覧 (移る時刻を含む) を 1 回だけ見せ、
//     実行しているセッションには、最終更新が 5 分以内の時だけ移る予告を 1 回だけ足す
//   - 予告した新しいセッションが期限の前に終わったら、実行しているセッションに取り消しを足し
//     (最終更新が 5 分以内の時)、移さない。予告していなければ取り消しも足さない
//   - 実行しているプロセスが終わると、待たずに同じ cwd の最も新しいセッションへ移す。同じ cwd に
//     セッションが無ければ保存して待ち、次に名乗ったセッションへ移して一覧を見せる。同じセッションの
//     プロセスへ移した時は実行の回数を続ける
//   - 登録より前に起動していたセッションも、初めて受け取った時に一覧を 1 回見せる。登録したセッション
//     には見せない
//   - 同じ cwd の新しいセッションが 2 つある時は、それぞれの期限で移り、期限を過ぎたものが複数なら
//     最も新しいセッションへ移す
//   - 別の cwd のセッション、登録より前に起動したセッション、同じセッションの後から起動した
//     プロセス (§9)、その登録を受けない module のセッション (takes が false) には、移さず何も足さない
//   - 待ちの期限は、module の読み込み直しと daemon の作り直しで延びず、予告と一覧も繰り返さない
//   - until を過ぎた登録は移さず、待機のものは消す
//   - 移した先に開始を頼めなかった登録は、そのプロセスのための待機になり他へ移らない。そのプロセス
//     が終わると、同じ cwd のセッションへ移り、前に移した元のプロセスへ戻った時はその報告を受ける
//   - status と abort の範囲は、同じ cwd の "cwd" の登録 (他のセッションが実行しているもの・待機の
//     もの) を含む。待機のものは止めると消える
//   - 予告の判定は、実行しているセッションの最終更新が分からない (unknown) 間は保留し、一覧だけ
//     見せる。分かった後の回で予告する。保留は保存にも残る
//   - 足せなかった一覧・予告 (noteNotAdded) は、次の回にもう一度作る
//   - 移動の停止が届く前に、移動元のプロセスがその登録を終えた (until 等) と報告したら、登録は
//     終わり、移動先は止める対象として返す
//   - 保存のファイルは、属する cwd と見つけたセッションを書いて読み戻す。owner が "cwd" なのに
//     handoff が無い項目と、"cwd" でないのに handoff がある項目は、daemon.log に書いて除く
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type WatchSpec,
  watchCwdListText,
  watchMoveAheadText,
  watchMoveOffText,
} from "@ccmsg/protocol";
import {
  type WatchActivity,
  type WatchLiveRun,
  type WatchNote,
  WatchRegistry,
  type WatchRunner,
  type WatchSaved,
} from "../src/watch-registry.ts";
import { readWatchSaved, writeWatchSaved } from "../src/watch-saved.ts";

const CWD = "/c";
const SPEC: WatchSpec = {
  description: "checks",
  cmd: "c",
  restart: { every: "5m" },
  owner: "cwd",
  lifetime: { handoff_delay: "10s" },
};
/** The session that registers, at 5_000. */
const P: WatchRunner = { owner: { pid: 10, startedAt: 1_000 }, sid: "s-p", runId: "p1" };
const P2: WatchRunner = { ...P, runId: "p2" };
/** Sessions of the cwd started after the registration. */
const N: WatchRunner = { owner: { pid: 20, startedAt: 6_000 }, sid: "s-n", runId: "n1" };
const N2: WatchRunner = { owner: { pid: 30, startedAt: 7_000 }, sid: "s-n2", runId: "m1" };
/** A session of the cwd started before the registration. */
const O: WatchRunner = { owner: { pid: 5, startedAt: 500 }, sid: "s-o", runId: "o1" };
/** A session of another cwd. */
const X: WatchRunner = { owner: { pid: 40, startedAt: 6_500 }, sid: "s-x", runId: "x1" };
/** The same session as P's, in a later process. */
const Q: WatchRunner = { owner: { pid: 50, startedAt: 6_200 }, sid: "s-p", runId: "q1" };

function dirOf(runner: WatchRunner): string {
  return `/s/${String(runner.owner.pid)}-${String(runner.owner.startedAt)}`;
}

function live(runner: WatchRunner, cwd: string = CWD): WatchLiveRun {
  return { runner, cwd, takes: () => true };
}

const ACTIVE = (): WatchActivity => "recent";
const IDLE = (): WatchActivity => "idle";
const UNKNOWN = (): WatchActivity => "unknown";

function registry(options: { saved?: WatchSaved; at?: number } = {}) {
  const clock = { at: options.at ?? 5_000 };
  const saves: WatchSaved[] = [];
  let n = 0;
  const r = new WatchRegistry({
    now: () => clock.at,
    newId: () => `w${String(++n)}`,
    dirOf: (owner) => `/s/${String(owner.pid)}-${String(owner.startedAt)}`,
    save: (saved) => {
      saves.push(saved);
      return true;
    },
    ...(options.saved !== undefined ? { saved: options.saved } : {}),
  });
  const last = (): WatchSaved => saves.at(-1) ?? { watches: [], holders: [], stopped: [] };
  return { r, last, clock };
}

/** A registry with SPEC registered by P at 5_000. */
function registered(spec: WatchSpec = SPEC) {
  const made = registry();
  const record = made.r.register(spec, "/work", dirOf(P), P, CWD);
  return { ...made, record };
}

describe("kept on disk", () => {
  test("with the run that runs it and the cwd it belongs to", () => {
    const { last, record } = registered();
    expect(last()).toEqual({
      watches: [
        {
          record,
          runner: P,
          handoff: { cwd: CWD, seen: [{ owner: P.owner, sid: "s-p", listed: true, told: false }] },
        },
      ],
      holders: [],
      stopped: [],
    });
  });
});

describe("a new session of the cwd", () => {
  test("is shown the list and the session that runs it is told ahead; it moves once handoff_delay passed from the new session's start", () => {
    const { r, clock, last, record } = registered();
    clock.at = 6_500;
    const runs = [live(P), live(N), live(O), live(X, "/x")];
    const first = r.handOffByCwd(runs, ACTIVE);
    expect(first.moves).toEqual([]);
    expect(first.notes).toEqual([
      {
        to: P,
        text: watchMoveAheadText("s-n", [{ id: record.id, description: "checks", at: 16_000 }]),
        about: { kind: "ahead", session: N.owner, ids: [record.id] },
      },
      {
        to: N,
        text: watchCwdListText(CWD, [
          { id: record.id, description: "checks", session_id: "s-p", moves_at: 16_000 },
        ]),
        about: { kind: "list", session: N.owner, ids: [record.id] },
      },
    ]);
    // Said once.
    clock.at = 6_600;
    expect(r.handOffByCwd(runs, ACTIVE)).toEqual({ moves: [], notes: [] });
    clock.at = 15_999;
    expect(r.handOffByCwd(runs, ACTIVE).moves).toEqual([]);
    clock.at = 16_000;
    const moved = r.handOffByCwd(runs, ACTIVE);
    const handoff = {
      cwd: CWD,
      seen: [
        { owner: P.owner, sid: "s-p", listed: true, told: false },
        { owner: N.owner, sid: "s-n", listed: true, told: true },
      ],
    };
    const now = { ...record, dir: dirOf(N), session_id: "s-n", runs: 0 };
    expect(moved).toEqual({
      moves: [{ entry: { record: now, runner: N, handoff }, from: P }],
      notes: [],
    });
    expect(r.get(record.id)?.runner).toEqual(N);
    expect(last().watches).toEqual([{ record: now, runner: N, handoff }]);
    expect(last().stopped).toEqual([{ id: record.id, owner: P.owner, reason: "moved" }]);
    // The module of the process it left reports it: it is told it moved.
    expect(r.report(P, [{ ...record, runs: 3 }], [])).toEqual({
      taken: [],
      refused: [record.id],
      stopped: [{ id: record.id, reason: "moved" }],
    });
    expect(r.get(record.id)?.runner).toEqual(N);
    // It does not move back to the older session.
    clock.at = 100_000;
    expect(r.handOffByCwd(runs, ACTIVE)).toEqual({ moves: [], notes: [] });
  });

  test("a session whose module does not take it is given nothing and told nothing; the newest that takes it is", () => {
    const { r, clock, record } = registered();
    clock.at = 20_000;
    const refuses: WatchLiveRun = { ...live(N2), takes: () => false };
    const { moves, notes } = r.handOffByCwd([live(P), live(N), refuses], ACTIVE);
    expect(moves.map((m) => m.entry.runner)).toEqual([N]);
    expect(notes.some((n) => n.to === N2)).toBe(false);
    expect(r.get(record.id)?.runner).toEqual(N);
  });

  test("the session that runs it is not told ahead when it did not work lately", () => {
    const { r, clock, record } = registered();
    clock.at = 6_500;
    expect(r.handOffByCwd([live(P), live(N)], IDLE).notes).toEqual([
      {
        to: N,
        text: watchCwdListText(CWD, [
          { id: record.id, description: "checks", session_id: "s-p", moves_at: 16_000 },
        ]),
        about: { kind: "list", session: N.owner, ids: [record.id] },
      },
    ]);
    // Stopping before its time, nothing is called off: nothing was told.
    clock.at = 8_000;
    expect(r.movesCalledOff(N.owner, ACTIVE)).toEqual([]);
  });

  test("that stops before its time calls the move off, told to the session that runs it when it worked lately", () => {
    const { r, clock, record } = registered();
    clock.at = 6_500;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    expect(r.owners()).toEqual([P.owner, N.owner]);
    clock.at = 8_000;
    expect(r.movesCalledOff(N.owner, ACTIVE)).toEqual([
      { to: P, text: watchMoveOffText("s-n", [{ id: record.id, description: "checks" }]) },
    ]);
    r.processEnded(N.owner);
    expect(r.owners()).toEqual([P.owner]);
    clock.at = 20_000;
    expect(r.handOffByCwd([live(P)], ACTIVE)).toEqual({ moves: [], notes: [] });
    expect(r.get(record.id)?.runner).toEqual(P);
  });

  test("that stops before its time is not called off to a session that did not work lately", () => {
    const { r, clock } = registered();
    clock.at = 6_500;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    clock.at = 8_000;
    expect(r.movesCalledOff(N.owner, IDLE)).toEqual([]);
  });

  test("of two, each takes it at its own time, and of those past their time, the newest", () => {
    const { r, clock } = registered();
    clock.at = 7_500;
    const runs = [live(P), live(N), live(N2)];
    r.handOffByCwd(runs, ACTIVE);
    clock.at = 16_000;
    expect(r.handOffByCwd(runs, ACTIVE).moves.map((m) => [m.entry.runner, m.from])).toEqual([
      [N, P],
    ]);
    clock.at = 17_000;
    const second = r.handOffByCwd(runs, ACTIVE).moves;
    expect(second.map((m) => [m.entry.runner, m.from])).toEqual([[N2, N]]);
    expect(second[0]?.entry.record).toMatchObject({ dir: dirOf(N2), session_id: "s-n2" });

    const late = registered();
    late.clock.at = 7_500;
    late.r.handOffByCwd(runs, ACTIVE);
    late.clock.at = 17_500;
    expect(late.r.handOffByCwd(runs, ACTIVE).moves.map((m) => m.entry.runner)).toEqual([N2]);
  });

  test("a session of another cwd, one started before the registration, and the later process of a session another holds take none and are told nothing", () => {
    const { r, clock, record } = registered();
    /** Started after P, before the registration. */
    const Z: WatchRunner = { owner: { pid: 60, startedAt: 4_000 }, sid: "s-z", runId: "z1" };
    clock.at = 100_000;
    const runs = [live(P), live(O), live(Z), live(X, "/x"), live(Q)];
    expect(r.handOffByCwd(runs, ACTIVE)).toEqual({ moves: [], notes: [] });
    expect(r.get(record.id)?.runner).toEqual(P);
  });

  test("a load of the module again and a restart of the daemon do not put its time off, nor say the list and the word ahead again", () => {
    const first = registered();
    first.clock.at = 6_500;
    first.r.handOffByCwd([live(P), live(N)], ACTIVE);
    expect(first.r.movedTo(P2).map((e) => e.record.id)).toEqual([first.record.id]);
    const { r, clock } = registry({ saved: first.last(), at: 15_000 });
    expect(r.movedTo(P2)).toEqual([]);
    expect(r.handOffByCwd([live(P2), live(N)], ACTIVE)).toEqual({ moves: [], notes: [] });
    clock.at = 16_000;
    expect(r.handOffByCwd([live(P2), live(N)], ACTIVE).moves.map((m) => m.from)).toEqual([P2]);
  });
});

describe("the word ahead and the list, when not known or not added", () => {
  test("the word ahead waits while the last activity of the session that runs it is not known; the list does not", () => {
    const first = registered();
    first.clock.at = 6_500;
    const list: WatchNote = {
      to: N,
      text: watchCwdListText(CWD, [
        { id: first.record.id, description: "checks", session_id: "s-p", moves_at: 16_000 },
      ]),
      about: { kind: "list", session: N.owner, ids: [first.record.id] },
    };
    expect(first.r.handOffByCwd([live(P), live(N)], UNKNOWN).notes).toEqual([list]);
    expect(first.r.handOffByCwd([live(P), live(N)], UNKNOWN).notes).toEqual([]);
    // Undecided across a restart.
    const { r } = registry({ saved: first.last(), at: 7_000 });
    expect(r.get(first.record.id)?.handoff?.seen[1]).toEqual({
      owner: N.owner,
      sid: "s-n",
      listed: true,
    });
    expect(r.handOffByCwd([live(P), live(N)], ACTIVE).notes).toEqual([
      {
        to: P,
        text: watchMoveAheadText("s-n", [
          { id: first.record.id, description: "checks", at: 16_000 },
        ]),
        about: { kind: "ahead", session: N.owner, ids: [first.record.id] },
      },
    ]);
    // Known only after its time: nothing is said ahead.
    const late = registered();
    late.clock.at = 6_500;
    late.r.handOffByCwd([live(P), live(N)], UNKNOWN);
    late.clock.at = 16_000;
    expect(late.r.handOffByCwd([live(P), live(N)], ACTIVE).notes).toEqual([]);
  });

  test("a list or a word ahead not added is made again at the next round", () => {
    const { r, clock } = registered();
    clock.at = 6_500;
    const runs = [live(P), live(N)];
    const notes = r.handOffByCwd(runs, ACTIVE).notes;
    expect(notes.map((n) => n.about?.kind)).toEqual(["ahead", "list"]);
    for (const note of notes) r.noteNotAdded(note);
    expect(r.handOffByCwd(runs, ACTIVE).notes).toEqual(notes);
    expect(r.handOffByCwd(runs, ACTIVE).notes).toEqual([]);
  });
});

describe("ended where it was moving from", () => {
  test("before the stop of its move reached that process, it ends, and the run it moved to is to stop it", () => {
    const { r, clock, last, record } = registered();
    clock.at = 16_000;
    const [move] = r.handOffByCwd([live(P), live(N)], ACTIVE).moves;
    expect(move?.from).toEqual(P);
    const taken = r.report(P, [], [{ id: record.id, reason: "until" }]);
    expect(taken.taken).toEqual([record.id]);
    expect(taken.endedMoving?.map((e) => e.runner)).toEqual([N]);
    expect(r.get(record.id)).toBeUndefined();
    expect(r.ofCwd(CWD)).toEqual([]);
    expect(last().stopped).toEqual([{ id: record.id, owner: N.owner, reason: "moved" }]);
    // The run it moved to reports it: it is told to stop, without a word.
    expect(r.report(N, [{ ...record, session_id: "s-n" }], []).stopped).toEqual([
      { id: record.id, reason: "moved" },
    ]);
  });
});

describe("the end of the process that runs it", () => {
  test("moves it at once to the newest session of the cwd", () => {
    const { r, clock, record } = registered();
    clock.at = 7_500;
    r.handOffByCwd([live(P), live(N), live(N2)], ACTIVE);
    expect(r.processEnded(P.owner)).toEqual([]);
    expect(r.get(record.id)).toBeUndefined();
    clock.at = 7_600;
    const round = r.handOffByCwd([live(N), live(N2), live(O)], ACTIVE);
    expect(round.notes).toEqual([]);
    expect(round.moves.map((m) => [m.entry.record, m.entry.runner, m.from])).toEqual([
      [{ ...record, dir: dirOf(N2), session_id: "s-n2", runs: 0 }, N2, undefined],
    ]);
  });

  test("with no session of the cwd, it waits, kept on disk, for the next to name itself, which is shown the list", () => {
    const { r, clock, last, record } = registered();
    r.processEnded(P.owner);
    expect(r.handOffByCwd([live(X, "/x")], ACTIVE)).toEqual({ moves: [], notes: [] });
    expect(last().watches).toEqual([{ record, handoff: { cwd: CWD, seen: [] } }]);
    expect(r.owners()).toEqual([]);
    expect(r.parkedSessions()).toEqual([]);
    clock.at = 6_500;
    const round = r.handOffByCwd([live(N)], ACTIVE);
    expect(round.moves.map((m) => m.entry.runner)).toEqual([N]);
    expect(round.notes).toEqual([
      {
        to: N,
        text: watchCwdListText(CWD, [{ id: record.id, description: "checks", session_id: "s-n" }]),
        about: { kind: "list", session: N.owner, ids: [record.id] },
      },
    ]);
  });

  test("an older session that takes it is shown the list once, when it first takes it", () => {
    const { r, clock, record } = registered();
    r.processEnded(P.owner);
    clock.at = 6_500;
    const round = r.handOffByCwd([live(O)], ACTIVE);
    expect(round.moves.map((m) => m.entry.runner)).toEqual([O]);
    expect(round.notes).toEqual([
      {
        to: O,
        text: watchCwdListText(CWD, [{ id: record.id, description: "checks", session_id: "s-o" }]),
        about: { kind: "list", session: O.owner, ids: [record.id] },
      },
    ]);
    expect(r.handOffByCwd([live(O)], ACTIVE)).toEqual({ moves: [], notes: [] });
  });

  test("the session that registered it is shown no list, even when it takes it back", () => {
    const { r, clock, record } = registered();
    expect(r.handOffByCwd([live(P)], ACTIVE)).toEqual({ moves: [], notes: [] });
    clock.at = 16_000;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    r.release(N, record.id);
    r.processEnded(N.owner);
    const back = r.handOffByCwd([live(P)], ACTIVE);
    expect(back.moves.map((m) => m.entry.runner)).toEqual([P]);
    expect(back.notes).toEqual([]);
  });

  test("moved to a process of the same session (a resume), it goes on counting its runs", () => {
    const { r, record } = registered();
    r.report(P, [{ ...record, runs: 4 }], []);
    r.processEnded(P.owner);
    const resumed: WatchRunner = { owner: { pid: 70, startedAt: 9_000 }, sid: "s-p", runId: "r1" };
    const round = r.handOffByCwd([live(resumed)], ACTIVE);
    expect(round.moves[0]?.entry.record).toMatchObject({ runs: 4, dir: dirOf(resumed) });
  });
});

describe("until", () => {
  test("one whose until passed does not move; ended with its process", () => {
    const { r, clock } = registered({ ...SPEC, lifetime: { until: "1970-01-01T00:00:12Z" } });
    clock.at = 6_500;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    clock.at = 30_000;
    expect(r.handOffByCwd([live(P), live(N)], ACTIVE).moves).toEqual([]);
    expect(r.processEnded(P.owner)).toHaveLength(1);
  });

  test("a parked one whose until passed is dropped", () => {
    const { r, clock, last } = registered({
      ...SPEC,
      lifetime: { until: "1970-01-01T00:00:12Z" },
    });
    r.processEnded(P.owner);
    clock.at = 13_000;
    expect(r.handOffByCwd([live(N)], ACTIVE).moves).toEqual([]);
    expect(last().watches).toEqual([]);
  });
});

describe("one the run it moved to could not be asked to start", () => {
  test("waits for that process, moves nowhere else, and when it ends, goes to the cwd's session, taken back from the process it left", () => {
    const { r, clock, record } = registered();
    clock.at = 16_000;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    r.release(N, record.id);
    expect(r.get(record.id)).toBeUndefined();
    clock.at = 30_000;
    expect(r.handOffByCwd([live(P), live(N), live(N2)], ACTIVE).moves).toEqual([]);
    expect(r.parkedSessions()).toEqual(["s-n"]);
    expect(r.ofCwd(CWD).map((w) => w.record.id)).toEqual([record.id]);
    r.processEnded(N.owner);
    const back = r.handOffByCwd([live(P)], ACTIVE).moves;
    expect(back.map((m) => m.entry.runner)).toEqual([P]);
    expect(r.report(P, [back[0]?.entry.record ?? record], []).taken).toEqual([record.id]);
  });

  test("its process's next run takes it", () => {
    const { r, clock, record } = registered();
    clock.at = 16_000;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    r.release(N, record.id);
    expect(r.movedTo(N).map((e) => [e.record.id, e.handoff?.cwd])).toEqual([[record.id, CWD]]);
  });
});

describe("the reach of status and abort", () => {
  test("the cwd's registrations, run by another session or parked; a parked one stopped is gone", () => {
    const { r, record } = registered();
    const other = r.register(SPEC, "/x", dirOf(X), X, "/x");
    const mine = r.register({ ...SPEC, owner: "session_id" }, "/work", dirOf(N), N, CWD);
    expect(r.ofCwd(CWD).map((w) => w.record.id)).toEqual([record.id]);
    expect(r.ofCwd("/x").map((w) => w.record.id)).toEqual([other.id]);
    expect(r.ofOwner(N.owner).map((e) => e.record.id)).toEqual([mine.id]);
    r.processEnded(P.owner);
    expect(r.ofCwd(CWD)).toEqual([{ record }]);
    expect(r.removeParked(record.id)).toEqual(record);
    expect(r.ofCwd(CWD)).toEqual([]);
    expect(r.removeParked(record.id)).toBeUndefined();
  });
});

describe("the saved file", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("keeps the cwd, the sessions found, and the stops of moves", () => {
    const { r, clock, last } = registered();
    clock.at = 16_000;
    r.handOffByCwd([live(P), live(N)], ACTIVE);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "watch-cwd-"));
    roots.push(root);
    const file = path.join(root, "watch", "registrations.json");
    const warnings: string[] = [];
    expect(writeWatchSaved(file, last(), { warn: (m) => warnings.push(m) })).toBe(true);
    expect(readWatchSaved(file, { warn: (m) => warnings.push(m) })).toEqual(last());
    expect(warnings).toEqual([]);
  });

  test('leaves out an owner "cwd" registration without its handoff, and a handoff on another owner', () => {
    const { record } = registered();
    const handoff = {
      cwd: CWD,
      seen: [{ pid: 10, started_at: 1_000, sid: "s-p", listed: true, told: false }],
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "watch-cwd-"));
    roots.push(root);
    const file = path.join(root, "registrations.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        watches: [
          { record },
          {
            record: { ...record, id: "wbbb111111", spec: { ...SPEC, owner: "session_id" } },
            handoff,
          },
          { record: { ...record, id: "wccc222222" }, handoff },
        ],
        holders: [],
        stopped: [],
      }),
    );
    const warnings: string[] = [];
    const read = readWatchSaved(file, { warn: (m) => warnings.push(m) });
    expect(read.watches.map((w) => w.record.id)).toEqual(["wccc222222"]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('owner "cwd" without its handoff');
    expect(warnings[1]).toContain('a handoff on owner "session_id"');
  });
});
