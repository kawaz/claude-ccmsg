// The registrations of the tool `watch` (DR-0077 §17, W8–W11): the daemon
// holds each registration's content and id, and which Claude Code process
// runs it; the state of a registration it runs is the module's, and this is
// a copy, overwritten by the module's reports (W9).
//
// A registration of `owner: "session_proc"` belongs to the process that
// registered it (W10): it lives while that process does, across the module's
// loads and the daemon's restarts. The daemon keeps its content in memory
// only; after a restart the module's report of what it runs gives it back
// (§17 状態の送り直し). What is kept on disk is that the process holds its
// session (`holders`), so that until it names itself again or ends, another
// process of the session does not take the session (§9). A process is a pid
// and the start Claude Code recorded for it, so a pid used again by another
// process is another owner (W11); which record is the process's own is
// module_hello's to check (process-session.ts).
//
// A registration of `owner: "session_id"` belongs to the process that runs it
// as well, and is kept on disk with it, so it outlives the daemon. When that
// process ends, it waits (parked) for a run of its session in another
// process (a resume, or the other of two processes of the session), which
// takes it when no other process holds the session (§9, §18). One whose
// `until` passed is dropped then, not run again (§3).
//
// A registration a run took and could not be asked to start (its pipe was
// gone) is parked held for its process, whatever its owner: only a run of
// that process takes it (the next that names itself, or the next round of
// the agents poll), and the process holds the session meanwhile. When the
// process ends, a `"session_proc"` one ends with it, and a `"session_id"` one waits
// for any run of its session. Held ones are kept on disk whole, since no
// module runs them.
//
// Of the processes that hold a session, the one that started first is its
// holder; the others are refused the tool's calls (otherHolder), so two
// processes never refuse each other.
//
// The stops (`#stopped`) are kept on disk too, so a report of a registration
// stopped does not bring it back after a restart. A write of what is kept
// that failed is tried again at the next change, and at each flush.
//
// Nothing here reads processes or the clock on its own: the daemon tells it
// which processes ended (processEnded), and gives it the time, the
// directories of the processes' files, and where to keep what is saved.
import type { WatchEnded, WatchRecord, WatchSpec } from "@ccmsg/protocol";

/** How a registration was stopped from outside the module that runs it. */
export type WatchStopReason = "abort" | "user_abort";

/** The Claude Code process that runs a registration: its pid, and its
 * start as its `sessions/<pid>.json` records it (`startedAt`), the record
 * module_hello took as the process's own (process-session.ts, DR-0071 §4).
 * The pair tells the process from a later one given the same pid (W11). */
export interface WatchOwner {
  readonly pid: number;
  readonly startedAt: number;
}

/** Whether `a` and `b` are the same process. */
export function sameOwner(a: WatchOwner, b: WatchOwner): boolean {
  return a.pid === b.pid && a.startedAt === b.startedAt;
}

/** The module run that runs a registration: its process, the session it was
 * named as, and the run's id (one load of the module). */
export interface WatchRunner {
  readonly owner: WatchOwner;
  readonly sid: string;
  readonly runId: string;
}

/** A registration as the daemon holds it. */
export interface WatchEntry {
  record: WatchRecord;
  runner: WatchRunner;
}

/** A registration no run runs (parked): held for the process `held_for`
 * (a run of it could not be asked to start it), or, with none, a
 * `"session_id"` one waiting for any run of its session. */
interface Parked {
  readonly record: WatchRecord;
  readonly held_for?: WatchOwner;
}

/** What the registry keeps on disk: the `"session_id"` registrations, each
 * with the run that runs it, or parked; the parked ones held for a process,
 * of either owner; the runs whose `"session_proc"` registrations hold their
 * session (`holders`); and the stops not yet forgotten (their process has
 * not ended). */
export interface WatchSaved {
  readonly watches: readonly {
    readonly record: WatchRecord;
    readonly runner?: WatchRunner;
    readonly held_for?: WatchOwner;
  }[];
  readonly holders: readonly WatchRunner[];
  readonly stopped: readonly {
    readonly id: string;
    readonly owner: WatchOwner;
    readonly reason: WatchStopReason;
  }[];
}

export interface WatchRegistryDeps {
  now(): number;
  /** A new registration's id (WatchIdSchema). */
  newId(): string;
  /** The directory of `owner`'s files (§19), made when it is not there:
   * undefined when it cannot be made. */
  dirOf(owner: WatchOwner): string | undefined;
  /** Keep `saved` on disk (each time it changes): whether it was written. */
  save(saved: WatchSaved): boolean;
  /** What was kept on disk when the daemon started. */
  saved?: WatchSaved;
}

/** What a report changed: the ids it took, the ids it could not take (a
 * registration another process runs, or a report of a run the process no
 * longer runs them under), and of the records it reported, those that were
 * stopped (`abort`, the Web UI), for the module to stop. */
export interface ReportTaken {
  readonly taken: readonly string[];
  readonly refused: readonly string[];
  readonly stopped: readonly { readonly id: string; readonly reason: WatchStopReason }[];
}

function ownerKey(owner: WatchOwner): string {
  return `${String(owner.pid)}-${String(owner.startedAt)}`;
}

/** Whether `record` is kept on disk and goes on in another process of its
 * session (§7). */
function ownedBySessionId(record: WatchRecord): boolean {
  return record.spec.owner === "session_id";
}

/** Whether `record`'s `until` is past at `now`: it is not run again (§3). */
function untilPassed(record: WatchRecord, now: number): boolean {
  const until = record.spec.lifetime?.until;
  return until !== undefined && Date.parse(until) <= now;
}

export class WatchRegistry {
  readonly #deps: WatchRegistryDeps;
  readonly #entries = new Map<string, WatchEntry>();
  /** The run each process runs its registrations under now, by ownerKey:
   * the run that last named itself (or, before any did after the daemon
   * started, the first that called or reported). A report or a call of
   * another run of the process is of a load of its module that was replaced
   * (§18), and is not taken. */
  readonly #currentRun = new Map<string, string>();
  /** The registrations stopped from outside the module that ran them, until
   * their process ends: a report of one is not taken (it would bring it
   * back), and the module is told to stop it. */
  readonly #stopped = new Map<string, { owner: WatchOwner; reason: WatchStopReason }>();
  readonly #parked = new Map<string, Parked>();
  /** The runs whose `"session_proc"` registrations held their session when the
   * daemon stopped, by ownerKey: they hold it until their process names
   * itself as another run (that load's registrations went with it), reports
   * (its registrations are known again), or ends. */
  readonly #restored = new Map<string, WatchRunner>();
  /** What was last written by `save`, as JSON: a change that leaves it the
   * same writes nothing; a write that failed leaves it, so the next is
   * tried. */
  #lastSaved: string;

  constructor(deps: WatchRegistryDeps) {
    this.#deps = deps;
    for (const { record, runner, held_for } of deps.saved?.watches ?? []) {
      if (runner !== undefined) this.#entries.set(record.id, { record, runner });
      else this.#parked.set(record.id, held_for === undefined ? { record } : { record, held_for });
    }
    for (const runner of deps.saved?.holders ?? []) {
      this.#restored.set(ownerKey(runner.owner), runner);
    }
    for (const { id, owner, reason } of deps.saved?.stopped ?? []) {
      this.#stopped.set(id, { owner, reason });
    }
    this.#lastSaved = JSON.stringify(this.#saved());
  }

  #saved(): WatchSaved {
    const holders = new Map(this.#restored);
    for (const { record, runner } of this.#entries.values()) {
      if (!ownedBySessionId(record)) holders.set(ownerKey(runner.owner), runner);
    }
    return {
      watches: [
        ...[...this.#entries.values()]
          .filter(({ record }) => ownedBySessionId(record))
          .map(({ record, runner }) => ({ record, runner })),
        ...[...this.#parked.values()]
          .filter(({ record, held_for }) => held_for !== undefined || ownedBySessionId(record))
          .map((parked) => ({ ...parked })),
      ],
      holders: [...holders.values()],
      stopped: [...this.#stopped].map(([id, { owner, reason }]) => ({ id, owner, reason })),
    };
  }

  /** Write what is kept now, when it differs from what was last written. */
  #save(): void {
    const saved = this.#saved();
    const text = JSON.stringify(saved);
    if (text === this.#lastSaved) return;
    if (this.#deps.save(saved)) this.#lastSaved = text;
  }

  /** Write what is kept again, when the last write of it failed (each round
   * of the agents poll). */
  flush(): void {
    this.#save();
  }

  /** Register `spec`, to run in `cwd` by `runner`, its files under `dir`:
   * the record the module starts from. */
  register(spec: WatchSpec, cwd: string, dir: string, runner: WatchRunner): WatchRecord {
    let id = this.#deps.newId();
    while (this.#entries.has(id) || this.#parked.has(id)) id = this.#deps.newId();
    const record: WatchRecord = {
      id,
      spec,
      registered_at: this.#deps.now(),
      cwd,
      dir,
      session_id: runner.sid,
      runs: 0,
      failures: 0,
      fail_noticed: 0,
    };
    this.#entries.set(id, { record, runner });
    const key = ownerKey(runner.owner);
    if (!this.#currentRun.has(key)) this.#currentRun.set(key, runner.runId);
    this.#save();
    return record;
  }

  get(id: string): WatchEntry | undefined {
    return this.#entries.get(id);
  }

  /** The registrations `owner` runs, oldest first: what its session's
   * `status` lists and its `abort` reaches (統括の判断; a `"cwd"`
   * registration of the same cwd joins them at 段 5). */
  ofOwner(owner: WatchOwner): WatchEntry[] {
    return [...this.#entries.values()].filter((entry) => sameOwner(entry.runner.owner, owner));
  }

  /** Whether `runner` may call the tool's ops: it is its process's current
   * run, or no run of its process has named itself yet (it becomes the
   * current one). A run its process no longer runs under is a load of the
   * module that was replaced. */
  mayCall(runner: WatchRunner): boolean {
    const key = ownerKey(runner.owner);
    const current = this.#currentRun.get(key);
    if (current === undefined) {
      this.#currentRun.set(key, runner.runId);
      return true;
    }
    return current === runner.runId;
  }

  /** The processes that hold session `sid`: those that run a registration
   * of it, those a parked one of it is held for, and those restored as
   * holding it. */
  #holdersOf(sid: string): WatchOwner[] {
    const holders: WatchOwner[] = [];
    const add = (owner: WatchOwner): void => {
      if (!holders.some((known) => sameOwner(known, owner))) holders.push(owner);
    };
    for (const { record, runner } of this.#entries.values()) {
      if (record.session_id === sid) add(runner.owner);
    }
    for (const { record, held_for } of this.#parked.values()) {
      if (held_for !== undefined && record.session_id === sid) add(held_for);
    }
    for (const runner of this.#restored.values()) {
      if (runner.sid === sid) add(runner.owner);
    }
    return holders;
  }

  /** The process that holds `runner`'s session when it is not `runner`'s,
   * or undefined (§9): of the processes that hold the session, the one that
   * started first. While another holds it, `runner` neither takes the
   * session's parked registrations nor is answered the tool's calls. A
   * process here is one not found ended. */
  otherHolder(runner: WatchRunner): WatchOwner | undefined {
    let first: WatchOwner | undefined;
    for (const owner of this.#holdersOf(runner.sid)) {
      if (
        first === undefined ||
        owner.startedAt < first.startedAt ||
        (owner.startedAt === first.startedAt && owner.pid < first.pid)
      ) {
        first = owner;
      }
    }
    return first === undefined || sameOwner(first, runner.owner) ? undefined : first;
  }

  /** Stop `id` for `reason`: remove it, and keep that it was stopped, so a
   * report of it from its module (which may not have heard of the stop yet)
   * does not bring it back. What it was, or undefined when there was none. */
  remove(id: string, reason: WatchStopReason): WatchEntry | undefined {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    this.#entries.delete(id);
    this.#stopped.set(id, { owner: entry.runner.owner, reason });
    this.#save();
    return entry;
  }

  /** The module of `runner` reports the records it runs and the
   * registrations it ended. Nothing is taken from a run its process no
   * longer runs them under (a load replaced, whose report was on its way as
   * the new load named itself). A record it runs is taken as its copy
   * whether or not the daemon knew it (one the daemon lost to a restart
   * comes back so, and a parked one is the reporter's again), unless
   * another process runs that id, it is held for another process, or it was
   * stopped, which the answer says; an end removes the registration when
   * this process ran it. Once its process reported, what was restored of
   * it is known again. */
  report(
    runner: WatchRunner,
    running: readonly WatchRecord[],
    ended: readonly WatchEnded[],
  ): ReportTaken {
    const key = ownerKey(runner.owner);
    const current = this.#currentRun.get(key);
    if (current !== undefined && current !== runner.runId) {
      return {
        taken: [],
        refused: [...running.map((record) => record.id), ...ended.map((end) => end.id)],
        stopped: [],
      };
    }
    this.#currentRun.set(key, runner.runId);
    this.#restored.delete(key);
    const taken: string[] = [];
    const refused: string[] = [];
    const stopped: { id: string; reason: WatchStopReason }[] = [];
    for (const record of running) {
      const stop = this.#stopped.get(record.id);
      if (stop !== undefined && sameOwner(stop.owner, runner.owner)) {
        stopped.push({ id: record.id, reason: stop.reason });
        refused.push(record.id);
        continue;
      }
      const held = this.#entries.get(record.id);
      const heldFor = this.#parked.get(record.id)?.held_for;
      if (
        (held !== undefined && !sameOwner(held.runner.owner, runner.owner)) ||
        (heldFor !== undefined && !sameOwner(heldFor, runner.owner))
      ) {
        refused.push(record.id);
        continue;
      }
      this.#parked.delete(record.id);
      this.#entries.set(record.id, { record, runner });
      taken.push(record.id);
    }
    for (const end of ended) {
      const held = this.#entries.get(end.id);
      if (held === undefined) continue;
      if (!sameOwner(held.runner.owner, runner.owner)) {
        refused.push(end.id);
        continue;
      }
      this.#entries.delete(end.id);
      taken.push(end.id);
    }
    this.#save();
    return { taken, refused, stopped };
  }

  /** `runner` named itself, or is a run a parked registration may go to:
   * it is its process's current run, and what it is to start now. That is
   * the registrations its process runs under another run (the module was
   * loaded again, and its watch child ended with the old load, §18), the
   * parked ones held for its process, and, when no other process holds its
   * session, the parked ones of its session (a resume, or the end of the
   * process that ran them, §9), whose files go to its process's directory
   * now. A parked one of its session whose `until` passed is dropped
   * instead. Those its own run runs already are left: the module goes on
   * with them and reports them again. A restored hold of its process under
   * another run goes: that load's registrations went with it. */
  movedTo(runner: WatchRunner): WatchEntry[] {
    const key = ownerKey(runner.owner);
    this.#currentRun.set(key, runner.runId);
    if (this.#restored.get(key)?.runId !== runner.runId) this.#restored.delete(key);
    const moved: WatchEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (!sameOwner(entry.runner.owner, runner.owner)) continue;
      if (entry.runner.runId === runner.runId) continue;
      entry.runner = runner;
      moved.push(entry);
    }
    const free = this.otherHolder(runner) === undefined;
    const now = this.#deps.now();
    for (const { record, held_for } of this.#parked.values()) {
      if (held_for !== undefined) {
        if (!sameOwner(held_for, runner.owner)) continue;
        this.#parked.delete(record.id);
        const entry: WatchEntry = { record, runner };
        this.#entries.set(record.id, entry);
        moved.push(entry);
        continue;
      }
      if (!free || record.session_id !== runner.sid) continue;
      if (untilPassed(record, now)) {
        this.#parked.delete(record.id);
        continue;
      }
      const dir = this.#deps.dirOf(runner.owner);
      if (dir === undefined) continue;
      this.#parked.delete(record.id);
      const entry: WatchEntry = { record: { ...record, dir }, runner };
      this.#entries.set(record.id, entry);
      moved.push(entry);
    }
    this.#save();
    return moved;
  }

  /** `runner`, moved to, could not be asked to start `id` (its pipe was
   * gone): it is parked held for `runner`'s process, whatever its owner,
   * for the next run of that process that names itself, or the next round
   * of the agents poll, to take (movedTo). */
  release(runner: WatchRunner, id: string): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    if (!sameOwner(entry.runner.owner, runner.owner) || entry.runner.runId !== runner.runId) {
      return;
    }
    this.#entries.delete(id);
    this.#parked.set(id, { record: entry.record, held_for: runner.owner });
    this.#save();
  }

  /** Whether `runner` is the run its process runs its registrations under
   * now (the last of its runs to name itself). */
  isCurrent(runner: WatchRunner): boolean {
    return this.#currentRun.get(ownerKey(runner.owner)) === runner.runId;
  }

  /** The sessions with a parked registration. */
  parkedSessions(): string[] {
    return [...new Set([...this.#parked.values()].map(({ record }) => record.session_id))];
  }

  /** The processes the registry holds anything of: those that run a
   * registration, those a parked registration is held for, those restored
   * as holding a session, and those whose stops it keeps. */
  owners(): WatchOwner[] {
    const owners: WatchOwner[] = [];
    const add = (owner: WatchOwner): void => {
      if (!owners.some((known) => sameOwner(known, owner))) owners.push(owner);
    };
    for (const { runner } of this.#entries.values()) add(runner.owner);
    for (const { held_for } of this.#parked.values()) if (held_for !== undefined) add(held_for);
    for (const { owner } of this.#restored.values()) add(owner);
    for (const { owner } of this.#stopped.values()) add(owner);
    return owners;
  }

  /** `owner` ended: its `"session_proc"` registrations end with it (W10), those
   * parked for it as well; its `"session_id"` ones, run or held for it, are
   * parked for any run of their session (§9, §18; one whose `until` passed
   * is dropped); and what was kept of its runs, its holds and its stopped
   * registrations goes. What ended with it. */
  processEnded(owner: WatchOwner): { readonly record: WatchRecord }[] {
    const gone: { readonly record: WatchRecord }[] = [];
    const now = this.#deps.now();
    const left = (record: WatchRecord): void => {
      if (ownedBySessionId(record) && !untilPassed(record, now)) {
        this.#parked.set(record.id, { record });
      } else {
        gone.push({ record });
      }
    };
    for (const entry of this.ofOwner(owner)) {
      this.#entries.delete(entry.record.id);
      left(entry.record);
    }
    for (const [id, { record, held_for }] of this.#parked) {
      if (held_for === undefined || !sameOwner(held_for, owner)) continue;
      this.#parked.delete(id);
      left(record);
    }
    const key = ownerKey(owner);
    this.#currentRun.delete(key);
    this.#restored.delete(key);
    for (const [id, stop] of this.#stopped) {
      if (sameOwner(stop.owner, owner)) this.#stopped.delete(id);
    }
    this.#save();
    return gone;
  }
}

/** A process as one round of the agents poll lists it. */
export interface ListedProcess {
  readonly pid: number;
  readonly startedAt: number;
}

/** Of `owners`, the processes that ended, as one round of the agents poll
 * and the kernel tell it (§18): not listed with their start, and either gone
 * (`isAlive` says no) or listed with another start (the pid used again by
 * another Claude Code process). A process alive and not listed (its config
 * dir did not answer this round) is not taken as ended. */
export function endedOwners(
  owners: readonly WatchOwner[],
  listed: readonly ListedProcess[],
  isAlive: (pid: number) => boolean,
): WatchOwner[] {
  return owners.filter((owner) => {
    const rows = listed.filter((row) => row.pid === owner.pid);
    if (rows.some((row) => sameOwner(owner, row))) return false;
    return rows.length > 0 || !isAlive(owner.pid);
  });
}
