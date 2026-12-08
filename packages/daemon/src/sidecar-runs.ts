// The live runs of each session, as their modules' pipes and their sidecars
// name them (DR-0071 §1, DR-0035 §3), and where each run takes the daemon's
// requests.
//
// A session's hooks module names its run on the connection its pipe holds
// (module_hello), whose harness process the daemon checked from the kernel,
// and takes the daemon's requests on that connection (DR-0071 §6 stage 4).
// The run is live while that connection is: a name is how a run arrives and a
// close is how it goes, so nothing here looks at processes to find runs.
//
// A module from before stage 4 starts a sidecar, which binds
// `<sid>.<run id>.sock` and names the run (sidecar_hello) on a connection it
// keeps open; its requests are written to that socket. A module of stages
// 1–3 names the same run on its pipe as well, without saying it takes
// requests there: it is one run, live while either connection is open, and
// written to at its sidecar's socket (DR-0071 Q9). Where a run is written to
// follows from how it was named, not from the module's version (DR-0071 §5).
//
// A sidecar does not know its harness's pid (finding it needs `ps`, which a
// sandboxed session cannot run). For a run its sidecar alone names, the
// daemon ties the run to its harness process itself, from Claude Code's
// state files (`sessions/<pid>.json`, as the agents rows read them): the
// session's row whose start is nearest the run's. The pid is what tells a run
// whose harness died, with its sidecar still connected (a sidecar whose
// output is not a socket notices only when a write to its module fails), from
// a live one.
import * as path from "node:path";
import { sidecarSocketName } from "@ccmsg/protocol";

/** A run as its sidecar named it. */
export interface SidecarRunHello {
  sid: string;
  /** SidecarRunIdSchema: drawn by the module when it was loaded, the same for
   * every sidecar of that load and every session id it serves. */
  runId: string;
  /** When the module was loaded, epoch ms. */
  startedAt: number;
  /** The run's CLAUDE_CONFIG_DIR, spelled as the agents poll's rows are. */
  configDir?: string;
  /** The terminal the run's module presses Enter on. */
  hyouiSessionId?: string;
  /** The macOS audit session of the process that named the run, as the
   * kernel tells it of the connection (DR-0074 §7): a child of the session's
   * Claude Code process, and of its login. Absent when it cannot be read. */
  asid?: number;
}

/** Where the daemon writes a run's requests: on its module's pipe, the
 * connection that named it (`via`, which a reply must come on), or to the
 * socket its sidecar binds. `name` says which, for the log. */
export type RunInbox =
  | { readonly kind: "sidecar"; readonly socket: string; readonly name: string }
  | {
      readonly kind: "pipe";
      readonly via: object;
      readonly name: string;
      /** Write one line on the pipe; false when the connection is gone. */
      write(line: string): boolean;
    };

/** A live run: what it was named with, where it takes requests, and its
 * harness process once one is found. */
export interface SidecarRun extends SidecarRunHello {
  to: RunInbox;
  pid?: number;
}

/** An agents row (one harness process), as far as tying a run to a process
 * reads it. `configDir` is the round's, spelled as SidecarRunHello's. */
export interface AgentRow {
  sessionId: string;
  pid: number;
  startedAt: number;
  configDir: string;
}

/** What one round of the agents poll changed: the runs whose pid it found,
 * and the runs it found gone. */
export interface Reconciled {
  found: SidecarRun[];
  dropped: SidecarRun[];
}

/** One round of the agents poll. */
export interface AgentsRound {
  agents: readonly AgentRow[];
  /** The config dirs that answered: a session not listed by one of these has
   * no process. */
  answeredDirs: readonly string[];
}

export interface SidecarRunsDeps {
  sidecarDir: string;
  isAlive(pid: number): boolean;
  now(): number;
}

/** Which connection named a run: its sidecar's (sidecar_hello), or its
 * module's pipe (module_hello), which comes with the harness process the
 * daemon checked, and with how to write on it when the name says the run
 * takes requests there. */
export type RunNamer =
  | { kind: "sidecar" }
  | { kind: "pipe"; pid: number; write?: (line: string) => boolean };

const BY_SIDECAR: RunNamer = { kind: "sidecar" };

/** A run and the connections that hold its name: one of each kind at most,
 * the newest of its kind. */
interface Held {
  sidecar?: object;
  pipe?: { owner: object; pid: number; write?: (line: string) => boolean };
  run: SidecarRun;
  namedAt: number;
}

/** What a run id has served, kept past the run's sidecars so a session that
 * changed its id can be told from one that never had a module. */
interface Served {
  sids: Set<string>;
  /** When the run's last sidecar left, while none is named. */
  leftAt?: number;
}

export class SidecarRuns {
  readonly #deps: SidecarRunsDeps;
  /** By `<sid>.<run id>`: one sidecar and one pipe name a run of a session
   * at a time. */
  readonly #runs = new Map<string, Held>();
  /** The run each connection named. */
  readonly #byOwner = new Map<object, string>();
  readonly #served = new Map<string, Served>();

  constructor(deps: SidecarRunsDeps) {
    this.#deps = deps;
  }

  /** Take the name `hello` on the connection `owner`, which `by` says is a
   * sidecar's or a pipe's. A run named again by the same kind of connection
   * (its sidecar was started again, its module's pipe was opened again) is
   * held by the newer one, and the older one's close no longer takes it
   * away; a run named by both kinds is one run, held until both close. `rows`
   * are the agents poll's latest, for the pid of a run its sidecar alone
   * names; a run not listed there yet gets its pid from a later poll
   * (reconcile). A pipe's name brings the pid the daemon checked, which no
   * row overrides. The run takes requests on the pipe that names it when the
   * name says so, and at its sidecar's socket otherwise. */
  announce(
    owner: object,
    hello: SidecarRunHello,
    rows: readonly AgentRow[],
    by: RunNamer = BY_SIDECAR,
  ): SidecarRun {
    const key = runKey(hello.sid, hello.runId);
    if (this.#byOwner.get(owner) !== key) this.leave(owner);
    const held = this.#runs.get(key);
    const pipe =
      by.kind === "pipe"
        ? { owner, pid: by.pid, ...(by.write !== undefined ? { write: by.write } : {}) }
        : held?.pipe;
    const name = runKey(hello.sid, hello.runId);
    const write = pipe?.write;
    const to: RunInbox =
      pipe !== undefined && write !== undefined
        ? { kind: "pipe", via: pipe.owner, name: `${name} pipe`, write }
        : {
            kind: "sidecar",
            socket: path.join(this.#deps.sidecarDir, sidecarSocketName(hello.sid, hello.runId)),
            name: `${name}.sock`,
          };
    const run: SidecarRun = { ...hello, to };
    const pid = pipe?.pid ?? this.#pidAmong(run, rows);
    if (pid !== undefined) run.pid = pid;
    const sidecar = by.kind === "sidecar" ? owner : held?.sidecar;
    if (held !== undefined) {
      const replaced = by.kind === "sidecar" ? held.sidecar : held.pipe?.owner;
      if (replaced !== undefined && replaced !== owner) this.#byOwner.delete(replaced);
    }
    this.#runs.set(key, {
      ...(sidecar !== undefined ? { sidecar } : {}),
      ...(pipe !== undefined ? { pipe } : {}),
      run,
      namedAt: this.#deps.now(),
    });
    this.#byOwner.set(owner, key);
    const served = this.#served.get(hello.runId) ?? { sids: new Set<string>() };
    served.sids.add(hello.sid);
    served.leftAt = undefined;
    this.#served.set(hello.runId, served);
    return run;
  }

  /** The connection `owner` closed: the name it holds, if it still holds
   * one, is let go of, and the run goes once no connection names it. True
   * when a run went. */
  leave(owner: object): boolean {
    const key = this.#byOwner.get(owner);
    if (key === undefined) return false;
    this.#byOwner.delete(owner);
    const held = this.#runs.get(key);
    if (held === undefined) return false;
    if (held.sidecar === owner) held.sidecar = undefined;
    else if (held.pipe?.owner === owner) held.pipe = undefined;
    else return false;
    if (held.sidecar !== undefined || held.pipe !== undefined) return false;
    this.#drop(key, held.run);
    return true;
  }

  /** Which kinds of connection name the run `runId` of `sid` now, sidecar
   * first; empty when none does. */
  namersOf(sid: string, runId: string): RunNamer["kind"][] {
    const held = this.#runs.get(runKey(sid, runId));
    if (held === undefined) return [];
    return [
      ...(held.sidecar !== undefined ? (["sidecar"] as const) : []),
      ...(held.pipe !== undefined ? (["pipe"] as const) : []),
    ];
  }

  /** Whether `owner` is the connection of a module's pipe that names a run
   * which has served `sid`: the pipe of the run a request to `sid` was
   * written to, named since under the session's next id (/clear, /resume,
   * DR-0071 Q3). */
  pipeHasServed(owner: object, sid: string): boolean {
    const key = this.#byOwner.get(owner);
    const held = key === undefined ? undefined : this.#runs.get(key);
    if (held?.pipe?.owner !== owner) return false;
    return this.#served.get(held.run.runId)?.sids.has(sid) === true;
  }

  /** The live runs of `sid`, oldest first — the order user_prompt asks
   * them in. A run whose harness is known to have ended is not live. */
  liveOf(sid: string): SidecarRun[] {
    const live: SidecarRun[] = [];
    for (const { run } of this.#runs.values()) {
      if (run.sid !== sid) continue;
      if (run.pid !== undefined && !this.#deps.isAlive(run.pid)) continue;
      live.push(run);
    }
    return live.toSorted(
      (a, b) => a.startedAt - b.startedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
    );
  }

  /** Whether `sid` has no live run while a run that once served it is live
   * under another id: the session changed its id (/clear, /resume), and its
   * module now serves the new one. */
  movedOn(sid: string): boolean {
    if (this.liveOf(sid).length > 0) return false;
    for (const { run } of this.#runs.values()) {
      if (run.sid === sid) continue;
      if (run.pid !== undefined && !this.#deps.isAlive(run.pid)) continue;
      if (this.#served.get(run.runId)?.sids.has(sid) === true) return true;
    }
    return false;
  }

  /** Bring the runs in line with one round of the agents poll that began no
   * earlier than `begunAt`: find the pid of a run that has none yet, and
   * drop a run whose harness is gone — its pid no longer runs, or its config
   * dir answered a round begun after the run was named and listed no process
   * of its session. What a run once served is let go once a round begun after
   * the run's last sidecar left finds no sidecar of it named again. */
  reconcile(round: AgentsRound, begunAt: number): Reconciled {
    const found: SidecarRun[] = [];
    const dropped: SidecarRun[] = [];
    const answered = new Set(round.answeredDirs);
    for (const [key, held] of this.#runs) {
      const { run } = held;
      if (run.pid !== undefined) {
        if (!this.#deps.isAlive(run.pid)) {
          this.#forgetOwners(held);
          this.#drop(key, run);
          dropped.push(run);
        }
        continue;
      }
      const pid = this.#pidAmong(run, round.agents);
      if (pid !== undefined) {
        run.pid = pid;
        found.push(run);
        continue;
      }
      const listed = round.agents.some(
        (row) => row.sessionId === run.sid && inDir(row, run.configDir),
      );
      const dirAnswered =
        run.configDir === undefined ? answered.size > 0 : answered.has(run.configDir);
      if (held.namedAt < begunAt && dirAnswered && !listed) {
        this.#forgetOwners(held);
        this.#drop(key, run);
        dropped.push(run);
      }
    }
    for (const [runId, served] of this.#served) {
      if (served.leftAt !== undefined && served.leftAt < begunAt) this.#served.delete(runId);
    }
    return { found, dropped };
  }

  #forgetOwners(held: Held): void {
    if (held.sidecar !== undefined) this.#byOwner.delete(held.sidecar);
    if (held.pipe !== undefined) this.#byOwner.delete(held.pipe.owner);
  }

  #drop(key: string, run: SidecarRun): void {
    this.#runs.delete(key);
    const stillNamed = [...this.#runs.values()].some((held) => held.run.runId === run.runId);
    const served = this.#served.get(run.runId);
    if (served !== undefined && !stillNamed) served.leftAt = this.#deps.now();
  }

  /** The pid of `run`: among the rows of its session (in its config dir, when
   * it names one) whose process no other live run of the session holds, the
   * one whose start is nearest the run's. */
  #pidAmong(run: SidecarRunHello, rows: readonly AgentRow[]): number | undefined {
    const taken = new Set<number>();
    for (const { run: other } of this.#runs.values()) {
      if (other.sid === run.sid && other.runId !== run.runId && other.pid !== undefined) {
        taken.add(other.pid);
      }
    }
    let best: AgentRow | undefined;
    for (const row of rows) {
      if (row.sessionId !== run.sid || !inDir(row, run.configDir) || taken.has(row.pid)) continue;
      if (
        best === undefined ||
        Math.abs(row.startedAt - run.startedAt) < Math.abs(best.startedAt - run.startedAt)
      ) {
        best = row;
      }
    }
    return best?.pid;
  }
}

function runKey(sid: string, runId: string): string {
  return `${sid}.${runId}`;
}

function inDir(row: AgentRow, configDir: string | undefined): boolean {
  return configDir === undefined || row.configDir === configDir;
}
