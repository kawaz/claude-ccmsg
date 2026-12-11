// The tool watch's `owner: "session_id"` registrations as the daemon holds them
// (DR-0077 §7, §9, §17, §18): kept on disk, parked when their process ends,
// and taken by a run of their session in another process.
//
// 保証内容:
//   - "session_id" の登録は、実行している run と共に保存される。"session_proc" の登録は中身を保存せず、
//     実行している run だけをセッションを持つ側として保存する
//   - 実行しているプロセスが終わると、"session_id" の登録は待機 (どのプロセスも実行していない)
//     になって保存に残り、"session_proc" の登録は消える。until を過ぎていたものは待機にせず消す
//   - 同じ session id を名乗る他のプロセスの run は、待機の登録を受け取り、出力のファイルの
//     置き場はそのプロセスのものになる (resume)。until を過ぎた登録は渡さずに消す。名乗りと
//     プロセスの終了がどちらの順でも同じ結果になる
//   - 登録を実行しているプロセスが生きている間は、同じ session id の他のプロセスは「他の
//     実行者」を持ち、待機の登録を受け取らない。実行している側の module の読み込み直し・
//     daemon の作り直しでは、登録は他のプロセスへ移らない
//   - daemon を作り直すと、保存した登録 (実行している run と待機) と止めた記録が戻る。止めた
//     登録の報告は、作り直しの後も登録を戻さず、止めたことを答える
//   - 受け取った run に開始を頼めなかった登録は待機に戻る。待機の登録を実行している報告が
//     来れば、その run のものになる
//   - 読み込み直しの run に開始を頼めなかった登録は、owner によらずそのプロセスのための待機に
//     なり (中身ごと保存する)、そのプロセスの今の run だけが受け取る (同じセッションの他の
//     プロセスは受け取らず、その間も他の実行者を持つ)。プロセスが終わると、"session_proc" の登録は
//     終わり、"session_id" の登録はセッションの待機になる。daemon を作り直しても同じ
//   - daemon を作り直した後、"session_proc" の登録だけを持つプロセスは、名乗り直す前もセッションを
//     持つ側である。同じ run の報告で中身が戻り、別の run の名乗り (前の読み込みの登録は無い) と
//     プロセスの終了で持つ側でなくなる
//   - 同じセッションを持つプロセスが 2 つになっても、先に始まったプロセスが持つ側で、後の側
//     だけが他の実行者を持つ
//   - register は名乗りで決まった今の run を書き換えない。今の run でない run は呼び出せず、
//     まだどの run も名乗っていないプロセスでは最初に呼んだ run が今の run になる
//   - 保存に失敗したら、次の変更か flush の時に書き直す
//   - 保存は、変わった時だけ行う
//   - 保存のファイルは 0600 で書かれ、読めない項目は除いて読み、無いファイルは空として読む
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WatchRecord, WatchSpec } from "@ccmsg/protocol";
import { WatchRegistry, type WatchRunner, type WatchSaved } from "../src/watch-registry.ts";
import { readWatchSaved, writeWatchSaved } from "../src/watch-saved.ts";

const SID = "s-1";
const SESSION: WatchSpec = {
  description: "d",
  cmd: "c",
  restart: { every: "5m" },
  owner: "session_id",
};
const PROCESS: WatchSpec = { description: "p", cmd: "c", restart: "never" };
/** The first process of the session, and a load of its module again. */
const A: WatchRunner = { owner: { pid: 10, startedAt: 1_000 }, sid: SID, runId: "a1" };
const A2: WatchRunner = { ...A, runId: "a2" };
/** The same session resumed in another process. */
const B: WatchRunner = { owner: { pid: 20, startedAt: 2_000 }, sid: SID, runId: "b1" };
/** Another session. */
const C: WatchRunner = { owner: { pid: 30, startedAt: 3_000 }, sid: "s-2", runId: "c1" };

function dirOf(runner: WatchRunner): string {
  return `/s/${String(runner.owner.pid)}-${String(runner.owner.startedAt)}`;
}

function registry(options: { saved?: WatchSaved; now?: { at: number } } = {}) {
  const clock = options.now ?? { at: 5_000 };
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
  return { r, saves, last, clock };
}

describe("kept on disk", () => {
  test("a session_id registration is saved with its run; of a session_proc one, only its run, as holding the session", () => {
    const { r, saves, last } = registry();
    r.register(PROCESS, "/w", dirOf(A), A);
    expect(last()).toEqual({ watches: [], holders: [A], stopped: [] });
    const w2 = r.register(SESSION, "/w", dirOf(A), A);
    expect(last()).toEqual({ watches: [{ record: w2, runner: A }], holders: [A], stopped: [] });
    // A report that changes the copy is saved; one that changes nothing is not.
    r.report(A, [{ ...w2, runs: 1 }], []);
    expect(last().watches[0]?.record.runs).toBe(1);
    const count = saves.length;
    r.report(A, [{ ...w2, runs: 1 }], []);
    expect(saves).toHaveLength(count);
    // An end removes it from what is kept.
    r.report(A, [], [{ id: w2.id, reason: "until" }]);
    expect(last().watches).toEqual([]);
  });

  test("a daemon made again from what was kept goes on as before", () => {
    const first = registry();
    const w1 = first.r.register(SESSION, "/w", dirOf(A), A);
    const w2 = first.r.register(SESSION, "/w", dirOf(A), A);
    first.r.remove(w2.id, "user_abort");
    const { r } = registry({ saved: first.last() });
    expect(r.get(w1.id)).toEqual({ record: w1, runner: A });
    expect(r.otherHolder(B)).toEqual(A.owner);
    // The same run named again goes on with it; its report is taken.
    expect(r.movedTo(A)).toEqual([]);
    // The stop outlived the restart: the report of it does not bring it back.
    expect(r.report(A, [w1, w2], [])).toEqual({
      taken: [w1.id],
      refused: [w2.id],
      stopped: [{ id: w2.id, reason: "user_abort" }],
    });
    expect(r.get(w2.id)).toBeUndefined();
  });

  test("a load of the module again while the daemon was away starts it, in the same process", () => {
    const first = registry();
    const w1 = first.r.register(SESSION, "/w", dirOf(A), A);
    const { r } = registry({ saved: first.last() });
    expect(r.movedTo(B)).toEqual([]);
    expect(r.movedTo(A2).map((e) => e.record)).toEqual([w1]);
    expect(r.get(w1.id)?.runner).toEqual(A2);
  });
});

describe("the end of the process that runs it", () => {
  test("parks a session_id registration and ends a session_proc one", () => {
    const { r, last } = registry();
    const p = r.register(PROCESS, "/w", dirOf(A), A);
    const s = r.register(SESSION, "/w", dirOf(A), A);
    expect(r.processEnded(A.owner).map((e) => e.record.id)).toEqual([p.id]);
    expect(r.get(s.id)).toBeUndefined();
    expect(r.owners()).toEqual([]);
    expect(r.parkedSessions()).toEqual([SID]);
    expect(last()).toEqual({ watches: [{ record: s }], holders: [], stopped: [] });
  });

  test("ends a session_id registration whose until passed", () => {
    const { r, clock } = registry();
    const s = r.register(
      { ...SESSION, owner: "session_id", lifetime: { until: "1970-01-01T00:00:10Z" } },
      "/w",
      dirOf(A),
      A,
    );
    clock.at = 10_000;
    expect(r.processEnded(A.owner).map((e) => e.record.id)).toEqual([s.id]);
    expect(r.parkedSessions()).toEqual([]);
  });

  test("forgets the stops of its registrations", () => {
    const { r, last } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    r.remove(s.id, "abort");
    expect(last().stopped).toEqual([{ id: s.id, owner: A.owner, reason: "abort" }]);
    expect(r.owners()).toEqual([A.owner]);
    r.processEnded(A.owner);
    expect(last().stopped).toEqual([]);
    expect(r.owners()).toEqual([]);
  });
});

describe("a run of the session in another process", () => {
  test("takes the parked registration, its files in its own process's directory (resume)", () => {
    const { r, last } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    r.processEnded(A.owner);
    expect(r.movedTo(C)).toEqual([]);
    const moved = r.movedTo(B);
    expect(moved).toEqual([{ record: { ...s, dir: dirOf(B) }, runner: B }]);
    expect(r.get(s.id)?.runner).toEqual(B);
    expect(r.parkedSessions()).toEqual([]);
    expect(last().watches).toEqual([{ record: { ...s, dir: dirOf(B) }, runner: B }]);
    expect(r.otherHolder(B)).toBeUndefined();
    expect(r.ofOwner(B.owner).map((e) => e.record.id)).toEqual([s.id]);
  });

  test("does not get one whose until passed, which is dropped", () => {
    const { r, clock, last } = registry();
    r.register(
      { ...SESSION, owner: "session_id", lifetime: { until: "1970-01-01T00:00:10Z" } },
      "/w",
      dirOf(A),
      A,
    );
    r.processEnded(A.owner);
    clock.at = 10_000;
    expect(r.movedTo(B)).toEqual([]);
    expect(r.parkedSessions()).toEqual([]);
    expect(last().watches).toEqual([]);
  });

  test("named while the first process lives, takes nothing until that process ended", () => {
    const { r } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    // The second process of the session names itself: it is not the one
    // that runs the session's registrations.
    expect(r.movedTo(B)).toEqual([]);
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.otherHolder(A)).toBeUndefined();
    expect(r.otherHolder(C)).toBeUndefined();
    // The first process's module is loaded again: the registration stays in
    // that process.
    expect(r.movedTo(A2).map((e) => e.record.id)).toEqual([s.id]);
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.movedTo(B)).toEqual([]);
    // Its report from the second process is not taken.
    expect(r.report(B, [s], []).refused).toEqual([s.id]);
    // The first process ends: the second takes it.
    r.processEnded(A.owner);
    expect(r.movedTo(B).map((e) => e.record.id)).toEqual([s.id]);
    expect(r.otherHolder(B)).toBeUndefined();
  });

  test("a session_proc registration of the first process holds the session as well, and ends with it", () => {
    const { r } = registry();
    const p = r.register(PROCESS, "/w", dirOf(A), A);
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.processEnded(A.owner).map((e) => e.record.id)).toEqual([p.id]);
    expect(r.otherHolder(B)).toBeUndefined();
    expect(r.movedTo(B)).toEqual([]);
  });

  test("named after the first process ended, takes it at once", () => {
    const { r } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    r.processEnded(A.owner);
    expect(r.movedTo(B).map((e) => e.record.id)).toEqual([s.id]);
  });

  test("one it could not be asked to start goes back to waiting", () => {
    const { r } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    r.processEnded(A.owner);
    r.movedTo(B);
    r.release({ ...B, runId: "other" }, s.id);
    expect(r.get(s.id)?.runner).toEqual(B);
    r.release(B, s.id);
    expect(r.get(s.id)).toBeUndefined();
    expect(r.parkedSessions()).toEqual([SID]);
    expect(r.otherHolder(B)).toBeUndefined();
    expect(r.movedTo(B).map((e) => e.record.dir)).toEqual([dirOf(B)]);
  });

  test("a parked one reported as run is the reporter's", () => {
    const { r } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    r.processEnded(A.owner);
    expect(r.report(B, [{ ...s, runs: 2 }], []).taken).toEqual([s.id]);
    expect(r.parkedSessions()).toEqual([]);
    expect(r.get(s.id)?.runner).toEqual(B);
  });

  test("takes nothing when its process's directory cannot be made", () => {
    const saves: WatchSaved[] = [];
    const r = new WatchRegistry({
      now: () => 5_000,
      newId: () => "w1",
      dirOf: () => undefined,
      save: (saved) => {
        saves.push(saved);
        return true;
      },
    });
    r.register(SESSION, "/w", dirOf(A), A);
    r.processEnded(A.owner);
    expect(r.movedTo(B)).toEqual([]);
    expect(r.parkedSessions()).toEqual([SID]);
  });

  test("isCurrent is the last run of its process to name itself", () => {
    const { r } = registry();
    r.movedTo(A);
    expect(r.isCurrent(A)).toBe(true);
    r.movedTo(A2);
    expect([r.isCurrent(A), r.isCurrent(A2), r.isCurrent(B)]).toEqual([false, true, false]);
  });
});

describe("the saved file", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });
  function fileIn(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "watch-saved-"));
    roots.push(root);
    return path.join(root, "watch", "registrations.json");
  }
  const warnings: string[] = [];
  const log = {
    warn: (msg: string): void => {
      warnings.push(msg);
    },
  };
  const record: WatchRecord = {
    id: "wabc123456",
    spec: SESSION,
    registered_at: 5_000,
    cwd: "/w",
    dir: "/s/10-1000",
    session_id: SID,
    runs: 3,
    failures: 1,
    fail_noticed: 0,
    hash: "c".repeat(64),
    last_run: { started_at: 6_000, ended_at: 6_500, code: 1, signal: null },
  };

  test("reads back what was written, 0600", () => {
    const file = fileIn();
    const saved: WatchSaved = {
      watches: [
        { record, runner: A },
        { record: { ...record, id: "wdef123456" } },
        { record: { ...record, id: "wded123456" }, held_for: B.owner },
      ],
      holders: [B],
      stopped: [{ id: "wfff123456", owner: B.owner, reason: "user_abort" }],
    };
    writeWatchSaved(file, saved, log);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(readWatchSaved(file, log)).toEqual(saved);
  });

  test("leaves out an entry that does not read, and reads no file as nothing", () => {
    const file = fileIn();
    expect(readWatchSaved(file, log)).toEqual({ watches: [], holders: [], stopped: [] });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        watches: [{ record }, { record: { ...record, runs: -1 } }],
        stopped: [{ id: "wfff123456", pid: 0, started_at: 1, reason: "abort" }],
      }),
    );
    warnings.length = 0;
    expect(readWatchSaved(file, log)).toEqual({ watches: [{ record }], holders: [], stopped: [] });
    expect(warnings).toHaveLength(2);
    fs.writeFileSync(file, "{");
    expect(readWatchSaved(file, log)).toEqual({ watches: [], holders: [], stopped: [] });
  });
});

describe("a session_proc registration a load of the module could not be asked to start", () => {
  test("waits for its own process's current run, and ends with the process", () => {
    const { r, last } = registry();
    const p = r.register(PROCESS, "/w", dirOf(A), A);
    expect(r.movedTo(A2).map((e) => e.record.id)).toEqual([p.id]);
    r.release(A2, p.id);
    expect(r.get(p.id)).toBeUndefined();
    expect(r.parkedSessions()).toEqual([SID]);
    expect(r.owners()).toEqual([A.owner]);
    expect(last().watches).toEqual([{ record: p, held_for: A.owner }]);
    // Another process of the session takes nothing, and is refused meanwhile.
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.movedTo(B)).toEqual([]);
    expect(r.report(B, [p], []).refused).toEqual([p.id]);
    // The process's current run takes it again (the next round of the poll).
    expect(r.movedTo(A2)).toEqual([{ record: p, runner: A2 }]);
    expect(r.parkedSessions()).toEqual([]);
    r.release(A2, p.id);
    expect(r.processEnded(A.owner).map((e) => e.record.id)).toEqual([p.id]);
    expect(r.parkedSessions()).toEqual([]);
    expect(r.owners()).toEqual([]);
  });
});

describe("held for a process, holders after a restart, the current run, and saving again", () => {
  test("a session_id registration a load could not be asked to start waits for its own process while it lives", () => {
    const { r, last } = registry();
    const s = r.register(SESSION, "/w", dirOf(A), A);
    expect(r.movedTo(A2).map((e) => e.record.id)).toEqual([s.id]);
    r.release(A2, s.id);
    // Held for A: another process of the session neither takes it nor may call.
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.movedTo(B)).toEqual([]);
    expect(r.report(B, [s], []).refused).toEqual([s.id]);
    expect(last().watches).toEqual([{ record: s, held_for: A.owner }]);
    // A's current run takes it again, in A's directory.
    expect(r.movedTo(A2)).toEqual([{ record: s, runner: A2 }]);
    // Released again and A ends: it waits for any run of the session.
    r.release(A2, s.id);
    r.processEnded(A.owner);
    expect(last().watches).toEqual([{ record: s }]);
    expect(r.movedTo(B).map((e) => e.record.dir)).toEqual([dirOf(B)]);
  });

  test("a held registration outlives a restart, and its process's run takes it", () => {
    const first = registry();
    const s = first.r.register(SESSION, "/w", dirOf(A), A);
    first.r.movedTo(A2);
    first.r.release(A2, s.id);
    const { r } = registry({ saved: first.last() });
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.movedTo(B)).toEqual([]);
    expect(r.movedTo(A2).map((e) => e.record.id)).toEqual([s.id]);
  });

  test("after a restart, the process of a session_proc registration holds the session until it ends", () => {
    const first = registry();
    const p = first.r.register(PROCESS, "/w", dirOf(A), A);
    expect(first.last().holders).toEqual([A]);
    const { r, last } = registry({ saved: first.last() });
    // B names itself before A: A holds the session still.
    expect(r.otherHolder(B)).toEqual(A.owner);
    expect(r.owners()).toEqual([A.owner]);
    // A's same run names itself and reports: its record comes back.
    expect(r.movedTo(A)).toEqual([]);
    expect(r.report(A, [p], []).taken).toEqual([p.id]);
    expect(r.otherHolder(B)).toEqual(A.owner);
    r.processEnded(A.owner);
    expect(r.otherHolder(B)).toBeUndefined();
    expect(last().holders).toEqual([]);
  });

  test("after a restart, a process whose module was loaded again holds nothing of its old load", () => {
    const first = registry();
    first.r.register(PROCESS, "/w", dirOf(A), A);
    const { r, last } = registry({ saved: first.last() });
    expect(r.movedTo(A2)).toEqual([]);
    expect(r.otherHolder(B)).toBeUndefined();
    expect(last().holders).toEqual([]);
  });

  test("of two processes that both run the session's registrations, the one started first holds it", () => {
    const { r } = registry();
    const a = r.register(PROCESS, "/w", dirOf(A), A);
    // B's report of its own registration (one the daemon could not know).
    expect(r.report(B, [{ ...a, id: "w9", session_id: SID }], []).taken).toEqual(["w9"]);
    expect(r.otherHolder(A)).toBeUndefined();
    expect(r.otherHolder(B)).toEqual(A.owner);
  });

  test("a register by a run that is not the current one does not make it current", () => {
    const { r } = registry();
    r.movedTo(A);
    r.movedTo(A2);
    r.register(PROCESS, "/w", dirOf(A), A);
    expect(r.isCurrent(A2)).toBe(true);
    expect(r.isCurrent(A)).toBe(false);
    expect(r.mayCall(A)).toBe(false);
    expect(r.mayCall(A2)).toBe(true);
    // A process whose run named nothing yet: its first caller is its current run.
    expect(r.mayCall(B)).toBe(true);
    expect(r.isCurrent(B)).toBe(true);
  });

  test("a save that failed is written again at the next change or the next try", () => {
    const attempts: WatchSaved[] = [];
    let ok = false;
    const r = new WatchRegistry({
      now: () => 5_000,
      newId: () => "w1",
      dirOf: () => "/s/x",
      save: (saved) => {
        attempts.push(saved);
        return ok;
      },
    });
    const s = r.register(SESSION, "/w", dirOf(A), A);
    expect(attempts).toHaveLength(1);
    // The same content again: written again, since the last write failed.
    r.report(A, [s], []);
    expect(attempts).toHaveLength(2);
    ok = true;
    r.flush();
    expect(attempts).toHaveLength(3);
    r.flush();
    r.report(A, [s], []);
    expect(attempts).toHaveLength(3);
  });
});
