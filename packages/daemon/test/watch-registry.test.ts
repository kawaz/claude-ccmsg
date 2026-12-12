// The tool watch's registrations as the daemon holds them (DR-0077 §17, §18,
// §19, W9–W11, W13), and the directories of their files.
//
// 保証内容:
//   - 登録は呼び出した run のプロセス (pid と開始時刻の組) に属し、一覧と停止の範囲は
//     そのプロセスが実行している登録である
//   - module の報告は写しを上書きし、daemon が知らない登録 (再起動で失ったもの) も受け、
//     他のプロセスが実行している id は受けない。終わりの報告で消す
//   - 同じプロセスの別の run (module の読み込み直し) が名乗ると、登録はその run に移り、
//     開始を伝える対象になる。同じ run の名乗り直しでは移らない
//   - 読み込み直した run の module が登録を受けない版 (takes が false) なら、登録は
//     そのプロセスのための待機になり、受ける版の run が名乗ると渡る。待機のままそのプロセスが
//     終わると、通常の終了の判定に乗る。takes は登録ごとに判定し、受ける登録だけが渡る
//   - プロセスの終了は、一覧に開始時刻ごと載っていないことと、pid が生きていないか別の
//     開始時刻で載っていることで判定する。生きていて一覧に無いだけでは終了としない
//   - 出力のファイルのディレクトリは、終了の時刻を記録に書いてから 1 時間後に消える。
//     daemon を作り直しても (scan)、記録の時刻から同じ時刻に消える。形の違う名前は消さない。
//     削除に失敗したものは、消せるまで次の機会 (agents の poll の回) に再試行する
//   - 同じプロセスでも、読み込み直しで置き換えられた run の報告・終わりは受けない。止めた登録の
//     報告は受けず (登録を戻さない)、止めたことを答える
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WATCH_FILE_KEEP_MS, type WatchRecord } from "@ccmsg/protocol";
import { WatchFiles } from "../src/watch-files.ts";
import { endedOwners, WatchRegistry, type WatchRunner } from "../src/watch-registry.ts";

const SPEC = { description: "d", cmd: "c", restart: "never" } as const;
const A: WatchRunner = { owner: { pid: 10, startedAt: 1_000 }, sid: "s-a", runId: "r1" };
const A2: WatchRunner = { ...A, runId: "r2" };
const B: WatchRunner = { owner: { pid: 20, startedAt: 2_000 }, sid: "s-b", runId: "r9" };

function registry(): WatchRegistry {
  let n = 0;
  return new WatchRegistry({
    now: () => 5_000,
    newId: () => `w${String(++n)}`,
    dirOf: (owner) => `/s/${String(owner.pid)}-${String(owner.startedAt)}`,
    save: () => true,
  });
}

describe("WatchRegistry", () => {
  test("a registration belongs to the process that registered it", () => {
    const r = registry();
    const record = r.register(SPEC, "/w", "/s/10-1000", A);
    expect(record).toEqual({
      id: "w1",
      spec: SPEC,
      registered_at: 5_000,
      cwd: "/w",
      dir: "/s/10-1000",
      session_id: "s-a",
      runs: 0,
      failures: 0,
      fail_noticed: 0,
    });
    r.register(SPEC, "/w", "/s/20-2000", B);
    expect(r.ofOwner(A.owner).map((e) => e.record.id)).toEqual(["w1"]);
    expect(r.ofOwner({ pid: 10, startedAt: 999 })).toEqual([]);
  });

  test("a report overwrites the copy, brings back one the daemon lost, and removes the ended", () => {
    const r = registry();
    const w1 = r.register(SPEC, "/w", "/s", A);
    const lost: WatchRecord = { ...w1, id: "w7", runs: 4 };
    expect(r.report(A, [{ ...w1, runs: 2 }, lost], [])).toEqual({
      taken: ["w1", "w7"],
      refused: [],
      stopped: [],
    });
    expect(r.get("w1")?.record.runs).toBe(2);
    expect(r.get("w7")?.runner).toEqual(A);
    expect(r.report(A, [], [{ id: "w1", reason: "done" }]).taken).toEqual(["w1"]);
    expect(r.get("w1")).toBeUndefined();
  });

  test("a report of a registration another process runs is not taken", () => {
    const r = registry();
    const w1 = r.register(SPEC, "/w", "/s", A);
    expect(r.report(B, [w1], [{ id: "w1", reason: "abort" }])).toEqual({
      taken: [],
      refused: ["w1", "w1"],
      stopped: [],
    });
    expect(r.get("w1")?.runner).toEqual(A);
  });

  test("another run of the same process takes the registrations; the same run does not", () => {
    const r = registry();
    r.register(SPEC, "/w", "/s", A);
    expect(r.movedTo(A)).toEqual([]);
    expect(r.movedTo(A2).map((e) => e.record.id)).toEqual(["w1"]);
    expect(r.get("w1")?.runner).toEqual(A2);
    expect(r.movedTo(B)).toEqual([]);
  });

  test("a run of the same process whose module does not take them: they wait for the process, and go to a run that takes them", () => {
    const r = registry();
    r.register(SPEC, "/w", "/s", A);
    const A3: WatchRunner = { ...A, runId: "r3" };
    expect(r.movedTo(A2, { takes: () => false })).toEqual([]);
    expect(r.get("w1")).toBeUndefined();
    // Held for the process: it still holds its session.
    expect(r.otherHolder(B)).toBeUndefined();
    expect(r.otherHolder({ ...B, sid: "s-a" })).toEqual(A.owner);
    expect(r.movedTo(A3).map((e) => e.record.id)).toEqual(["w1"]);
    expect(r.get("w1")?.runner).toEqual(A3);
    // Waiting when the process ends: a session_proc one ends with it.
    const other = registry();
    other.register(SPEC, "/w", "/s", A);
    other.movedTo(A2, { takes: () => false });
    expect(other.processEnded(A.owner).map((e) => e.record.id)).toEqual(["w1"]);
    expect(other.movedTo(A3)).toEqual([]);
  });

  test("takes is asked of each registration: the ones the run takes go to it, the others wait for the process", () => {
    const r = registry();
    const kept = r.register(SPEC, "/w", "/s", A);
    const held = r.register({ ...SPEC, description: "held" }, "/w", "/s", A);
    const A3: WatchRunner = { ...A, runId: "r3" };
    const notHeld = (record: WatchRecord): boolean => record.id !== held.id;
    expect(r.movedTo(A2, { takes: notHeld }).map((e) => e.record.id)).toEqual([kept.id]);
    expect(r.get(held.id)).toBeUndefined();
    // A later run that does not take it either leaves it waiting.
    expect(r.movedTo(A3, { takes: notHeld }).map((e) => e.record.id)).toEqual([kept.id]);
    expect(r.get(held.id)).toBeUndefined();
    const A4: WatchRunner = { ...A, runId: "r4" };
    expect(
      r
        .movedTo(A4)
        .map((e) => e.record.id)
        .sort(),
    ).toEqual([kept.id, held.id].sort());
    expect(r.get(held.id)?.runner).toEqual(A4);
  });

  test("a report of the load replaced, on its way as the new load named itself, is not taken", () => {
    const r = registry();
    const w1 = r.register(SPEC, "/w", "/s", A);
    expect(r.movedTo(A2).map((e) => e.record.id)).toEqual(["w1"]);
    expect(r.report(A, [{ ...w1, runs: 9 }], [])).toEqual({
      taken: [],
      refused: ["w1"],
      stopped: [],
    });
    expect(r.get("w1")?.runner).toEqual(A2);
    expect(r.get("w1")?.record.runs).toBe(0);
    expect(r.report(A, [], [{ id: "w1", reason: "done" }]).refused).toEqual(["w1"]);
    expect(r.get("w1")).toBeDefined();
    expect(r.report(A2, [{ ...w1, runs: 1 }], []).taken).toEqual(["w1"]);
    expect(r.get("w1")?.record.runs).toBe(1);
  });

  test("after a daemon restart, the run that names itself first is the process's", () => {
    const r = registry();
    const w1: WatchRecord = { ...r.register(SPEC, "/w", "/s", A), id: "w9" };
    const again = registry();
    expect(again.movedTo(A2)).toEqual([]);
    expect(again.report(A, [w1], []).refused).toEqual(["w9"]);
    expect(again.report(A2, [w1], []).taken).toEqual(["w9"]);
  });

  test("a registration stopped is not brought back by a report of it, which says it was stopped", () => {
    const r = registry();
    const w1 = r.register(SPEC, "/w", "/s", A);
    expect(r.remove("w1", "user_abort")?.record.id).toBe("w1");
    expect(r.report(A, [{ ...w1, runs: 3 }], [])).toEqual({
      taken: [],
      refused: ["w1"],
      stopped: [{ id: "w1", reason: "user_abort" }],
    });
    expect(r.get("w1")).toBeUndefined();
    expect(r.remove("nope", "abort")).toBeUndefined();
    // What is kept of the stop goes with the process.
    r.processEnded(A.owner);
    expect(r.report(A, [w1], []).taken).toEqual(["w1"]);
  });

  test("a process that ended takes its registrations with it", () => {
    const r = registry();
    r.register(SPEC, "/w", "/s", A);
    r.register(SPEC, "/w", "/s", B);
    expect(r.owners()).toEqual([A.owner, B.owner]);
    expect(r.processEnded(A.owner).map((e) => e.record.id)).toEqual(["w1"]);
    expect(r.ofOwner(B.owner)).toHaveLength(1);
  });
});

describe("endedOwners", () => {
  const owners = [A.owner, B.owner, { pid: 30, startedAt: 3_000 }];
  test("listed with its start: not ended", () => {
    expect(
      endedOwners(
        owners,
        [
          { pid: 10, startedAt: 1_000 },
          { pid: 20, startedAt: 2_000 },
          { pid: 30, startedAt: 3_000 },
        ],
        () => true,
      ),
    ).toEqual([]);
  });
  test("gone from the kernel, or its pid listed with another start: ended", () => {
    expect(endedOwners(owners, [{ pid: 20, startedAt: 2_500 }], (pid) => pid !== 10)).toEqual([
      A.owner,
      B.owner,
    ]);
  });
});

describe("WatchFiles", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function files(root: string, clock: { now: number }) {
    const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
    const watchFiles = new WatchFiles({
      root,
      now: () => clock.now,
      after: (ms, fn) => {
        const timer = { at: clock.now + ms, fn, cancelled: false };
        timers.push(timer);
        return {
          cancel: () => {
            timer.cancelled = true;
          },
        };
      },
      log: { info: () => {}, warn: () => {} },
    });
    const fire = (to: number): void => {
      clock.now = to;
      for (const timer of timers) {
        if (!timer.cancelled && timer.at <= to) {
          timer.cancelled = true;
          timer.fn();
        }
      }
    };
    return { watchFiles, fire };
  }

  function rootDir(): string {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "watch-files-")), "watch");
    roots.push(path.dirname(root));
    return root;
  }

  test("made 0700 with its owner's record, removed an hour after the owner ended", () => {
    const root = rootDir();
    const clock = { now: 10_000 };
    const { watchFiles, fire } = files(root, clock);
    const dir = watchFiles.ensure(A.owner);
    expect(dir).toBe(path.join(root, "10-1000"));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    fs.writeFileSync(path.join(dir, "w1-out.txt"), "x");
    expect(watchFiles.liveOwners()).toEqual([A.owner]);
    watchFiles.ended(A.owner, 20_000);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"))).toEqual({
      pid: 10,
      started_at: 1_000,
      ended_at: 20_000,
    });
    expect(watchFiles.liveOwners()).toEqual([]);
    fire(20_000 + WATCH_FILE_KEEP_MS - 1);
    expect(fs.existsSync(dir)).toBe(true);
    fire(20_000 + WATCH_FILE_KEEP_MS);
    expect(fs.existsSync(dir)).toBe(false);
  });

  test("a daemon made again removes it at the same time, from the record", () => {
    const root = rootDir();
    const first = files(root, { now: 10_000 });
    const dir = first.watchFiles.ensure(A.owner);
    first.watchFiles.ended(A.owner, 20_000);
    first.watchFiles.stop();
    fs.mkdirSync(path.join(root, "not-ours"));
    const clock = { now: 30_000 };
    const again = files(root, clock);
    again.watchFiles.scan();
    again.fire(20_000 + WATCH_FILE_KEEP_MS - 1);
    expect(fs.existsSync(dir)).toBe(true);
    again.fire(20_000 + WATCH_FILE_KEEP_MS);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(root, "not-ours"))).toBe(true);
  });

  test("a removal that failed is tried again, until it is done", () => {
    const root = rootDir();
    const clock = { now: 10_000 };
    const { watchFiles, fire } = files(root, clock);
    const dir = watchFiles.ensure(A.owner);
    watchFiles.ended(A.owner, 20_000);
    // The root is not writable: the directory cannot be removed from it.
    fs.chmodSync(root, 0o500);
    try {
      fire(20_000 + WATCH_FILE_KEEP_MS);
      expect(fs.existsSync(dir)).toBe(true);
      watchFiles.retryRemovals();
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      fs.chmodSync(root, 0o700);
    }
    watchFiles.retryRemovals();
    expect(fs.existsSync(dir)).toBe(false);
    // Done once: nothing is left to try.
    watchFiles.retryRemovals();
  });

  test("one whose owner had not ended is kept until the owner is found gone", () => {
    const root = rootDir();
    files(root, { now: 10_000 }).watchFiles.ensure(B.owner);
    const again = files(root, { now: 50_000 });
    again.watchFiles.scan();
    expect(again.watchFiles.liveOwners()).toEqual([B.owner]);
    again.fire(50_000 + 10 * WATCH_FILE_KEEP_MS);
    expect(fs.existsSync(path.join(root, "20-2000"))).toBe(true);
  });
});
