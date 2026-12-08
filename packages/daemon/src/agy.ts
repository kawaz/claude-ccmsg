// agy's conversations through the tool `agy` (DR-0066): the daemon starts
// agy in stream-json, one process a conversation, writes each request on its
// standard input, reads its standard output from a file (§5) and delivers
// each request's response into the conversation that asked (§7), through
// `deliver` (server.ts: the module's `notice.append`, then the wake). The
// records live in `<stateDir>/agy/<agyid>/` (§4).
//
// What tells one process from another (its start time and command line,
// Q22), the other processes that hold a conversation (Q21, §6), where an
// abort's signal goes (Q23) and whether a process an earlier daemon started
// still runs (§10) are `AgyProcessView`'s, one function each, as the host's
// process list shows them (agy-host-processes.ts): they change shape once
// agy runs in a container (the daemon starts a container command, and the
// agy in it is not in the host's process list).
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as v from "valibot";
import {
  AGY_ABORT_WAIT_MS,
  AGY_INIT_WAIT_MS,
  AGY_LIST_MAX,
  AGY_RESPONSE_INLINE_MAX_BYTES,
  AgyDirSchema,
  type AgyAbortResponse,
  type AgyDir,
  AgyEffortSchema,
  type AgyEndError,
  AgyEndErrorSchema,
  AgyErrorCode,
  type AgyResultView,
  type AgyRunMore,
  type AgyRunNewRequest,
  type AgyRunResponse,
  type AgyStatusListResponse,
  type AgyStatusOneResponse,
  type AgyUsage,
  AgyUsageSchema,
  agyMark,
  agyModelView,
} from "@ccmsg/protocol/agy";
import { JsonValueSchema } from "@ccmsg/protocol/json-value";
import { errorText, jsonText, type Output, parseWith } from "@ccmsg/protocol/parse";
import { AGY_OFFERED_SERIES, type AgyModels } from "./agy-models.ts";
import type { AgyConfig } from "./config.ts";
import { withoutEnvPatterns } from "./env-patterns.ts";
import { userTempDir, withTmpdir } from "./user-temp-dir.ts";

/** A conversation's directory is removed this long after its last request or
 * result (§4, as the guidance's record, `hooks/guidance.ts`'s GUIDED_TTL_MS). */
export const AGY_CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A process's output is removed this long after the process ended (§4). */
export const AGY_OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The tail of standard error and of the lines that are not JSON kept as what
 * a failure says (§5). */
const FAILURE_TEXT_MAX_BYTES = 4096;

// --- records (§4) ---------------------------------------------------------------

const ProcessRecordSchema = v.object({
  pid: v.number(),
  /** The start time the process view read once the start's init came, when
   * it read one (Q22). */
  started_at: v.optional(v.string()),
  /** The command line the process view read with it: what an abort and the
   * next daemon compare the process with (§9, §10). Not `argv`: agy's
   * wrapper execs its body (A7), whose command line is what the OS lists. */
  command: v.optional(v.string()),
  /** What the daemon started. */
  argv: v.array(v.string()),
  /** The run's directory name under the conversation's. */
  run: v.string(),
  /** How far stdout.jsonl has been read, in bytes. */
  offset: v.number(),
  /** An abort's signal goes, or went, to the process: the requests it leaves
   * without a result were not processed (§9). Saved before the signal, so
   * whichever daemon records the process's end (the next one, once the
   * shutdown began, §10) ends them so. */
  aborting: v.optional(v.literal(true)),
});
export type AgyProcessRecord = Output<typeof ProcessRecordSchema>;

const ConversationRecordSchema = v.object({
  agyid: v.string(),
  created_at: v.string(),
  created_by: v.string(),
  /** The name the run that started it gave (DR-0072 §17). A conversation
   * started before runs gave one has none. */
  description: v.optional(v.string()),
  /** The model id agy was given (`--model`). */
  model: v.string(),
  /** The `--effort` it was given beside it: only records of runs that gave
   * one, which their resume gives again (K4). */
  effort: v.optional(AgyEffortSchema),
  cwd: v.string(),
  dirs: v.array(AgyDirSchema),
  /** The directory agy is given as its TMPDIR, the conversation's own (§2).
   * A record kept before conversations had one gets it at its next run. */
  tmpdir: v.optional(v.string()),
  usage_total: v.optional(AgyUsageSchema),
  last_at: v.string(),
  quota: v.optional(v.object({ text: v.string(), at: v.string() })),
  process: v.optional(ProcessRecordSchema),
  /** The runs whose process ended, and when: their output's lifetime (§4). */
  ended_runs: v.optional(v.record(v.string(), v.string())),
});
type ConversationRecord = Output<typeof ConversationRecordSchema>;

const ResultRecordSchema = v.object({
  at: v.string(),
  status: v.optional(v.string()),
  finished_reason: v.optional(v.string()),
  response: v.optional(v.string()),
  error: v.optional(v.string()),
  denied_actions: v.optional(v.array(JsonValueSchema)),
  /** The conversation's totals as `result` carries them (A18). */
  usage: v.optional(AgyUsageSchema),
  duration_seconds: v.optional(v.number()),
  /** The request's own usage: the difference from the result before (Q20). */
  usage_own: v.optional(AgyUsageSchema),
});

const RequestRecordSchema = v.object({
  seq: v.number(),
  received_at: v.string(),
  to: v.object({ sid: v.string(), agent_id: v.optional(v.string()) }),
  verbose: v.boolean(),
  prompt_bytes: v.number(),
  /** `yes` once the line was written whole; `no` between the record and the
   * write (§6, §10). */
  written: v.picklist(["no", "yes"]),
  written_at: v.optional(v.string()),
  result: v.optional(ResultRecordSchema),
  /** How it ended without a result, and what agy said then. */
  end: v.optional(AgyEndErrorSchema),
  end_text: v.optional(v.string()),
  delivered: v.optional(v.union([v.literal("yes"), v.object({ not: v.string() })])),
});
type RequestRecord = Output<typeof RequestRecordSchema>;

const ConversationRecordTextSchema = jsonText(ConversationRecordSchema);
const RequestRecordTextSchema = jsonText(RequestRecordSchema);

// --- agy's lines (§5) -------------------------------------------------------------

/** `init`, read for the conversation's id. Where agy puts the id in the line
 * (beside `event`, or under `init`) is read both ways: the measurements name
 * the field, not its place. */
const InitLineSchema = v.object({
  event: v.literal("init"),
  conversation_id: v.optional(v.string()),
  init: v.optional(v.object({ conversation_id: v.optional(v.string()) })),
});

const ResultLineSchema = v.object({
  event: v.literal("result"),
  result: v.object({
    conversation_id: v.optional(v.string()),
    status: v.optional(v.string()),
    response: v.optional(v.string()),
    error: v.optional(v.string()),
    finished_reason: v.optional(v.string()),
    denied_actions: v.optional(v.array(JsonValueSchema)),
    usage: v.optional(AgyUsageSchema),
    duration_seconds: v.optional(v.number()),
  }),
});
type ResultLine = Output<typeof ResultLineSchema>["result"];

const InitLineTextSchema = jsonText(InitLineSchema);
const ResultLineTextSchema = jsonText(ResultLineSchema);

/** agy started without a shell, its output into files and its own process
 * group (DR-0018 §3.5), standard input a pipe the daemon writes requests to. */
function spawnAgy(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  out: number,
  err: number,
) {
  return Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: out, stderr: err, detached: true });
}
type AgyProcess = ReturnType<typeof spawnAgy>;

// --- the parts that depend on where agy runs ------------------------------------------

/** What tells one process from another (Q22): its start time, to the
 * second, and its command line, as where agy runs lists them. */
export interface AgyProcessIdentity {
  startedAt: string;
  command: string;
}

/** A process found holding a conversation, which the daemon has no record
 * of (§6). */
export interface AgyListedProcess extends AgyProcessIdentity {
  pid: number;
}

/** What a recorded process is compared with (§9). */
export type AgyProcessMark = Pick<AgyProcessRecord, "pid" | "started_at" | "command">;

/** Whether a signal went; `why` says why none did. */
export type AgySent = { sent: true } | { sent: false; why: string };

/** What the daemon reads of and does to agy's processes beyond its own
 * children's pipes and exits, each a function whose body follows where agy
 * runs (the host's process list: agy-host-processes.ts). */
export interface AgyProcessView {
  /** The start time and command line of the process the daemon just
   * started, for its record (Q22); undefined when they are not read. */
  identity(pid: number): Promise<AgyProcessIdentity | undefined>;
  /** Processes other than `own` (and those of its process group) whose
   * arguments hold conversation `agyid` open, for the check before a start
   * and after its init (§6, K10, K13, Q21). */
  othersOf(
    agyid: string,
    own: number | undefined,
  ): Promise<{ ok: true; others: readonly AgyListedProcess[] } | { ok: false; why: string }>;
  /** SIGINT to a process found by othersOf, the later of two of one
   * conversation (K13): to its pid (Q23), once it is still the one found. */
  stopDuplicate(other: AgyListedProcess): Promise<AgySent>;
  /** SIGINT to a process the daemon started, this one or an earlier one: to
   * its process group (Q23), once it is still the one recorded (§9). */
  interrupt(process: AgyProcessMark): Promise<AgySent>;
  /** Whether a process an earlier daemon started still runs (§10):
   * `unknown` when it cannot be told. */
  survivor(process: AgyProcessMark): Promise<"alive" | "gone" | "unknown">;
}

/** Whether process `pid` runs: one that is not ours (EPERM) runs too. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}

/** How often the processes an earlier daemon started are looked at, for
 * their ends, which nothing tells this daemon of (§10): as often as the
 * sessions' records are read (agents.ts). */
export const AGY_SURVIVOR_CHECK_MS = 5_000;

// --- what the daemon gives it -------------------------------------------------------

/** Where a response goes: the session, and the subagent / teammate when one
 * asked. */
export interface AgyTo {
  sid: string;
  agentId?: string;
}

/** Who asks a run: where its response goes, and the asking session's project
 * directory (the default of a new conversation's `cwd` and `dirs`) and its
 * `$TMPDIR` (where a new conversation's own TMPDIR is made, §2). */
export interface AgyAsker extends AgyTo {
  cwd?: string;
  tmpdir?: string;
}

export type AgyDelivery = { delivered: true } | { delivered: false; reason: string };

export interface AgyDeps {
  /** `<stateDir>/agy`. */
  dir: string;
  config: AgyConfig | undefined;
  baseEnv: Readonly<Record<string, string | undefined>>;
  now(): number;
  log: { info(msg: string): void; error(msg: string): void };
  /** Append `text` under `mark` into the conversation `to`, then wake it
   * (§7). */
  deliver(to: AgyTo, mark: string, text: string): Promise<AgyDelivery>;
  /** agy wrote a line of conversation `agyid`'s output: what follows the
   * conversation's transcript reads it on (agy-transcript-follow.ts), and the
   * tree of its descendants is read again (agy-tree.ts). */
  wrote(agyid: string): void;
  /** Conversation `agyid`'s record was saved, or read at the daemon's start:
   * the session that started it, and whether it has a process now. The
   * session's status shows the conversation, and the tree of its descendants
   * is watched while it has a process (agy-tree.ts). */
  recorded(agyid: string, createdBy: string, running: boolean): void;
  processes: AgyProcessView;
  /** agy's models: what a new run's series and effort go to agy as (K2). */
  models: AgyModels;
  initWaitMs?: number;
  abortWaitMs?: number;
  survivorCheckMs?: number;
}

export type AgyRefusal = { ok: false; code: string; msg: string };
export type AgyAnswer<T> = { ok: true; value: T } | AgyRefusal;

function refused(code: string, msg: string): AgyRefusal {
  return { ok: false, code, msg };
}

// --- one conversation in memory ------------------------------------------------------

/** A process this daemon started, whose standard input it holds. */
interface Live {
  proc: AgyProcess;
  /** The line is written once the start's init came. */
  ready: boolean;
  exited: Promise<number | null>;
  /** The process has exited, its end maybe not yet recorded. */
  gone: boolean;
  /** Resolves once its end is recorded, or once it is left to the next
   * daemon to record, having ended after the shutdown began (watchExit, §10). */
  recorded?: Promise<void>;
}

interface Conversation {
  record: ConversationRecord;
  requests: Map<number, RequestRecord>;
  live?: Live;
  tail?: Tail;
  /** The run and abort of this conversation, one at a time (§6). */
  chain: Promise<void>;
  /** Told when a request gets its result or the process ends (an abort
   * waits for one, §9). */
  settled?: Set<() => void>;
}

/** How often a live process's output file is looked at for what it grew by
 * (§5).
 *
 * Design rationale: a timer rather than a change notification alone. agy
 * writes its output through the file it was started with and keeps it open;
 * on macOS, Bun's fs.watch reports no append made through another process's
 * open descriptor, only the file's close (measured: a child writing three
 * lines a second apart got no event until it exited, whether the file, its
 * directory or their real paths were watched). No other primitive Bun offers
 * reports such an append. The interval bounds how late a result is read: agy
 * writes a turn's lines as each step ends and its last response's pieces
 * about 50 ms apart (A19), and a turn takes seconds to tens of minutes, so a
 * fifth of a second adds little to a response's way, and one stat a fifth of
 * a second for each live process costs the daemon little. */
export const AGY_OUTPUT_READ_INTERVAL_MS = 200;

/** Reading a run's stdout.jsonl from where it was left: every
 * AGY_OUTPUT_READ_INTERVAL_MS, on each change the directory's watch reports
 * (a close), and once more when told the process ended (§5). */
class Tail {
  private watcher: fs.FSWatcher | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private partial = "";
  private reading: Promise<void> = Promise.resolve();
  constructor(
    private readonly file: string,
    public offset: number,
    private readonly onLine: (line: string, endOffset: number) => Promise<void>,
    private readonly onError: (error: unknown) => void,
  ) {}

  start(): void {
    const name = path.basename(this.file);
    this.watcher = fs.watch(path.dirname(this.file), (_event, changed) => {
      if (changed === null || changed === name) void this.read();
    });
    this.timer = setInterval(() => void this.read(), AGY_OUTPUT_READ_INTERVAL_MS);
    void this.read();
  }

  /** Read what is there now, after any read under way. */
  read(): Promise<void> {
    this.reading = this.reading.then(() => this.readOnce()).catch(this.onError);
    return this.reading;
  }

  /** The bytes read up to the last whole line: where a reader taking over
   * starts. */
  consumed(): number {
    return this.offset - Buffer.byteLength(this.partial);
  }

  /** Whether the tail reads as the file grows: started and not stopped. */
  get started(): boolean {
    return this.timer !== undefined;
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Resolves once the read under way, and the lines it hands on, are done. */
  idle(): Promise<void> {
    return this.reading;
  }

  private async readOnce(): Promise<void> {
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(this.file, "r");
    } catch {
      return;
    }
    try {
      const size = (await handle.stat()).size;
      if (size <= this.offset) return;
      const buffer = Buffer.alloc(size - this.offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
      let at = this.offset - Buffer.byteLength(this.partial);
      const text = this.partial + buffer.subarray(0, bytesRead).toString("utf8");
      this.offset += bytesRead;
      const lines = text.split("\n");
      this.partial = lines.pop() ?? "";
      for (const line of lines) {
        at += Buffer.byteLength(line) + 1;
        if (line.trim() !== "") await this.onLine(line, at);
      }
    } finally {
      await handle.close();
    }
  }
}

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= maxBytes ? text : bytes.subarray(bytes.length - maxBytes).toString("utf8");
}

function processRecord(
  pid: number,
  identity: AgyProcessIdentity | undefined,
  argv: string[],
  run: string,
  offset: number,
): AgyProcessRecord {
  return {
    pid,
    ...(identity !== undefined
      ? { started_at: identity.startedAt, command: identity.command }
      : {}),
    argv,
    run,
    offset,
  };
}

/** `dirs` with the conversation's TMPDIR among them, writable (§2): what
 * keeps agy to its `dirs` (a sandbox, a container's volumes) leaves agy its
 * TMPDIR to write in. */
function withTmpdirDir(dirs: readonly AgyDir[], tmpdir: string): AgyDir[] {
  return dirs.some((d) => d.path === tmpdir) ? [...dirs] : [...dirs, { path: tmpdir, write: true }];
}

/** The directories agy is started with (§3): each as written and, when it
 * differs, as its real path too, with the same `write`, each path once. A
 * path written through a symlink (a session's `$TMPDIR` under a link out of
 * the repository) is then given to agy both ways, read at each start, so
 * what keeps agy to its `dirs` lets it at the files by either path. A path
 * whose real path cannot be read is given as written. */
async function withRealPaths(dirs: readonly AgyDir[]): Promise<AgyDir[]> {
  const given: AgyDir[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const real = await fs.promises.realpath(dir.path).catch(() => dir.path);
    for (const p of [dir.path, real]) {
      if (seen.has(p)) continue;
      seen.add(p);
      given.push({ ...dir, path: p });
    }
  }
  return given;
}

/** Whether `a` started before `b`: the earlier start time to the second,
 * the smaller pid within one second (K13, Q22). Every process that looks
 * at the same two comes to the same answer. */
function startedBefore(a: AgyListedProcess, b: AgyListedProcess): boolean {
  const at = Date.parse(a.startedAt) - Date.parse(b.startedAt);
  return at !== 0 ? at < 0 : a.pid < b.pid;
}

/** Whether `done` settles within `ms`. */
async function within(done: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([done.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Each field of `now` less the same field of `before` (Q20). */
function usageDifference(now: AgyUsage, before: AgyUsage | undefined): AgyUsage {
  if (before === undefined) return now;
  const own: Record<string, number> = {};
  for (const [key, value] of Object.entries(now)) own[key] = value - (before[key] ?? 0);
  return own;
}

/** The text the quota's refusal gives for when it comes back (A13). */
function quotaText(text: string): string | undefined {
  if (!text.includes("quota")) return undefined;
  return /Resets in [^\n.]+/.exec(text)?.[0] ?? text.split("\n")[0];
}

export class AgyConversations {
  private readonly conversations = new Map<string, Conversation>();
  private shuttingDown = false;
  private readonly initWaitMs: number;
  private readonly abortWaitMs: number;
  private readonly survivorCheckMs: number;
  /** Looks at the processes an earlier daemon started while there are any
   * (§10). */
  private survivorTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: AgyDeps) {
    this.initWaitMs = deps.initWaitMs ?? AGY_INIT_WAIT_MS;
    this.abortWaitMs = deps.abortWaitMs ?? AGY_ABORT_WAIT_MS;
    this.survivorCheckMs = deps.survivorCheckMs ?? AGY_SURVIVOR_CHECK_MS;
  }

  private iso(): string {
    return new Date(this.deps.now()).toISOString();
  }

  private convDir(agyid: string): string {
    return path.join(this.deps.dir, agyid);
  }

  private liveCount(): number {
    let n = 0;
    for (const c of this.conversations.values()) if (c.live !== undefined) n++;
    return n;
  }

  // --- the files ----------------------------------------------------------------

  /** The writes of each file under way, one after another. */
  private readonly writes = new Map<string, Promise<void>>();

  /** Replace `file` with `text` whole (through a temporary file and a
   * rename), after the writes of the same file asked before: a record saved
   * twice at once ends as the later save. The temporary file's name is the
   * write's own, so a write of another instance (a daemon that still runs
   * after the next one started) never renames it away. */
  private writeFile(file: string, text: string): Promise<void> {
    const write = async (): Promise<void> => {
      // Beside the conversations rather than in one: a conversation's
      // directory holds its records alone, whenever it is read.
      const tmpDir = path.join(this.deps.dir, ".writing");
      await fs.promises.mkdir(tmpDir, { recursive: true, mode: 0o700 });
      const tmp = path.join(
        tmpDir,
        `${path.relative(this.deps.dir, file).replaceAll("/", "_")}.${String(process.pid)}-${randomBytes(4).toString("hex")}.tmp`,
      );
      await fs.promises.writeFile(tmp, text, { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    };
    const done = (this.writes.get(file) ?? Promise.resolve()).then(write, write);
    const settled = done.then(
      () => undefined,
      () => undefined,
    );
    this.writes.set(file, settled);
    void settled.then(() => {
      if (this.writes.get(file) === settled) this.writes.delete(file);
    });
    return done;
  }

  /** Remove the temporary files in `.writing` whose writer (the pid in the
   * name writeFile gives) is no longer running, and any not named so. */
  private async removeLeftWrites(): Promise<void> {
    const tmpDir = path.join(this.deps.dir, ".writing");
    let names: string[];
    try {
      names = await fs.promises.readdir(tmpDir);
    } catch {
      return;
    }
    for (const name of names) {
      const pid = Number(name.match(/\.(\d+)-[0-9a-f]+\.tmp$/)?.[1]);
      if (Number.isInteger(pid) && pid > 0 && isRunning(pid)) continue;
      await fs.promises.rm(path.join(tmpDir, name), { force: true });
    }
  }

  private async saveConversation(c: Conversation): Promise<void> {
    await this.writeFile(
      path.join(this.convDir(c.record.agyid), "conversation.json"),
      JSON.stringify(c.record),
    );
    this.told(c);
  }

  private told(c: Conversation): void {
    this.deps.recorded(c.record.agyid, c.record.created_by, c.record.process !== undefined);
  }

  private async saveRequest(c: Conversation, r: RequestRecord): Promise<void> {
    await this.writeFile(
      path.join(this.convDir(c.record.agyid), `request-${String(r.seq)}.json`),
      JSON.stringify(r),
    );
  }

  /** The conversations in the state dir, read at the daemon's start: the
   * records' expired directories and outputs removed (§4), and the processes
   * an earlier daemon started followed on (§10). */
  async load(): Promise<void> {
    let names: string[];
    // What a start left before its init named the conversation, and the
    // writes a daemon that fell left unrenamed. A write of a daemon that still
    // runs (the one this one takes over from) is its own to rename, so only
    // the writes of processes gone are removed.
    await fs.promises.rm(path.join(this.deps.dir, ".starting"), { recursive: true, force: true });
    await this.removeLeftWrites();
    try {
      names = await fs.promises.readdir(this.deps.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const c = await this.read(name);
      if (c === undefined) continue;
      if (await this.expired(c)) continue;
      this.conversations.set(c.record.agyid, c);
      if (c.record.process !== undefined) await this.followSurvivor(c, c.record.process);
      this.told(c);
    }
  }

  private async read(agyid: string): Promise<Conversation | undefined> {
    const dir = this.convDir(agyid);
    let text: string;
    try {
      text = await fs.promises.readFile(path.join(dir, "conversation.json"), "utf8");
    } catch {
      return undefined;
    }
    const record = parseWith(ConversationRecordTextSchema, text);
    if (!record.ok) {
      this.deps.log.error(`agy: ${agyid}: record unreadable: ${record.failure.summary}`);
      return undefined;
    }
    const requests = new Map<number, RequestRecord>();
    for (const file of await fs.promises.readdir(dir)) {
      if (!/^request-\d+\.json$/.test(file)) continue;
      const read = parseWith(
        RequestRecordTextSchema,
        await fs.promises.readFile(path.join(dir, file), "utf8"),
      );
      if (read.ok) requests.set(read.value.seq, read.value);
      else this.deps.log.error(`agy: ${agyid}/${file} unreadable: ${read.failure.summary}`);
    }
    return { record: record.value, requests, chain: Promise.resolve() };
  }

  /** Remove what has outlived its lifetime (§4); true when the conversation
   * itself went. A conversation with a process is kept. */
  private async expired(c: Conversation): Promise<boolean> {
    const now = this.deps.now();
    const dir = this.convDir(c.record.agyid);
    if (
      c.record.process === undefined &&
      now - Date.parse(c.record.last_at) > AGY_CONVERSATION_TTL_MS
    ) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      this.deps.log.info(
        `agy: ${c.record.agyid}: removed after ${String(AGY_CONVERSATION_TTL_MS / 86_400_000)} days`,
      );
      return true;
    }
    const kept: Record<string, string> = {};
    for (const [run, at] of Object.entries(c.record.ended_runs ?? {})) {
      if (now - Date.parse(at) <= AGY_OUTPUT_TTL_MS) kept[run] = at;
      else await fs.promises.rm(path.join(dir, run), { recursive: true, force: true });
    }
    c.record = { ...c.record, ended_runs: kept };
    return false;
  }

  // --- run (§6) --------------------------------------------------------------------

  /** The runs and aborts taken and not yet answered: the shutdown waits for
   * them before it closes the processes' standard input, so each request a
   * run writes is in its process and on disk, and each abort's signal has
   * gone and its wait for the turn's end is over, before the daemon lock is
   * released (§10). */
  private readonly taking = new Set<Promise<void>>();

  /** `taken` (a run or abort taken), kept in `taking` until it is answered. */
  private async untilAnswered<T>(taken: Promise<T>): Promise<T> {
    const answered = taken.then(
      () => undefined,
      () => undefined,
    );
    this.taking.add(answered);
    try {
      return await taken;
    } finally {
      this.taking.delete(answered);
    }
  }

  /** Take a run `asker` asked. */
  async run(
    asker: AgyAsker,
    run: AgyRunNewRequest | AgyRunMore,
  ): Promise<AgyAnswer<AgyRunResponse>> {
    const config = this.deps.config;
    if (config === undefined)
      return refused(AgyErrorCode.agy_not_configured, "config に agy の節が無い");
    if (this.shuttingDown) return refused(AgyErrorCode.agy_shutting_down, "daemon is stopping");
    return await this.untilAnswered(this.take(config, asker, run));
  }

  private async take(
    config: AgyConfig,
    asker: AgyAsker,
    run: AgyRunNewRequest | AgyRunMore,
  ): Promise<AgyAnswer<AgyRunResponse>> {
    if (!("agyid" in run)) return await this.runNew(config, asker, run);
    const c = this.conversations.get(run.agyid);
    if (c === undefined) {
      return refused(AgyErrorCode.agy_unknown_conversation, `agyid ${run.agyid}`);
    }
    return await this.serially(c, () => this.runMore(config, c, asker, run));
  }

  /** A new conversation's own directory for agy's TMPDIR (§2): made, owner
   * only, under the asking session's `$TMPDIR`, or under the temp place the
   * daemon gives the processes it starts when the session has none. */
  private async makeTmpdir(sessionTmpdir: string | undefined): Promise<AgyAnswer<string>> {
    const under = sessionTmpdir ?? userTempDir() ?? os.tmpdir();
    try {
      await fs.promises.mkdir(under, { recursive: true, mode: 0o700 });
      return { ok: true, value: await fs.promises.mkdtemp(path.join(under, "agy-")) };
    } catch (e) {
      return refused(
        AgyErrorCode.agy_tmpdir_unavailable,
        `${under} の下に作れなかった: ${errorText(e)}`,
      );
    }
  }

  /** The conversation's TMPDIR for a process that goes on with it: the
   * recorded one, made again when it is gone (the session it was made under
   * may have ended), or a new one for a record that has none. */
  private async tmpdirOf(c: Conversation, asker: AgyAsker): Promise<AgyAnswer<string>> {
    const recorded = c.record.tmpdir;
    if (recorded === undefined) return await this.makeTmpdir(asker.tmpdir);
    try {
      await fs.promises.mkdir(recorded, { recursive: true, mode: 0o700 });
      return { ok: true, value: recorded };
    } catch (e) {
      return refused(AgyErrorCode.agy_tmpdir_unavailable, `${recorded}: ${errorText(e)}`);
    }
  }

  private serially<T>(c: Conversation, act: () => Promise<T>): Promise<T> {
    const done = c.chain.then(act);
    c.chain = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  private async runNew(
    config: AgyConfig,
    asker: AgyAsker,
    run: AgyRunNewRequest,
  ): Promise<AgyAnswer<AgyRunResponse>> {
    const unkept = (run.dirs ?? []).findIndex((d) => !d.write || d.containerpath !== undefined);
    if (unkept >= 0) {
      return refused(
        AgyErrorCode.agy_dirs_unsupported,
        `dirs[${String(unkept)}] (write: false か containerpath)`,
      );
    }
    const cwd = run.cwd ?? asker.cwd;
    if (cwd === undefined)
      return refused("invalid_args", "cwd が無く、呼んだセッションの cwd も分からない");
    const dirs: AgyDir[] = run.dirs !== undefined ? [...run.dirs] : [{ path: cwd, write: true }];
    for (const dir of [cwd, ...dirs.map((d) => d.path)]) {
      const stat = await fs.promises.stat(dir).catch(() => undefined);
      if (stat?.isDirectory() !== true)
        return refused("invalid_args", `${dir} はディレクトリでない`);
    }
    const model = await this.deps.models.resolve(run.model, run.effort);
    if (model === undefined)
      return refused(AgyErrorCode.agy_models_unavailable, this.deps.models.missing());
    if (!model.ok) return refused("invalid_args", model.msg);
    const tmpdir = await this.makeTmpdir(asker.tmpdir);
    if (!tmpdir.ok) return tmpdir;
    // The one id agy lists, given alone: no `--effort` beside it (K2).
    const settings = {
      model: model.id,
      cwd,
      dirs: withTmpdirDir(dirs, tmpdir.value),
      tmpdir: tmpdir.value,
    };
    const started = await this.start(config, settings, undefined);
    if (!started.ok) {
      // Made for this start alone: nothing goes on with it.
      await fs.promises.rm(tmpdir.value, { recursive: true, force: true });
      return started;
    }
    const { agyid, live, tail, runName, pid, identity, argv } = started.value;
    const now = this.iso();
    const c: Conversation = {
      record: {
        agyid,
        created_at: now,
        created_by: asker.sid,
        ...(run.description !== undefined ? { description: run.description } : {}),
        ...settings,
        last_at: now,
        process: processRecord(pid, identity, argv, runName, tail.consumed()),
      },
      requests: new Map(),
      live,
      tail,
      chain: Promise.resolve(),
    };
    this.conversations.set(agyid, c);
    this.watchExit(c, live, runName);
    await fs.promises.mkdir(this.convDir(agyid), { recursive: true, mode: 0o700 });
    await this.adoptRunDir(agyid, runName);
    await this.saveConversation(c);
    const written = await this.serially(c, () =>
      this.write(c, asker, run.prompt, run.verbose === true),
    );
    // The new conversation's TMPDIR is told once, here: a run that goes on
    // uses the same one (§2, §6).
    return written.ok
      ? { ok: true, value: { ...written.value, tmpdir: settings.tmpdir } }
      : written;
  }

  private async runMore(
    config: AgyConfig,
    c: Conversation,
    asker: AgyAsker,
    run: AgyRunMore,
  ): Promise<AgyAnswer<AgyRunResponse>> {
    // This daemon's process that has exited (an abort's) is left once its
    // end is recorded: the run goes to a new process, and the requests the
    // end closes are the ended process's alone. Once the shutdown began its
    // end is not recorded (watchExit): it stays the conversation's, and write
    // refuses the run (§10).
    if (c.live?.gone === true) await c.live.recorded;
    if (!this.deps.models.offers(c.record.model)) {
      return refused(
        "invalid_args",
        `この会話の model ${c.record.model} は今の agy の tool では使えない。${AGY_OFFERED_SERIES.join(" / ")} で新しい会話を始める`,
      );
    }
    // An earlier daemon's process is not this daemon's child, so its end is
    // not seen when it comes: it is asked for here before it refuses a run.
    await this.dropGone(c);
    if (c.live === undefined && c.record.process !== undefined) {
      // Once the shutdown began it is not asked for (dropGone): whether it
      // ended is the next daemon's to see, and the run is refused as one
      // asked after the shutdown began (§10).
      if (this.shuttingDown) {
        return refused(AgyErrorCode.agy_shutting_down, "daemon is stopping");
      }
      return refused(
        AgyErrorCode.agy_conversation_busy,
        `pid ${String(c.record.process.pid)}、${this.pending(c) > 0 ? "ターン中" : "ターン中でない"}`,
      );
    }
    if (c.live === undefined) {
      const others = await this.othersOf(c.record.agyid, undefined);
      if (others.length > 0) {
        return refused(
          AgyErrorCode.agy_conversation_busy,
          `ccmsg の外のプロセス (pid ${others.map((o) => String(o.pid)).join(", ")})`,
        );
      }
      const tmpdir = await this.tmpdirOf(c, asker);
      if (!tmpdir.ok) return tmpdir;
      // The record's dirs with the TMPDIR among them: a record kept before
      // the TMPDIR was put there gets it now (§2).
      const dirs = withTmpdirDir(c.record.dirs, tmpdir.value);
      const started = await this.start(
        config,
        { ...c.record, dirs, tmpdir: tmpdir.value },
        c.record.agyid,
      );
      if (!started.ok) return started;
      const { live, tail, runName, pid, identity, argv } = started.value;
      c.live = live;
      c.tail = tail;
      c.record = {
        ...c.record,
        dirs,
        tmpdir: tmpdir.value,
        process: processRecord(pid, identity, argv, runName, tail.consumed()),
      };
      this.watchExit(c, live, runName);
      await this.adoptRunDir(c.record.agyid, runName);
      await this.saveConversation(c);
    }
    return await this.write(c, asker, run.prompt, run.verbose === true);
  }

  /** The processes other than `own` holding conversation `agyid` (§6). A
   * list that cannot be read finds none: the look is the daemon's best
   * (「前提」), and a run is not refused for it. */
  private async othersOf(
    agyid: string,
    own: number | undefined,
  ): Promise<readonly AgyListedProcess[]> {
    const read = await this.deps.processes.othersOf(agyid, own);
    if (read.ok) return read.others;
    this.deps.log.error(`agy: ${agyid}: other processes not looked for: ${read.why}`);
    return [];
  }

  /** The requests of the conversation with no result yet, in order. */
  private open(c: Conversation): RequestRecord[] {
    return [...c.requests.values()]
      .filter((r) => r.result === undefined && r.end === undefined)
      .sort((a, b) => a.seq - b.seq);
  }

  private pending(c: Conversation): number {
    return this.open(c).length;
  }

  /** Record the request, write its line, record that it was written (§6). */
  private async write(
    c: Conversation,
    to: AgyTo,
    prompt: string,
    verbose: boolean,
  ): Promise<AgyAnswer<AgyRunResponse>> {
    const live = c.live;
    if (live === undefined)
      return refused(AgyErrorCode.agy_not_started, "process ended before the write");
    // A process that has exited takes no request. Once the shutdown began its
    // end is not recorded (watchExit) but by the next daemon, and the run is
    // refused as one asked after the shutdown began (§10).
    if (live.gone) {
      return this.shuttingDown
        ? refused(AgyErrorCode.agy_shutting_down, "daemon is stopping")
        : refused(AgyErrorCode.agy_not_started, "process ended before the write");
    }
    const ahead = this.pending(c);
    const seq = Math.max(0, ...c.requests.keys()) + 1;
    const r: RequestRecord = {
      seq,
      received_at: this.iso(),
      to: { sid: to.sid, ...(to.agentId !== undefined ? { agent_id: to.agentId } : {}) },
      verbose,
      prompt_bytes: Buffer.byteLength(prompt),
      written: "no",
    };
    c.requests.set(seq, r);
    await this.saveRequest(c, r);
    try {
      await live.proc.stdin.write(
        `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
      );
      await live.proc.stdin.flush();
    } catch (e) {
      c.requests.delete(seq);
      await fs.promises.rm(path.join(this.convDir(c.record.agyid), `request-${String(seq)}.json`), {
        force: true,
      });
      return refused(AgyErrorCode.agy_not_started, `agy に書けなかった: ${errorText(e)}`);
    }
    const writtenAt = this.iso();
    const written: RequestRecord = { ...r, written: "yes", written_at: writtenAt };
    c.requests.set(seq, written);
    c.record = { ...c.record, last_at: writtenAt };
    await this.saveRequest(c, written);
    await this.saveConversation(c);
    this.deps.log.info(
      `agy_run: ${to.sid}${to.agentId !== undefined ? ` agent ${to.agentId}` : ""} ${c.record.agyid} seq ${String(seq)} prompt ${String(r.prompt_bytes)} bytes, ${String(ahead)} ahead`,
    );
    return { ok: true, value: { ok: true, agyid: c.record.agyid, seq, ahead } };
  }

  /** agy's arguments for a conversation of `settings` (§2). */
  private argv(
    config: AgyConfig,
    settings: { model: string; effort?: string; cwd: string; dirs: readonly AgyDir[] },
    agyid: string | undefined,
  ): string[] {
    return [
      ...config.command,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--model",
      settings.model,
      ...(settings.effort !== undefined ? ["--effort", settings.effort] : []),
      ...settings.dirs.filter((d) => d.path !== settings.cwd).flatMap((d) => ["--add-dir", d.path]),
      ...(agyid !== undefined ? ["--conversation", agyid] : []),
    ];
  }

  /** Start agy and wait for its init (§6): the conversation's id it gives,
   * or why it did not start. `agyid` is the conversation it resumes. */
  private async start(
    config: AgyConfig,
    settings: {
      model: string;
      effort?: string;
      cwd: string;
      dirs: readonly AgyDir[];
      tmpdir: string;
    },
    agyid: string | undefined,
  ): Promise<
    AgyAnswer<{
      agyid: string;
      live: Live;
      tail: Tail;
      runName: string;
      pid: number;
      identity: AgyProcessIdentity | undefined;
      argv: string[];
    }>
  > {
    const runName = `run-${String(this.deps.now())}-${String(Math.floor(Math.random() * 1e6))}`;
    // Until the init names the conversation, a new one's run lives in the
    // state dir's own directory; adoptRunDir moves it under the conversation.
    const runDir = path.join(this.deps.dir, ".starting", runName);
    await fs.promises.mkdir(runDir, { recursive: true, mode: 0o700 });
    const stdoutFile = path.join(runDir, "stdout.jsonl");
    const stderrFile = path.join(runDir, "stderr");
    const argv = this.argv(
      config,
      { ...settings, dirs: await withRealPaths(settings.dirs) },
      agyid,
    );
    const out = fs.openSync(stdoutFile, "a", 0o600);
    const err = fs.openSync(stderrFile, "a", 0o600);
    let proc: AgyProcess;
    try {
      // Its output goes into files, which it goes on writing after this
      // daemon is gone (§5).
      proc = spawnAgy(
        argv,
        settings.cwd,
        withTmpdir(
          withoutEnvPatterns(this.deps.baseEnv, config.clean_env, config.keep_env),
          settings.tmpdir,
        ),
        out,
        err,
      );
    } catch (e) {
      await fs.promises.rm(runDir, { recursive: true, force: true });
      return refused(AgyErrorCode.agy_not_started, `agy を起こせなかった: ${errorText(e)}`);
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    const live: Live = {
      proc,
      ready: false,
      gone: false,
      exited: proc.exited.then((code) => {
        live.gone = true;
        return code;
      }),
    };
    const init = Promise.withResolvers<
      { kind: "init"; id: string } | { kind: "failed"; text: string }
    >();
    const tail = new Tail(
      stdoutFile,
      0,
      async (line) => {
        if (live.ready) return;
        const id = parseWith(InitLineTextSchema, line);
        if (id.ok) {
          const found = id.value.conversation_id ?? id.value.init?.conversation_id;
          init.resolve(
            found !== undefined && found !== ""
              ? { kind: "init", id: found }
              : { kind: "failed", text: "init に conversation_id が無い" },
          );
          return;
        }
        // A result before the init: agy did not start (A23, A24).
        const result = parseWith(ResultLineTextSchema, line);
        if (result.ok)
          init.resolve({ kind: "failed", text: result.value.result.error ?? "init の前に result" });
      },
      (e) => this.deps.log.error(`agy: reading a start's output failed: ${errorText(e)}`),
    );
    tail.start();
    this.deps.log.info(
      `agy: started pid ${String(proc.pid)} (${String(this.liveCount() + 1)} live)`,
    );
    const timer = setTimeout(
      () =>
        init.resolve({
          kind: "failed",
          text: `init が ${String(this.initWaitMs / 1000)} 秒の内に出なかった`,
        }),
      this.initWaitMs,
    );
    void live.exited.then(async (code) => {
      await tail.read();
      const said = await fs.promises.readFile(stdoutFile, "utf8").catch(() => "");
      init.resolve({
        kind: "failed",
        text: `init の前に終わった (終了コード ${String(code)}${said.trim() !== "" ? `、標準出力: ${utf8Tail(said.trim(), FAILURE_TEXT_MAX_BYTES)}` : ""})`,
      });
    });
    const got = await init.promise;
    clearTimeout(timer);
    if (got.kind === "failed" || (agyid !== undefined && got.id !== agyid)) {
      tail.stop();
      this.stopGroup(proc.pid, live);
      const stderr = await fs.promises.readFile(stderrFile, "utf8").catch(() => "");
      // Answered once the start is gone (SIGKILL follows within 500 ms), so a
      // refused run leaves no process and no output behind.
      await live.exited;
      await this.removeStart(runDir);
      if (got.kind === "init") {
        return refused(AgyErrorCode.agy_conversation_mismatch, `init の ID が ${got.id}`);
      }
      const said = utf8Tail(stderr.trim(), FAILURE_TEXT_MAX_BYTES);
      return refused(AgyErrorCode.agy_not_started, said !== "" ? `${got.text}: ${said}` : got.text);
    }
    // Read once agy's body runs (its init came): what the list shows of it
    // from then on (§9).
    const identity = await this.deps.processes.identity(proc.pid);
    const others = await this.othersOf(got.id, proc.pid);
    if (others.length > 0) {
      const kept = await this.settleDuplicate(got.id, proc.pid, identity, others);
      if (kept === "others") {
        // Nothing is written to it: its standard input closed, it ends
        // whether or not the signal went (A4).
        try {
          await live.proc.stdin.end();
        } catch {
          // Already closed: the process ended.
        }
        tail.stop();
        void live.exited.then(() => this.removeStart(runDir));
        return refused(
          AgyErrorCode.agy_duplicate_stopped,
          `相手は pid ${others.map((o) => String(o.pid)).join(", ")}`,
        );
      }
    }
    live.ready = true;
    return {
      ok: true,
      value: { agyid: got.id, live, tail, runName, pid: proc.pid, identity, argv },
    };
  }

  /** Two or more processes of conversation `agyid` after a start's init
   * (§6, K13): the one that started first is kept and the later ones are
   * sent SIGINT, before any request is written to the daemon's own (A31).
   * Which is kept: the daemon's own (`own`), or the others. Without its own
   * start time the daemon cannot order them, and stops its own, to which
   * nothing has been written yet. */
  private async settleDuplicate(
    agyid: string,
    pid: number,
    identity: AgyProcessIdentity | undefined,
    others: readonly AgyListedProcess[],
  ): Promise<"own" | "others"> {
    const named = others.map((o) => String(o.pid)).join(", ");
    const own = identity !== undefined ? { pid, ...identity } : undefined;
    if (own === undefined || others.some((o) => startedBefore(o, own))) {
      const sent =
        own !== undefined
          ? await this.deps.processes.interrupt({
              pid,
              started_at: own.startedAt,
              command: own.command,
            })
          : { sent: false as const, why: "起動時刻を読めなかった" };
      this.deps.log.info(
        `agy: ${agyid}: pid ${String(pid)} stopped, a later one than pid ${named}${sent.sent ? "" : ` (no signal: ${sent.why})`}`,
      );
      return "others";
    }
    for (const other of others) {
      const sent = await this.deps.processes.stopDuplicate(other);
      this.deps.log.info(
        `agy: ${agyid}: pid ${String(other.pid)} outside ccmsg, a later one than pid ${String(pid)}: ${sent.sent ? "sent SIGINT" : `not stopped: ${sent.why}`}`,
      );
    }
    return "own";
  }

  /** Remove a start's run directory, and the starts' directory once no
   * other start is in it. */
  private async removeStart(runDir: string): Promise<void> {
    await fs.promises.rm(runDir, { recursive: true, force: true });
    await fs.promises.rmdir(path.dirname(runDir)).catch(() => {
      // Another start's run is in it, or it is gone already.
    });
  }

  /** SIGTERM to a start's process group, SIGKILL 500 ms after (§6). */
  private stopGroup(pid: number, live: Live): void {
    const signal = (s: NodeJS.Signals): void => {
      try {
        process.kill(-pid, s);
      } catch {
        // ESRCH: the group is gone.
      }
    };
    signal("SIGTERM");
    const kill = setTimeout(() => signal("SIGKILL"), 500);
    void live.exited.then(() => clearTimeout(kill));
  }

  /** Move a run's directory under its conversation once the init named it. */
  private async adoptRunDir(agyid: string, runName: string): Promise<void> {
    const from = path.join(this.deps.dir, ".starting", runName);
    const to = path.join(this.convDir(agyid), runName);
    await fs.promises.mkdir(this.convDir(agyid), { recursive: true, mode: 0o700 });
    // The open files go on writing to the moved inode; the tail reads the
    // file by its new name from then on.
    await fs.promises.rename(from, to);
    const c = this.conversations.get(agyid);
    if (c?.tail !== undefined && c.live !== undefined) {
      const offset = c.tail.consumed();
      c.tail.stop();
      c.tail = new Tail(
        path.join(to, "stdout.jsonl"),
        offset,
        (line, end) => this.onLine(c, line, end),
        this.reportError(c),
      );
      // A run the shutdown waits for starts no read that records or delivers
      // (its start read the output for agy's init alone): the output is the
      // next daemon's to read (§10).
      if (!this.shuttingDown) c.tail.start();
    }
  }

  // --- reading results (§5, §7) ------------------------------------------------------

  private exitWatched = new WeakSet<Live>();

  /** What a failure in reading or recording a conversation's output says,
   * in the daemon's log: the work goes on in the background, with no asker
   * to answer. */
  private reportError(c: Conversation): (error: unknown) => void {
    return (e) => this.deps.log.error(`agy: ${c.record.agyid}: ${errorText(e)}`);
  }

  /** The ends of processes being recorded (watchExit). */
  private readonly ending = new Set<Promise<void>>();

  /** The responses being delivered and recorded (deliverBody). */
  private readonly delivering = new Set<Promise<void>>();

  /** Resolves once the output reads under way are done, the ends of the
   * processes that have exited are recorded and delivered, the responses
   * being delivered are recorded, the look at an earlier daemon's processes
   * under way is done, and the records being written are on disk (for tests: the records read back after
   * a process ended, the state dir removed after). Waits again while any of
   * them started another (a delivery's record, the conversation's record
   * saved after it), until none is under way. */
  async endsRecorded(): Promise<void> {
    // The output reads under way, and what they hand on.
    await Promise.allSettled(
      [...this.conversations.values()].flatMap((c) =>
        c.tail !== undefined ? [c.tail.idle()] : [],
      ),
    );
    for (;;) {
      const under = [
        ...this.ending,
        ...this.delivering,
        ...this.writes.values(),
        ...(this.checking !== undefined ? [this.checking] : []),
      ];
      if (under.length === 0) return;
      await Promise.allSettled(under);
    }
  }

  /** The reads and records of the processes' output and ends started before
   * the shutdown (watchExit, dropGone): the shutdown waits for them (§10). */
  private readonly recording = new Set<Promise<void>>();

  /** Run `act` (a read and record of a process's output and end) unless the
   * daemon is shutting down, and keep it while it runs for the shutdown to
   * wait on, so its records are on disk before the daemon lock is released.
   * Once the shutdown began none is run: the output and ends are the next
   * daemon's to read (§10), and a record of this daemon's could land after
   * the next daemon's of the same conversation. */
  private async runTrackedUnlessShuttingDown(act: () => Promise<void>): Promise<void> {
    if (this.shuttingDown) return;
    const recording = act();
    this.recording.add(recording);
    try {
      await recording;
    } finally {
      this.recording.delete(recording);
    }
  }

  /** Once the process the daemon started ends: read the rest, and end the
   * requests left without a result (§7). */
  private watchExit(c: Conversation, live: Live, runName: string): void {
    if (this.exitWatched.has(live)) return;
    this.exitWatched.add(live);
    const ending = live.exited
      .then((code) =>
        this.runTrackedUnlessShuttingDown(async () => {
          await c.tail?.read();
          c.tail?.stop();
          const stderr = await fs.promises
            .readFile(path.join(this.convDir(c.record.agyid), runName, "stderr"), "utf8")
            .catch(() => "");
          await this.ended(c, code, stderr);
          if (c.live === live) c.live = undefined;
          this.deps.log.info(
            `agy: ${c.record.agyid} pid ${String(live.proc.pid)} exited ${String(code)} (${String(this.liveCount())} live)`,
          );
        }),
      )
      .catch(this.reportError(c));
    live.recorded = ending;
    this.ending.add(ending);
    void ending.finally(() => this.ending.delete(ending));
  }

  /** Tell what waits on the conversation (an abort) that a request got its
   * result or the process ended. */
  private settle(c: Conversation): void {
    for (const tell of c.settled ?? []) tell();
  }

  /** Resolves once a request of `c` gets its result or its process ends, or
   * after `ms`: true for the former. */
  private settledWithin(c: Conversation, ms: number): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const set = c.settled ?? new Set<() => void>();
    c.settled = set;
    const tell = (): void => {
      clearTimeout(timer);
      set.delete(tell);
      resolve(true);
    };
    const timer = setTimeout(() => {
      set.delete(tell);
      resolve(false);
    }, ms);
    set.add(tell);
    return promise;
  }

  /** The process is gone: the requests left without a result end, as not
   * processed when an abort's signal went to it (§9) and as ended without a
   * response else (`code` undefined: not known, §10). */
  private async ended(
    c: Conversation,
    code: number | null | undefined,
    stderr: string,
  ): Promise<void> {
    const end: AgyEndError =
      c.record.process?.aborting === true ? "aborted_unstarted" : "no_response";
    const said = utf8Tail(stderr.trim(), FAILURE_TEXT_MAX_BYTES);
    const quota = quotaText(said);
    if (quota !== undefined) c.record = { ...c.record, quota: { text: quota, at: this.iso() } };
    for (const open of this.open(c)) {
      const r: RequestRecord = {
        ...open,
        end: open.written === "no" ? "unconfirmed_write" : end,
        end_text: `${code === undefined ? "終了コード不明" : `終了コード ${String(code)}`}${said !== "" ? `: ${said}` : ""}`,
      };
      c.requests.set(r.seq, r);
      await this.saveRequest(c, r);
      await this.deliverEnd(c, r);
    }
    const { process: gone, ...rest } = c.record;
    c.record = {
      ...rest,
      ...(gone !== undefined ? { ended_runs: { ...rest.ended_runs, [gone.run]: this.iso() } } : {}),
      last_at: this.iso(),
    };
    await this.saveConversation(c);
    this.settle(c);
  }

  /** One line of the conversation's output: a result is the oldest open
   * request's, delivered before the read point moves past it (§7: a daemon
   * that falls between delivers it again rather than lose it). */
  private async onLine(c: Conversation, line: string, endOffset: number): Promise<void> {
    this.deps.wrote(c.record.agyid);
    const read = parseWith(ResultLineTextSchema, line);
    if (read.ok) await this.onResult(c, read.value.result, endOffset);
    else this.advance(c, endOffset);
  }

  private advance(c: Conversation, endOffset: number): void {
    const process = c.record.process;
    if (process !== undefined)
      c.record = { ...c.record, process: { ...process, offset: endOffset } };
  }

  private async onResult(c: Conversation, result: ResultLine, endOffset: number): Promise<void> {
    const open = this.open(c)[0];
    if (open === undefined) {
      this.deps.log.error(`agy: ${c.record.agyid}: a result with no request open`);
      return;
    }
    const at = this.iso();
    const usage = result.usage;
    const r: RequestRecord = {
      ...open,
      result: {
        at,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.finished_reason !== undefined
          ? { finished_reason: result.finished_reason }
          : {}),
        ...(result.response !== undefined ? { response: result.response } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.denied_actions !== undefined ? { denied_actions: result.denied_actions } : {}),
        ...(usage !== undefined
          ? { usage, usage_own: usageDifference(usage, c.record.usage_total) }
          : {}),
        ...(result.duration_seconds !== undefined
          ? { duration_seconds: result.duration_seconds }
          : {}),
      },
    };
    c.requests.set(r.seq, r);
    const quota = result.error !== undefined ? quotaText(result.error) : undefined;
    c.record = {
      ...c.record,
      ...(usage !== undefined ? { usage_total: usage } : {}),
      ...(quota !== undefined ? { quota: { text: quota, at } } : {}),
      last_at: at,
    };
    await this.saveRequest(c, r);
    this.settle(c);
    await this.deliverResult(c, r);
    this.advance(c, endOffset);
    await this.saveConversation(c);
  }

  /** The response's text as delivered and shown: inline, or the file it is
   * kept in when it is long (§7, Q7). */
  private async responseText(c: Conversation, r: RequestRecord): Promise<string | undefined> {
    const response = r.result?.response;
    if (response === undefined) return undefined;
    const bytes = Buffer.byteLength(response);
    if (bytes < AGY_RESPONSE_INLINE_MAX_BYTES) return response;
    const file = path.join(this.convDir(c.record.agyid), `response-${String(r.seq)}.txt`);
    if (!fs.existsSync(file)) await this.writeFile(file, response);
    return `output is ${String(bytes)} bytes, file: ${file}`;
  }

  /** A request's result as status and the delivered body say it (§7, §8). */
  private async resultView(
    c: Conversation,
    r: RequestRecord,
    verbose: boolean,
  ): Promise<AgyResultView> {
    const result = r.result;
    const response = await this.responseText(c, r);
    const own =
      verbose && result?.at !== undefined && r.written_at !== undefined
        ? (Date.parse(result.at) - Date.parse(r.written_at)) / 1000
        : undefined;
    return {
      seq: r.seq,
      at: result?.at ?? r.received_at,
      ...(result?.status !== undefined ? { status: result.status } : {}),
      ...(result?.finished_reason !== undefined ? { finished_reason: result.finished_reason } : {}),
      ...(response !== undefined ? { response } : {}),
      ...(result?.error !== undefined
        ? { error: result.error }
        : r.end !== undefined
          ? { error: endText(r) }
          : {}),
      ...(verbose && result?.usage_own !== undefined ? { usage: result.usage_own } : {}),
      ...(own !== undefined ? { duration_seconds: own } : {}),
      ...(verbose && result?.denied_actions !== undefined
        ? { denied_actions: result.denied_actions }
        : {}),
    };
  }

  private async deliverResult(c: Conversation, r: RequestRecord): Promise<void> {
    const view = await this.resultView(c, r, r.verbose);
    const body =
      r.verbose && c.record.usage_total !== undefined
        ? { ...view, usage_total: c.record.usage_total }
        : view;
    await this.deliverBody(c, r, JSON.stringify(body));
  }

  private async deliverEnd(c: Conversation, r: RequestRecord): Promise<void> {
    await this.deliverBody(c, r, JSON.stringify({ seq: r.seq, error: endText(r) }));
  }

  /** A response's delivery and the record of it, kept while it runs
   * (endsRecorded waits for them). */
  private async deliverBody(c: Conversation, r: RequestRecord, body: string): Promise<void> {
    const delivering = this.deliverAndRecord(c, r, body);
    this.delivering.add(delivering);
    try {
      await delivering;
    } finally {
      this.delivering.delete(delivering);
    }
  }

  private async deliverAndRecord(c: Conversation, r: RequestRecord, body: string): Promise<void> {
    const to: AgyTo = {
      sid: r.to.sid,
      ...(r.to.agent_id !== undefined ? { agentId: r.to.agent_id } : {}),
    };
    let got: AgyDelivery;
    try {
      got = await this.deps.deliver(to, agyMark(c.record.agyid), body);
    } catch (e) {
      got = { delivered: false, reason: errorText(e) };
    }
    const delivered: RequestRecord = {
      ...r,
      delivered: got.delivered ? "yes" : { not: got.reason },
    };
    c.requests.set(r.seq, delivered);
    await this.saveRequest(c, delivered);
    this.deps.log.info(
      `agy: ${c.record.agyid} seq ${String(r.seq)} ${r.result?.status ?? r.end ?? "?"} to ${to.sid}${to.agentId !== undefined ? ` agent ${to.agentId}` : ""}: ${got.delivered ? "delivered" : `not delivered (${got.reason})`}`,
    );
  }

  // --- an earlier daemon's process (§10) --------------------------------------------

  private async followSurvivor(c: Conversation, record: AgyProcessRecord): Promise<void> {
    const file = path.join(this.convDir(c.record.agyid), record.run, "stdout.jsonl");
    const tail = new Tail(
      file,
      record.offset,
      (line, end) => this.onLine(c, line, end),
      this.reportError(c),
    );
    c.tail = tail;
    const state = await this.deps.processes.survivor(record);
    if (state === "gone") {
      await tail.read();
      const stderr = await fs.promises
        .readFile(path.join(this.convDir(c.record.agyid), record.run, "stderr"), "utf8")
        .catch(() => "");
      await this.ended(c, undefined, stderr);
      c.tail = undefined;
      return;
    }
    // Alive, or not known to be gone: its results are read as they come, and
    // it is looked at every survivorCheckMs for its end (§10).
    tail.start();
    this.watchSurvivors();
  }

  /** The conversations whose process an earlier daemon started (§10). */
  private survivors(): Conversation[] {
    return [...this.conversations.values()].filter(
      (c) => c.live === undefined && c.record.process !== undefined,
    );
  }

  /** Look at the processes an earlier daemon started every survivorCheckMs,
   * while there are any: nothing tells this daemon of their ends (§10). */
  private watchSurvivors(): void {
    if (this.survivorTimer !== undefined || this.shuttingDown) return;
    this.survivorTimer = setInterval(() => void this.checkSurvivors(), this.survivorCheckMs);
    this.survivorTimer.unref();
  }

  private checking: Promise<void> | undefined;

  /** One look at each process an earlier daemon started, in the
   * conversation's turn (§6), ending those gone; the look stops once none is
   * left. A look under way is not started again. */
  private checkSurvivors(): Promise<void> {
    this.checking ??= (async () => {
      try {
        await Promise.all(
          this.survivors().map((c) =>
            this.serially(c, () => this.dropGone(c)).catch(this.reportError(c)),
          ),
        );
        if (this.survivors().length === 0) {
          clearInterval(this.survivorTimer);
          this.survivorTimer = undefined;
        }
      } finally {
        this.checking = undefined;
      }
    })();
    return this.checking;
  }

  /** An earlier daemon's process looked at: when it is gone, what it wrote
   * is read and the conversation is left without a process, so the next run
   * starts one (§10). */
  private dropGone(c: Conversation): Promise<void> {
    return this.runTrackedUnlessShuttingDown(async () => {
      const record = c.record.process;
      if (record === undefined || c.live !== undefined) return;
      if ((await this.deps.processes.survivor(record)) !== "gone") return;
      // Another look may have ended it while this one asked.
      if (c.record.process !== record) return;
      const tail = c.tail;
      if (tail !== undefined) {
        tail.stop();
        await tail.read();
      }
      const stderr = await fs.promises
        .readFile(path.join(this.convDir(c.record.agyid), record.run, "stderr"), "utf8")
        .catch(() => "");
      await this.ended(c, undefined, stderr);
      c.tail = undefined;
      this.deps.log.info(
        `agy: ${c.record.agyid} pid ${String(record.pid)}, started by an earlier daemon, ended (${String(this.liveCount())} live)`,
      );
    });
  }

  // --- status (§8) ------------------------------------------------------------------

  async status(
    sid: string,
    asked: { agyid: string; seq?: number; verbose?: boolean } | null,
  ): Promise<AgyAnswer<AgyStatusOneResponse | AgyStatusListResponse>> {
    if (this.deps.config === undefined)
      return refused(AgyErrorCode.agy_not_configured, "config に agy の節が無い");
    if (asked === null) {
      const conversations = [...this.conversations.values()]
        .filter((c) => c.record.created_by === sid)
        .sort((a, b) => b.record.created_at.localeCompare(a.record.created_at))
        .slice(0, AGY_LIST_MAX)
        .map((c) => ({
          agyid: c.record.agyid,
          ...(c.record.description !== undefined ? { description: c.record.description } : {}),
          created_at: c.record.created_at,
          pending: this.pending(c),
        }));
      return { ok: true, value: { ok: true, conversations } };
    }
    const c = this.conversations.get(asked.agyid);
    if (c === undefined)
      return refused(AgyErrorCode.agy_unknown_conversation, `agyid ${asked.agyid}`);
    await this.serially(c, () => this.dropGone(c));
    const verbose = asked.verbose === true;
    const done = [...c.requests.values()]
      .filter((r) => r.result !== undefined || r.end !== undefined)
      .sort((a, b) => a.seq - b.seq);
    const target = asked.seq !== undefined ? c.requests.get(asked.seq) : done.at(-1);
    if (asked.seq !== undefined && target === undefined) {
      return refused("not_found", `seq ${String(asked.seq)} はこの会話に無い`);
    }
    const lastResult = done.at(-1)?.result?.at;
    const record = c.record;
    return {
      ok: true,
      value: {
        ok: true,
        agyid: record.agyid,
        ...(record.description !== undefined ? { description: record.description } : {}),
        process: record.process !== undefined ? "running" : "none",
        pending: this.pending(c),
        undelivered: [...c.requests.values()]
          .filter((r) => typeof r.delivered === "object")
          .map((r) => r.seq)
          .sort((a, b) => a - b),
        ...(target !== undefined ? { result: await this.resultView(c, target, verbose) } : {}),
        ...(verbose
          ? {
              ...agyModelView(record.model, record.effort),
              cwd: record.cwd,
              dirs: record.dirs,
              created_at: record.created_at,
              ...(record.usage_total !== undefined ? { usage_total: record.usage_total } : {}),
              ...(lastResult !== undefined
                ? { idle_seconds: Math.round((this.deps.now() - Date.parse(lastResult)) / 1000) }
                : {}),
              ...(record.quota !== undefined ? { quota: record.quota } : {}),
            }
          : {}),
      },
    };
  }

  // --- abort (§9) --------------------------------------------------------------------

  async abort(agyid: string): Promise<AgyAnswer<AgyAbortResponse>> {
    if (this.deps.config === undefined)
      return refused(AgyErrorCode.agy_not_configured, "config に agy の節が無い");
    if (this.shuttingDown) return refused(AgyErrorCode.agy_shutting_down, "daemon is stopping");
    const c = this.conversations.get(agyid);
    if (c === undefined) return refused(AgyErrorCode.agy_unknown_conversation, `agyid ${agyid}`);
    // Taken: the shutdown waits for its answer, so its signal never goes
    // after the daemon lock is released (§10).
    return await this.untilAnswered(this.serially(c, () => this.abortTurn(c)));
  }

  /** The abort of conversation `c`, in its turn (§6, §9). */
  private async abortTurn(c: Conversation): Promise<AgyAnswer<AgyAbortResponse>> {
    const answer = (
      outcome: AgyAbortResponse["outcome"],
      detail: string,
    ): AgyAnswer<AgyAbortResponse> => ({ ok: true, value: { ok: true, outcome, detail } });
    // A process that has ended is no turn to stop: this daemon's once its
    // end is recorded, an earlier daemon's once it is looked at.
    if (c.live?.gone === true) await c.live.recorded;
    // Once the shutdown began, the end of a process is recorded by the next
    // daemon alone: one of this daemon's that exited after it began (its end
    // left unrecorded above), and one an earlier daemon started, which is no
    // longer looked at (dropGone). Whether either has a turn to stop is the
    // next daemon's to see, and the abort is refused as one asked after the
    // shutdown began, as a run is (§10).
    if (
      this.shuttingDown &&
      (c.live?.gone === true || (c.live === undefined && c.record.process !== undefined))
    ) {
      return refused(AgyErrorCode.agy_shutting_down, "daemon is stopping");
    }
    await this.dropGone(c);
    const record = c.record.process;
    if (record === undefined || this.pending(c) === 0) {
      return answer(
        "no_turn",
        "ターン中でないので何もしていない (agy のプロセスは止めていない)。続きは run で頼む",
      );
    }
    const live = c.live;
    // On disk before the signal goes: whichever daemon records the process's
    // end (the next one, once the shutdown began) ends the requests left
    // without a result as not processed (§10).
    const marked = record.aborting === true;
    if (!marked) {
      const saved = await this.markAborting(c, true);
      // Not on disk: no signal goes, or the next daemon would end the
      // requests the signal leaves as ended without a response.
      if (!saved.ok) {
        return answer(
          "unconfirmed",
          `中断の信号を送っていない: 会話の記録を保存できなかった (${saved.why})。ターンは止めていないので、応答はこの会話に届く。status (agyid を付けて) で process と pending を見て、まだターン中で止めたいなら abort し直す`,
        );
      }
    }
    const sent = await this.deps.processes.interrupt(record);
    if (!sent.sent) {
      // No signal of this abort's went: the mark stays only when an earlier
      // abort's did. Kept, as on disk, when it cannot be taken off there.
      if (!marked) {
        const saved = await this.markAborting(c, false);
        if (!saved.ok) {
          this.deps.log.error(
            `agy: ${c.record.agyid}: the abort's mark not taken off: ${saved.why}`,
          );
        }
      }
      // The process may have ended between the look and the signal.
      await this.dropGone(c);
      return answer(
        "unconfirmed",
        `中断の信号を送っていない: ${sent.why}。ターンは止めていないので、応答はこの会話に届く。status (agyid を付けて) で process と pending を見て、まだターン中で止めたいなら abort し直す`,
      );
    }
    // The process this daemon started is waited on to its end, so a run
    // after the answer starts a new one rather than write to it; one an
    // earlier daemon started is waited on to the interrupted result, its
    // end being the 5 seconds' look's to see (§10).
    let stopped: boolean;
    if (live !== undefined) {
      stopped = await within(live.exited, this.abortWaitMs);
    } else {
      stopped = await this.settledWithin(c, this.abortWaitMs);
      if (!stopped) {
        await this.dropGone(c);
        stopped = c.record.process === undefined;
      }
    }
    return stopped
      ? answer(
          "aborted",
          "走っていたターンを止めた。その依頼の応答 (止まった時の結果。止める前に終わりかけていたら SUCCESS のこともある) と、書いてあってまだ始まっていなかった依頼の「abort で処理されなかった」がこの会話に届く。会話は壊れていないので、続きは run で頼む",
        )
      : answer(
          "unconfirmed",
          `中断の信号 (SIGINT) は送ったが、${String(this.abortWaitMs / 1000)} 秒の内に止まったと確かめられなかった。止まれば応答がこの会話に届く。同じ abort を投げ直す前に status (agyid を付けて) で pending を見る`,
        );
  }

  /** Mark the conversation's process as being aborted, or take the mark off
   * (an abort whose signal did not go), and save the record (§4, §9). The
   * process's other fields are kept as they are now: its output may have
   * been read on while the abort waited. A save that fails puts the mark in
   * memory back as it was, as the record on disk still has it, and says
   * why. */
  private async markAborting(
    c: Conversation,
    aborting: boolean,
  ): Promise<{ ok: true } | { ok: false; why: string }> {
    const set = (mark: boolean): void => {
      const recorded = c.record.process;
      if (recorded === undefined) return;
      const { aborting: _mark, ...unmarked } = recorded;
      c.record = { ...c.record, process: mark ? { ...unmarked, aborting: true } : unmarked };
    };
    if (c.record.process === undefined) return { ok: true };
    set(aborting);
    try {
      await this.saveConversation(c);
      return { ok: true };
    } catch (e) {
      set(!aborting);
      return { ok: false, why: errorText(e) };
    }
  }

  // --- the daemon's end (§10) ---------------------------------------------------------

  /** Refuse new runs and aborts, wait for the runs and aborts taken before
   * to be answered, and close every process's standard input: a turn under
   * way goes on to its end, and the next daemon reads it. No signal of the
   * shutdown's own, no wait for a process's end but an abort's. From here on
   * the processes' output and ends are the next daemon's to read and record,
   * this one's none, so the two never record the same conversation at once;
   * the reads and records already under way are waited for, and the
   * conversations' records are on disk when this resolves, before the daemon
   * lock is released (§10). */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.survivorTimer);
    this.survivorTimer = undefined;
    // In the same turn as the flag, before the first await: no read that
    // records or delivers starts from here (a run's start reads the output
    // for agy's init alone).
    for (const c of this.conversations.values()) c.tail?.stop();
    // A run taken goes on to its answer: its process started, its request
    // recorded and written, or refused. What it starts is a process and its
    // writes alone, no read that records or delivers (adoptRunDir), and the
    // standard input of a process it started is closed below with the
    // others'. An abort taken goes on to its answer too: its signal sent, or
    // refused, before the daemon lock is released, and its mark on disk.
    await Promise.allSettled(this.taking);
    for (const c of this.conversations.values()) {
      const live = c.live;
      if (live === undefined) continue;
      try {
        await live.proc.stdin.end();
      } catch {
        // Already closed: the process ended.
      }
    }
    // None of the reads and records starts from here (the tails stopped,
    // runTrackedUnlessShuttingDown); a read under way hands each line it read
    // on, and is waited for, so the record's read point is past what was
    // delivered.
    await Promise.allSettled([
      ...[...this.conversations.values()].flatMap((c) =>
        c.tail !== undefined ? [c.tail.idle()] : [],
      ),
      ...this.recording,
    ]);
    for (const c of this.conversations.values())
      if (c.live !== undefined) await this.saveConversation(c);
  }

  /** The conversations whose output is read as it grows, to be recorded and
   * delivered (for tests): none from the shutdown on (§10). */
  readingConversations(): string[] {
    const agyids: string[] = [];
    for (const c of this.conversations.values())
      if (c.tail?.started === true) agyids.push(c.record.agyid);
    return agyids;
  }

  /** How many runs and aborts taken are not yet answered (for tests): what
   * the shutdown waits for before it closes the processes' standard input
   * (§10). */
  unansweredCount(): number {
    return this.taking.size;
  }

  /** The processes the daemon holds the standard input of and that have not
   * exited (for tests and the log). One that exited after the shutdown began
   * stays the conversation's, its end left to the next daemon (§10). */
  livePids(): number[] {
    const pids: number[] = [];
    for (const c of this.conversations.values())
      if (c.live !== undefined && !c.live.gone) pids.push(c.live.proc.pid);
    return pids;
  }
}

/** What a request that ended without a result says (§7, §10). */
function endText(r: RequestRecord): string {
  const why =
    r.end === "unconfirmed_write"
      ? "agy に書けたか確かめられなかった。会話の最後の応答を status で見てから、要れば run し直す (同じ依頼が 2 度頼まれることになりうる)"
      : r.end === "aborted_unstarted"
        ? "abort で処理されなかった"
        : "応答せずに終わった";
  return r.end_text !== undefined ? `${why} (${r.end_text})` : why;
}
