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
// Nothing here reads processes or the clock on its own: the daemon tells it
// which processes ended (processEnded), and gives it the time.
import type { WatchEnded, WatchRecord, WatchSpec } from "@ccmsg/protocol";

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

export interface WatchRegistryDeps {
  now(): number;
  /** A new registration's id (WatchIdSchema). */
  newId(): string;
}

/** What a report changed: the ids it took, and the ids it could not take (a
 * registration another process runs). */
export interface ReportTaken {
  readonly taken: readonly string[];
  readonly refused: readonly string[];
}

export class WatchRegistry {
  readonly #deps: WatchRegistryDeps;
  readonly #entries = new Map<string, WatchEntry>();

  constructor(deps: WatchRegistryDeps) {
    this.#deps = deps;
  }

  /** Register `spec`, to run in `cwd` by `runner`, its files under `dir`:
   * the record the module starts from. */
  register(spec: WatchSpec, cwd: string, dir: string, runner: WatchRunner): WatchRecord {
    let id = this.#deps.newId();
    while (this.#entries.has(id)) id = this.#deps.newId();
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

  /** Remove `id`: what it was, or undefined when there was none. */
  remove(id: string): WatchEntry | undefined {
    const entry = this.#entries.get(id);
    this.#entries.delete(id);
    return entry;
  }

  /** The module of `runner` reports the records it runs and the
   * registrations it ended. A record it runs is taken as its copy whether
   * or not the daemon knew it (one the daemon lost to a restart comes back
   * so), unless another process runs that id; an end removes the
   * registration when this process ran it. */
  report(
    runner: WatchRunner,
    running: readonly WatchRecord[],
    ended: readonly WatchEnded[],
  ): ReportTaken {
    const taken: string[] = [];
    const refused: string[] = [];
    for (const record of running) {
      const held = this.#entries.get(record.id);
      if (held !== undefined && !sameOwner(held.runner.owner, runner.owner)) {
        refused.push(record.id);
        continue;
      }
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
    return { taken, refused };
  }

  /** `runner` named itself: the registrations its process runs under
   * another run (the module was loaded again, and its watch child ended
   * with the old load, §18), now the new run's, for it to start. Those its
   * own run runs already are left: the module goes on with them and reports
   * them again. */
  movedTo(runner: WatchRunner): WatchEntry[] {
    const moved: WatchEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (!sameOwner(entry.runner.owner, runner.owner)) continue;
      if (entry.runner.runId === runner.runId) continue;
      entry.runner = runner;
      moved.push(entry);
    }
    return moved;
  }

  /** The processes that run a registration. */
  owners(): WatchOwner[] {
    const owners: WatchOwner[] = [];
    for (const { runner } of this.#entries.values()) {
      if (!owners.some((owner) => sameOwner(owner, runner.owner))) owners.push(runner.owner);
    }
    return owners;
  }

  /** `owner` ended: its `"process"` registrations end with it (W10). */
  processEnded(owner: WatchOwner): WatchEntry[] {
    const gone = this.ofOwner(owner);
    for (const entry of gone) this.#entries.delete(entry.record.id);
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
