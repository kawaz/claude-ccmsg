// The registrations of the tool `watch` (DR-0077 §17, W8–W11): the daemon
// holds each registration's content and id, and which Claude Code process
// runs it; the state of a registration it runs is the module's, and this is
// a copy, overwritten by the module's reports (W9).
//
// A registration of `scope: "process"` belongs to the process that
// registered it (W10): it lives while that process does, across the module's
// loads and the daemon's restarts. The daemon keeps it in memory only; after
// a restart the module's report of what it runs gives it back (§17 状態の送
// り直し). A process is a pid and the start Claude Code recorded for it, so
// a pid used again by another process is another owner (W11); which record
// is the process's own is module_hello's to check (process-session.ts).
//
// A registration of `scope: "session"` belongs to the process that runs it
// as well, and is kept on disk with it (WatchSaved), so it outlives the
// daemon. When that process ends, it waits (parked) for a run of its session
// in another process (a resume, or the other of two processes of the
// session), which takes it when no other living process runs a registration
// of the session (§9, §18). One whose `until` passed is dropped then, not
// run again (§3). A `"process"` registration a run took and could not be
// asked to start (its pipe was gone) is parked as well, held for its own
// process: the next run of that process that names itself, or the next
// round of the agents poll, takes it, and it ends with the process. The stops (`#stopped`) are kept on disk too, so a report
// of a registration stopped does not bring it back after a restart.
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

/** What the registry keeps on disk: the `"session"` registrations, each
 * with the run that runs it, or none while it waits for a run of its
 * session; and the stops not yet forgotten (their process has not ended). */
export interface WatchSaved {
  readonly watches: readonly { readonly record: WatchRecord; readonly runner?: WatchRunner }[];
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
  /** Keep `saved` on disk (each time it changes). */
  save(saved: WatchSaved): void;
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
function isSessionScope(record: WatchRecord): boolean {
  return record.spec.lifetime?.scope === "session";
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
   * the run that last named itself (or registered, or reported first after
   * the daemon started). A report of another run of the process is of a
   * load of its module that was replaced (§18), and is not taken. */
  readonly #currentRun = new Map<string, string>();
  /** The registrations stopped from outside the module that ran them, until
   * their process ends: a report of one is not taken (it would bring it
   * back), and the module is told to stop it. */
  readonly #stopped = new Map<string, { owner: WatchOwner; reason: WatchStopReason }>();
  /** The registrations no run runs: `"session"` ones whose process ended
   * while no run of their session could take them, and the ones a run took
   * and could not be asked to start. A `"process"` one is held for its
   * process (`owner`), whose current run takes it; a `"session"` one has no
   * owner, and a run of its session takes it (movedTo). */
  readonly #parked = new Map<string, { record: WatchRecord; owner?: WatchOwner }>();
  /** What was last given to `save`, as JSON: a change that leaves it the
   * same writes nothing. */
  #lastSaved: string;

  constructor(deps: WatchRegistryDeps) {
    this.#deps = deps;
    for (const { record, runner } of deps.saved?.watches ?? []) {
      if (runner === undefined) this.#parked.set(record.id, { record });
      else this.#entries.set(record.id, { record, runner });
    }
    for (const { id, owner, reason } of deps.saved?.stopped ?? []) {
      this.#stopped.set(id, { owner, reason });
    }
    this.#lastSaved = JSON.stringify(this.#saved());
  }

  #saved(): WatchSaved {
    return {
      watches: [
        ...[...this.#entries.values()]
          .filter(({ record }) => isSessionScope(record))
          .map(({ record, runner }) => ({ record, runner })),
        ...[...this.#parked.values()]
          .filter(({ record }) => isSessionScope(record))
          .map(({ record }) => ({ record })),
      ],
      stopped: [...this.#stopped].map(([id, { owner, reason }]) => ({ id, owner, reason })),
    };
  }

  /** Give `save` what is kept now, when it changed. */
  #save(): void {
    const saved = this.#saved();
    const text = JSON.stringify(saved);
    if (text === this.#lastSaved) return;
    this.#lastSaved = text;
    this.#deps.save(saved);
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
    this.#currentRun.set(ownerKey(runner.owner), runner.runId);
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

  /** The process other than `runner`'s that runs a registration of
   * `runner`'s session, or undefined when none does (§9): while it runs
   * them, `runner` neither takes the session's registrations nor is
   * answered the tool's calls. A process here is one not found ended. */
  otherHolder(runner: WatchRunner): WatchOwner | undefined {
    for (const { record, runner: holder } of this.#entries.values()) {
      if (record.session_id === runner.sid && !sameOwner(holder.owner, runner.owner)) {
        return holder.owner;
      }
    }
    for (const { record, owner } of this.#parked.values()) {
      if (owner === undefined || record.session_id !== runner.sid) continue;
      if (!sameOwner(owner, runner.owner)) return owner;
    }
    return undefined;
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
   * another process runs that id or it was stopped, which the answer says;
   * an end removes the registration when this process ran it. */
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
      const heldFor = this.#parked.get(record.id)?.owner;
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

  /** `runner` named itself: the registrations it is to start now. They are
   * those its process runs under another run (the module was loaded again,
   * and its watch child ended with the old load, §18), the parked ones held
   * for its process, and, when no other process runs a registration of its
   * session, the parked ones of its session (a resume, or the end of the
   * process that ran them, §9), whose files go to its process's directory
   * now. A parked one of its session whose `until` passed is dropped
   * instead. Those its own run runs already are left: the module goes on
   * with them and reports them again. */
  movedTo(runner: WatchRunner): WatchEntry[] {
    this.#currentRun.set(ownerKey(runner.owner), runner.runId);
    const moved: WatchEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (!sameOwner(entry.runner.owner, runner.owner)) continue;
      if (entry.runner.runId === runner.runId) continue;
      entry.runner = runner;
      moved.push(entry);
    }
    const free = this.otherHolder(runner) === undefined;
    const now = this.#deps.now();
    for (const { record, owner } of this.#parked.values()) {
      if (owner !== undefined) {
        if (!sameOwner(owner, runner.owner)) continue;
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
   * gone): it is parked, a `"process"` one held for its process, for the
   * next run that names itself or the next round of the agents poll to take
   * (movedTo). */
  release(runner: WatchRunner, id: string): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    if (!sameOwner(entry.runner.owner, runner.owner) || entry.runner.runId !== runner.runId) {
      return;
    }
    this.#entries.delete(id);
    this.#parked.set(
      id,
      isSessionScope(entry.record)
        ? { record: entry.record }
        : { record: entry.record, owner: runner.owner },
    );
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
   * registration, those a parked registration is held for, and those whose
   * stops it keeps. */
  owners(): WatchOwner[] {
    const owners: WatchOwner[] = [];
    const add = (owner: WatchOwner): void => {
      if (!owners.some((known) => sameOwner(known, owner))) owners.push(owner);
    };
    for (const { runner } of this.#entries.values()) add(runner.owner);
    for (const { owner } of this.#parked.values()) if (owner !== undefined) add(owner);
    for (const { owner } of this.#stopped.values()) add(owner);
    return owners;
  }

  /** `owner` ended: its `"process"` registrations end with it (W10), those
   * parked for it as well, its `"session"` ones are parked for another run
   * of their session (§9, §18; one whose `until` passed is dropped), and
   * what was kept of its runs and its stopped registrations goes. What ended
   * with it. */
  processEnded(owner: WatchOwner): { readonly record: WatchRecord }[] {
    const gone: { readonly record: WatchRecord }[] = [];
    const now = this.#deps.now();
    for (const entry of this.ofOwner(owner)) {
      this.#entries.delete(entry.record.id);
      if (isSessionScope(entry.record) && !untilPassed(entry.record, now)) {
        this.#parked.set(entry.record.id, { record: entry.record });
      } else {
        gone.push(entry);
      }
    }
    for (const [id, { record, owner: heldFor }] of this.#parked) {
      if (heldFor === undefined || !sameOwner(heldFor, owner)) continue;
      this.#parked.delete(id);
      gone.push({ record });
    }
    this.#currentRun.delete(ownerKey(owner));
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
