// agy's conversations in the daemon (DR-0066 §4〜§10, §14), with
// test/fake-agy.ts as `agy.command`: the real agy uses its quota.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import {
  type AgyAsker,
  type AgyDelivery,
  AgyConversations,
  type AgyDeps,
  type AgyProcessView,
  type AgyTo,
} from "../src/agy.ts";
import { hostProcessView } from "../src/agy-host-processes.ts";
import { AGY_OFFERED_SERIES, AgyModels } from "../src/agy-models.ts";
import { userTempDir } from "../src/user-temp-dir.ts";

const FAKE_AGY = fileURLToPath(new URL("./fake-agy.ts", import.meta.url));

/** One delivery the daemon asked for: where, under which mark, what. */
interface Delivered {
  to: AgyTo;
  mark: string;
  body: string;
}

/** The deliveries, awaited as they come (no time is waited on). */
class Deliveries {
  readonly got: Delivered[] = [];
  private waiters: { n: number; resolve: () => void }[] = [];
  answer: AgyDelivery = { delivered: true };

  /** A waiter is let go after the daemon took the answer in (a macrotask
   * later: what the daemon does with the answer before its next await is
   * then done), so a test reads what the delivery came to. */
  deliver = async (to: AgyTo, mark: string, body: string): Promise<AgyDelivery> => {
    this.got.push({ to, mark, body });
    const ready = this.waiters.filter((w) => this.got.length >= w.n);
    this.waiters = this.waiters.filter((w) => this.got.length < w.n);
    setImmediate(() => {
      for (const w of ready) w.resolve();
    });
    return this.answer;
  };

  /** Resolves once `n` deliveries have come. */
  until(n: number): Promise<void> {
    if (this.got.length >= n) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push({ n, resolve });
    return promise;
  }
}

const BodySchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.looseObject({
    seq: v.number(),
    status: v.optional(v.string()),
    response: v.optional(v.string()),
    error: v.optional(v.string()),
    finished_reason: v.optional(v.string()),
    usage: v.optional(v.record(v.string(), v.number())),
    usage_total: v.optional(v.record(v.string(), v.number())),
  }),
);
function body(d: Delivered | undefined) {
  return v.parse(BodySchema, d?.body ?? "");
}

/** A delivered request's end: its seq, and why it ended without a result,
 * without what agy said then (§7). */
function endOf(d: Delivered | undefined): { seq: number; why: string | undefined } {
  const got = body(d);
  return { seq: got.seq, why: got.error?.split(" (")[0] };
}

const StartSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    args: v.array(v.string()),
    env: v.array(v.string()),
    tmpdir: v.optional(v.string()),
    pid: v.number(),
  }),
);

/** The kept list of agy's models (§3). */
const KeptSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({ ids: v.array(v.string()), read_at: v.string() }),
);

/** The part of a conversation's record the §10 test rewrites. */
const RecordSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.looseObject({
    ended_runs: v.optional(v.record(v.string(), v.string())),
    process: v.optional(v.looseObject({ run: v.string() })),
  }),
);

/** Whether a conversation's record on disk marks its process as being
 * aborted (§4, §9). */
const AbortingSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.looseObject({
    process: v.optional(v.looseObject({ aborting: v.optional(v.boolean()) })),
  }),
);
function abortingOnDisk(agyid: string): boolean | undefined {
  return v.parse(
    AbortingSchema,
    fs.readFileSync(path.join(root, "state", "agy", agyid, "conversation.json"), "utf8"),
  ).process?.aborting;
}

/** The part of a request's record the §10 tests read. */
const RequestRecordSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.looseObject({
    end: v.optional(v.string()),
    delivered: v.optional(v.union([v.literal("yes"), v.looseObject({})])),
  }),
);

let root: string;
let workDir: string;
let sessionTmpdir: string;
let startLog: string;
let deliveries: Deliveries;
const made: AgyConversations[] = [];

beforeEach(() => {
  // Its real path: the paths agy is given are each also given as their real
  // path when it differs (§3), which the tests of that make a symlink for.
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-agy-test-")));
  workDir = path.join(root, "work");
  fs.mkdirSync(workDir);
  sessionTmpdir = path.join(root, "session-tmp");
  fs.mkdirSync(sessionTmpdir);
  startLog = path.join(root, "starts.jsonl");
  deliveries = new Deliveries();
});

afterEach(async () => {
  for (const proc of outside.splice(0)) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
  const left = made.splice(0);
  // As a daemon ends: the output reads stop, so a next daemon's reading on
  // (§10) writes nothing once the test is over.
  for (const conversations of left) await conversations.shutdown();
  for (const conversations of left) {
    for (const pid of conversations.livePids()) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  // What is still under way in them is done before the state dir goes (a
  // daemon shut down records no process's end, §10), so nothing is written
  // into it after.
  for (const conversations of left) await conversations.endsRecorded();
  fs.rmSync(root, { recursive: true, force: true });
});

function starts() {
  if (!fs.existsSync(startLog)) return [];
  return fs
    .readFileSync(startLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => v.parse(StartSchema, line));
}

const FAKE_CONFIG = {
  command: [process.execPath, FAKE_AGY],
  clean_env: ["CLAUDE*", "ANTHROPIC_*", "AI_AGENT"],
  keep_env: ["CLAUDE_CONFIG_DIR"],
} as const;

/** agy under a shell that does not exec it (A21): `agy.command` may be
 * one, and the daemon reaches agy's body through the process group (Q23). */
const WRAPPED_CONFIG: AgyDeps["config"] = {
  ...FAKE_CONFIG,
  command: ["/bin/sh", "-c", '"$0" "$@"; exit $?', process.execPath, FAKE_AGY],
};

/** Processes a test started outside the daemon, stopped after it. */
const outside: ReturnType<typeof Bun.spawn>[] = [];

/** An agy that holds conversation `agyid` open, started outside ccmsg (as a
 * person's terminal would, §6). */
function startOutside(agyid: string) {
  const proc = Bun.spawn(
    [process.execPath, FAKE_AGY, "--input-format", "stream-json", "--conversation", agyid],
    {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  outside.push(proc);
  return proc;
}

/** Resolves once `ready` says so, looked at every 10 ms: what is looked at
 * (a file another process appends to) tells no one when it changes. */
async function waitFor(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

/** A daemon's log, and the lines awaited in it. */
class Log {
  readonly lines: string[] = [];
  private waiters: { match: string; resolve: () => void }[] = [];
  info = (msg: string): void => {
    this.lines.push(msg);
    const ready = this.waiters.filter((w) => msg.includes(w.match));
    this.waiters = this.waiters.filter((w) => !msg.includes(w.match));
    for (const w of ready) w.resolve();
  };
  error = (msg: string): void => {
    this.lines.push(msg);
  };
  /** Resolves once a line holding `match` is logged. */
  until(match: string): Promise<void> {
    if (this.lines.some((l) => l.includes(match))) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push({ match, resolve });
    return promise;
  }
}

/** A conversation whose process ended under a first daemon, read by a
 * second one made of `over`. */
async function endedConversation(over: Partial<AgyDeps> & { env?: Record<string, string> } = {}) {
  const first = conversations();
  const taken = await newRun(first, "a");
  await deliveries.until(1);
  await first.shutdown();
  await waitGone(starts()[0]?.pid ?? 0);
  await first.endsRecorded();
  const second = conversations(over);
  await second.load();
  return { taken, second };
}

/** Where the list of agy's models is kept (§3). */
function modelsFile(): string {
  return path.join(root, "state", "agy-models.json");
}

/** The list of agy's models of the stand-in, kept in the state dir. */
function models(
  over: {
    env?: Record<string, string>;
    config?: AgyDeps["config"];
    offered?: readonly string[] | "all";
  } = {},
): AgyModels {
  return new AgyModels({
    file: modelsFile(),
    config: "config" in over ? over.config : FAKE_CONFIG,
    // Every series of the fixture unless a test says, so the tests reach
    // those the daemon does not offer (flash, pro-orchestrator, oss-120b) for
    // their efforts.
    offered: over.offered ?? "all",
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, ...over.env },
    now: () => Date.now(),
    log: { info: () => {}, error: () => {} },
  });
}

function conversations(
  over: Partial<AgyDeps> & { env?: Record<string, string> } = {},
): AgyConversations {
  const { env, ...rest } = over;
  const config = "config" in over ? over.config : FAKE_CONFIG;
  const made1 = new AgyConversations({
    dir: path.join(root, "state", "agy"),
    config,
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_AGY_LOG: startLog, ...env },
    now: () => Date.now(),
    log: { info: () => {}, error: () => {} },
    deliver: deliveries.deliver,
    wrote: () => {},
    recorded: () => {},
    processes: hostProcessView(),
    models: models({ config, ...(env !== undefined ? { env } : {}) }),
    ...rest,
  });
  made.push(made1);
  return made1;
}

/** The session `sid` (and its subagent `agentId`) asking a run: its project
 * directory is workDir and its `$TMPDIR` sessionTmpdir. */
function asker(sid: string, agentId?: string): AgyAsker {
  return {
    sid,
    ...(agentId !== undefined ? { agentId } : {}),
    cwd: workDir,
    tmpdir: sessionTmpdir,
  };
}

async function newRun(c: AgyConversations, prompt = "hello", extra: object = {}) {
  const run = await c.run(asker("sid-1"), { prompt, description: "d", model: "flash", ...extra });
  if (!run.ok) throw new Error(`run refused: ${run.code} ${run.msg}`);
  return run.value;
}

/** The files the conversation's directory holds, below it. */
function filesOf(agyid: string): string[] {
  const dir = path.join(root, "state", "agy", agyid);
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

async function waitGone(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const check = (): void => {
      try {
        process.kill(pid, 0);
        setImmediate(check);
      } catch {
        resolve();
      }
    };
    check();
  });
}

describe("run (§6)", () => {
  test("a new conversation: agy's own id, seq 1, the response appended under the mark", async () => {
    const c = conversations();
    const taken = await newRun(c);
    expect(taken.seq).toBe(1);
    expect(taken.ahead).toBe(0);
    expect(taken.agyid).toStartWith("fake-");
    await deliveries.until(1);
    const [d] = deliveries.got;
    expect(d?.to).toEqual({ sid: "sid-1" });
    expect(d?.mark).toBe(`agyid:${taken.agyid} から:`);
    expect(body(d)).toEqual({
      seq: 1,
      at: expect.any(String),
      status: "SUCCESS",
      response: "echo:hello",
    });
  });

  test("each line of agy's output is told to what follows the conversation's transcript", async () => {
    const wrote: string[] = [];
    const c = conversations({ wrote: (agyid) => wrote.push(agyid) });
    const taken = await newRun(c);
    await deliveries.until(1);
    // The turn's step_update and its result (the start reads init itself).
    expect(wrote).toEqual([taken.agyid, taken.agyid]);
  });

  test("agy is started with stream-json, full permission, and the one model id of the series and the effort, medium when none is written, without --effort (§2, K2)", async () => {
    const c = conversations();
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    const a = await newRun(c, "a");
    const b = await newRun(c, "b", {
      effort: "low",
      dirs: [
        { path: workDir, write: true },
        { path: other, write: true },
      ],
    });
    const [first, second] = starts();
    expect(first?.args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-3.8-flash-medium",
      "--add-dir",
      a.tmpdir ?? "",
    ]);
    expect(second?.args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-3.8-flash-low",
      "--add-dir",
      other,
      "--add-dir",
      b.tmpdir ?? "",
    ]);
  });

  test("agy does not inherit the session's CLAUDE*, ANTHROPIC_* and AI_AGENT; CLAUDE_CONFIG_DIR stays", async () => {
    const c = conversations({
      env: {
        CLAUDE_CODE_SESSION_ID: "s",
        ANTHROPIC_API_KEY: "k",
        AI_AGENT: "claude",
        CLAUDE_CONFIG_DIR: "/c",
      },
    });
    await newRun(c);
    const env = starts()[0]?.env ?? [];
    expect(env).not.toContain("CLAUDE_CODE_SESSION_ID");
    expect(env).not.toContain("ANTHROPIC_API_KEY");
    expect(env).not.toContain("AI_AGENT");
    expect(env).toContain("CLAUDE_CONFIG_DIR");
  });

  test("runs of one conversation go to its one process in order, even when asked at once (§6, A3)", async () => {
    const c = conversations();
    const first = await newRun(c, "sleep:200:one");
    const more = await Promise.all(
      ["two", "three"].map((prompt) =>
        c.run(asker("sid-2", "agent-1"), { agyid: first.agyid, prompt }),
      ),
    );
    expect(more.map((m) => (m.ok ? [m.value.seq, m.value.ahead] : m.code))).toEqual([
      [2, 1],
      [3, 2],
    ]);
    await deliveries.until(3);
    expect(starts()).toHaveLength(1);
    expect(deliveries.got.map((d) => [d.to, body(d).response])).toEqual([
      [{ sid: "sid-1" }, "echo:sleep:200:one"],
      [{ sid: "sid-2", agentId: "agent-1" }, "echo:two"],
      [{ sid: "sid-2", agentId: "agent-1" }, "echo:three"],
    ]);
  });

  test("refusals start nothing: no agy section, an unknown agyid, a dirs entry the host cannot keep, a cwd that is not a directory", async () => {
    const none = conversations({ config: undefined });
    const a = await none.run(asker("s"), { prompt: "p", description: "d", model: "flash" });
    expect(a.ok ? "ok" : a.code).toBe("agy_not_configured");
    const c = conversations();
    const b = await c.run(asker("s"), { agyid: "never-seen", prompt: "p" });
    expect(b.ok ? "ok" : b.code).toBe("agy_unknown_conversation");
    for (const dirs of [
      [{ path: workDir, write: false }],
      [{ path: workDir, write: true, containerpath: "/w" }],
    ]) {
      const d = await c.run(asker("s"), { prompt: "p", description: "d", model: "flash", dirs });
      expect(d.ok ? "ok" : d.code).toBe("agy_dirs_unsupported");
    }
    const e = await c.run(asker("s"), {
      prompt: "p",
      description: "d",
      model: "flash",
      cwd: path.join(root, "none"),
    });
    expect(e.ok ? "ok" : e.code).toBe("invalid_args");
    expect(starts()).toHaveLength(0);
  });

  test("agy that fails before init: not started, with what agy said (A23)", async () => {
    const c = conversations({ env: { FAKE_AGY_MODE: "fail_before_init" } });
    const run = await c.run(asker("s"), { prompt: "p", description: "d", model: "flash" });
    expect(run.ok).toBe(false);
    if (!run.ok) {
      expect(run.code).toBe("agy_not_started");
      expect(run.msg).toContain("authentication failed or timed out");
      expect(run.msg).toContain("authentication required");
    }
    expect(c.livePids()).toEqual([]);
  });

  test("no init within the wait: the start is stopped and refused", async () => {
    const c = conversations({ env: { FAKE_AGY_MODE: "no_init" }, initWaitMs: 300 });
    const run = await c.run(asker("s"), { prompt: "p", description: "d", model: "flash" });
    expect(run.ok ? "ok" : run.code).toBe("agy_not_started");
    // The group was sent SIGTERM: the stand-in ends.
    await waitGone(starts()[0]?.pid ?? 0);
  });
});

// The conversation's own TMPDIR (§2): made by the daemon under the asking
// session's $TMPDIR, given to every process of the conversation, and named in
// the answer of the run that started it.
describe("agy's TMPDIR (§2)", () => {
  /** The entries of the session's $TMPDIR the daemon made. */
  function madeUnderSession(): string[] {
    return fs.readdirSync(sessionTmpdir).map((name) => path.join(sessionTmpdir, name));
  }

  test("a new conversation's own directory, under the session's TMPDIR and the owner's alone, is agy's TMPDIR and is in the answer", async () => {
    const c = conversations();
    const taken = await newRun(c);
    const made = madeUnderSession();
    expect(made).toHaveLength(1);
    expect(path.basename(made[0] ?? "")).toStartWith("agy-");
    expect(taken.tmpdir).toBe(made[0]);
    expect(fs.statSync(taken.tmpdir ?? "").mode & 0o777).toBe(0o700);
    expect(starts()[0]?.tmpdir).toBe(taken.tmpdir);
    // Each new conversation has its own.
    const other = await newRun(c, "b");
    expect(other.tmpdir).not.toBe(taken.tmpdir);
    expect(madeUnderSession().sort()).toEqual([taken.tmpdir ?? "", other.tmpdir ?? ""].sort());
  });

  test("a run that goes on uses the same directory and does not name it; one gone is made again", async () => {
    const first = conversations();
    // The first request's turn is still under way when the second is written.
    const taken = await newRun(first, "sleep:300:a");
    const more = await first.run(asker("sid-2"), { agyid: taken.agyid, prompt: "b" });
    expect(more.ok ? more.value : more.code).toEqual({
      ok: true,
      agyid: taken.agyid,
      seq: 2,
      ahead: 1,
    });
    await deliveries.until(2);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    // The session it was made under ended and its TMPDIR went.
    fs.rmSync(sessionTmpdir, { recursive: true });
    const second = conversations();
    await second.load();
    const resumed = await second.run(
      { sid: "sid-3", cwd: workDir, tmpdir: path.join(root, "another-session") },
      { agyid: taken.agyid, prompt: "c" },
    );
    expect(resumed.ok ? resumed.value : resumed.code).toEqual({
      ok: true,
      agyid: taken.agyid,
      seq: 3,
      ahead: 0,
    });
    expect(starts().map((st) => st.tmpdir)).toEqual([taken.tmpdir, taken.tmpdir]);
    expect(fs.statSync(taken.tmpdir ?? "").isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(root, "another-session"))).toBe(false);
  });

  test("a record kept without a TMPDIR gets one under the asking session's at its next process", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    const file = path.join(root, "state", "agy", taken.agyid, "conversation.json");
    const { tmpdir: _tmpdir, ...record } = v.parse(
      v.pipe(v.string(), v.parseJson(), v.looseObject({ tmpdir: v.optional(v.string()) })),
      fs.readFileSync(file, "utf8"),
    );
    fs.writeFileSync(file, JSON.stringify(record));
    const asking = path.join(root, "asking-session");
    const second = conversations();
    await second.load();
    const resumed = await second.run(
      { sid: "sid-3", cwd: workDir, tmpdir: asking },
      { agyid: taken.agyid, prompt: "b" },
    );
    expect(resumed.ok ? resumed.value.seq : resumed.code).toBe(2);
    const given = starts()[1]?.tmpdir ?? "";
    expect(path.dirname(given)).toBe(asking);
    expect(fs.readFileSync(file, "utf8")).toContain(JSON.stringify(given));
  });

  test("a session without a TMPDIR: the directory is made under the temp place the daemon gives what it starts", async () => {
    const c = conversations();
    const run = await c.run(
      { sid: "s", cwd: workDir },
      { prompt: "p", description: "d", model: "flash" },
    );
    if (!run.ok) throw new Error(`run refused: ${run.code} ${run.msg}`);
    const made = run.value.tmpdir ?? "";
    try {
      expect(path.dirname(made)).toBe(path.resolve(userTempDir() ?? os.tmpdir()));
      expect(path.basename(made)).toStartWith("agy-");
      expect(starts()[0]?.tmpdir).toBe(made);
    } finally {
      await c.shutdown();
      await waitGone(starts()[0]?.pid ?? 0);
      fs.rmSync(made, { recursive: true, force: true });
    }
  });

  test("a directory that cannot be made: refused, and agy is not started", async () => {
    const notADir = path.join(root, "a-file");
    fs.writeFileSync(notADir, "");
    const c = conversations();
    const run = await c.run(
      { sid: "s", cwd: workDir, tmpdir: notADir },
      { prompt: "p", description: "d", model: "flash" },
    );
    expect(run.ok ? "ok" : [run.code, run.msg]).toEqual([
      "agy_tmpdir_unavailable",
      expect.stringContaining(notADir),
    ]);
    expect(starts()).toHaveLength(0);
  });

  test("a run that goes on whose directory cannot be made again: refused, and agy is not started", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    // Where the directory was is now under a file.
    fs.rmSync(sessionTmpdir, { recursive: true });
    fs.writeFileSync(sessionTmpdir, "");
    const second = conversations();
    await second.load();
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? "ok" : [run.code, run.msg]).toEqual([
      "agy_tmpdir_unavailable",
      expect.stringContaining(taken.tmpdir ?? ""),
    ]);
    expect(starts()).toHaveLength(1);
  });

  test("a start that fails leaves no directory behind", async () => {
    const c = conversations({ env: { FAKE_AGY_MODE: "fail_before_init" } });
    const run = await c.run(asker("s"), { prompt: "p", description: "d", model: "flash" });
    expect(run.ok ? "ok" : run.code).toBe("agy_not_started");
    expect(starts()[0]?.tmpdir).toStartWith(sessionTmpdir);
    expect(madeUnderSession()).toEqual([]);
  });
});

describe("agy's models (§3, K2)", () => {
  /** The ids the stand-in's `agy models` prints, from a file a test rewrites. */
  function listing(ids: readonly string[]): Record<string, string> {
    const file = path.join(root, "model-ids");
    fs.writeFileSync(file, ids.join("\n"));
    return { FAKE_AGY_MODELS: file, FAKE_AGY_MODELS_LOG: path.join(root, "models.log") };
  }
  function modelReads(): number {
    const log = path.join(root, "models.log");
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").length - 1 : 0;
  }

  test("an effort the series has not starts agy at the nearest it has (kawaz 2026-11-29)", async () => {
    const c = conversations();
    await newRun(c, "a", { model: "carbon", effort: "xhigh" });
    const st = starts()[0];
    expect(st?.args[st.args.indexOf("--model") + 1]).toBe("gemini-4-carbon-high");
    expect(st?.args).not.toContain("--effort");
  });

  test("a series agy does not list is refused, naming the ones it does", async () => {
    const c = conversations({ env: listing(["gemini-4-carbon-low", "claude-opus-5-5-high"]) });
    const run = await c.run(asker("s"), { prompt: "p", description: "d", model: "neon" });
    expect(run.ok ? "ok" : [run.code, run.msg]).toEqual([
      "invalid_args",
      "model neon は agy の一覧に無い。carbon / opus のどれかにする",
    ]);
    expect(starts()).toHaveLength(0);
  });

  test("without an effort: medium, or a series' one effort, or none for a series without", async () => {
    const c = conversations({
      env: listing(["gemini-4-carbon-low", "gemini-pro-orchestrator", "gpt-oss-120b-medium"]),
    });
    for (const model of ["carbon", "pro-orchestrator", "oss-120b"]) await newRun(c, "a", { model });
    const ids = starts().map((st) => st.args[st.args.indexOf("--model") + 1]);
    expect(ids).toEqual(["gemini-4-carbon-low", "gemini-pro-orchestrator", "gpt-oss-120b-medium"]);
    await newRun(c, "b", { model: "pro-orchestrator", effort: "high" });
    const st = starts().at(-1);
    expect(st?.args[st.args.indexOf("--model") + 1]).toBe("gemini-pro-orchestrator");
  });

  test("the list is read once, kept, and read again before a series it has not is refused", async () => {
    const env = listing(["gemini-4-carbon-low"]);
    const c = conversations({ env });
    await newRun(c, "a", { model: "carbon" });
    expect(modelReads()).toBe(1);
    await newRun(c, "b", { model: "carbon" });
    expect(modelReads()).toBe(1);
    expect(fs.readFileSync(modelsFile(), "utf8")).toContain("gemini-4-carbon-low");
    listing(["gemini-4-carbon-low", "gemini-5-neon-high"]);
    await newRun(c, "c", { model: "neon", effort: "high" });
    expect(modelReads()).toBe(2);
    expect(starts().at(-1)?.args).toContain("gemini-5-neon-high");
  });

  test("a list that cannot be read: the kept one is used, and with none kept agy is not used", async () => {
    const failing = { FAKE_AGY_MODELS_MODE: "fail" };
    const none = conversations({ env: failing });
    const refused = await none.run(asker("s"), { prompt: "p", description: "d", model: "flash" });
    expect(refused.ok ? "ok" : [refused.code, refused.msg]).toEqual([
      "agy_models_unavailable",
      expect.stringContaining("authentication required"),
    ]);
    expect(starts()).toHaveLength(0);
    fs.mkdirSync(path.dirname(modelsFile()), { recursive: true });
    fs.writeFileSync(
      modelsFile(),
      JSON.stringify({ ids: ["gemini-3.8-flash-low"], read_at: "2026-11-29T00:00:00.000Z" }),
    );
    const list = models({ env: failing });
    await list.load();
    const kept = conversations({ env: failing, models: list });
    await newRun(kept, "a", { model: "flash" });
    expect(starts()[0]?.args).toContain("gemini-3.8-flash-low");
  });

  test("load answers from the kept list while it reads agy models, and keeps what that gives", async () => {
    const env = listing(["claude-opus-6-high"]);
    fs.mkdirSync(path.join(root, "state"), { recursive: true });
    fs.writeFileSync(
      modelsFile(),
      JSON.stringify({ ids: ["claude-opus-5-5-high"], read_at: "2026-11-29T00:00:00.000Z" }),
    );
    const list = models({ env });
    await list.load();
    expect([...((await list.list())?.keys() ?? [])]).toEqual(["opus"]);
    await list.read();
    expect(modelReads()).toBe(1);
    expect(v.parse(KeptSchema, fs.readFileSync(modelsFile(), "utf8")).ids).toEqual([
      "claude-opus-6-high",
    ]);
  });

  test("no agy section: no list, and agy is not configured", async () => {
    const list = models({ config: undefined });
    await list.load();
    expect(await list.list()).toBeUndefined();
    expect(list.missing()).toBe("config に agy の節が無い");
  });
});

describe("a conversation without a process (§6, §10)", () => {
  test("goes on in a new process started with --conversation and the record's model id (K4)", async () => {
    const first = conversations();
    const taken = await newRun(first, "a", { effort: "high" });
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    const second = conversations();
    await second.load();
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? run.value.seq : run.code).toBe(2);
    await deliveries.until(2);
    const resumed = starts()[1]?.args ?? [];
    expect(resumed).toContain("--conversation");
    expect(resumed).toContain(taken.agyid);
    const at = resumed.indexOf("--model");
    expect(resumed.slice(at, at + 2)).toEqual(["--model", "gemini-3.8-flash-high"]);
    expect(resumed).not.toContain("--effort");
  });

  // A record kept before the model ids were made of a series: its model and
  // the effort beside it, both given again.
  test("a record of a model and an effort beside it goes on with both (K4)", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    // What the first daemon still does is done before the record is
    // rewritten: it records no end after its shutdown (§10), and the record
    // keeps the process for the second to find ended.
    await first.endsRecorded();
    const file = path.join(root, "state", "agy", taken.agyid, "conversation.json");
    const record = v.parse(RecordSchema, fs.readFileSync(file, "utf8"));
    fs.writeFileSync(
      file,
      JSON.stringify({ ...record, model: "gemini-3.8-flash", effort: "high" }),
    );
    const second = conversations();
    await second.load();
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? run.value.seq : run.code).toBe(2);
    await deliveries.until(2);
    const resumed = starts()[1]?.args ?? [];
    const at = resumed.indexOf("--model");
    expect(resumed.slice(at, at + 4)).toEqual(["--model", "gemini-3.8-flash", "--effort", "high"]);
    const status = await second.status("s", { agyid: taken.agyid, verbose: true });
    expect(status.ok ? status.value : status.code).toMatchObject({
      model: "flash",
      effort: "high",
    });
  });

  test("a resume whose init names another conversation is stopped and refused (A1)", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    const second = conversations({ env: { FAKE_AGY_MODE: "other_id" } });
    await second.load();
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? "ok" : run.code).toBe("agy_conversation_mismatch");
  });

  // A daemon taking over reads on while the one before it may still be
  // writing a record: only the writes of processes gone are cleared.
  test("load removes the left writes of processes gone and keeps a running one's", async () => {
    const writing = path.join(root, "state", "agy", ".writing");
    fs.mkdirSync(writing, { recursive: true });
    const running = `x_conversation.json.${String(process.pid)}-0a0b0c0d.tmp`;
    const gone = "y_conversation.json.2147483646-0a0b0c0d.tmp";
    const unnamed = "z_conversation.json.tmp";
    for (const name of [running, gone, unnamed]) fs.writeFileSync(path.join(writing, name), "{}");
    await conversations().load();
    expect(fs.readdirSync(writing)).toEqual([running]);
  });
});

describe("responses (§7)", () => {
  test("a response of 4096 bytes or more is kept in a file and delivered as its path (Q7)", async () => {
    const c = conversations();
    const taken = await newRun(c, "big:4096");
    await deliveries.until(1);
    const response = body(deliveries.got[0]).response ?? "";
    expect(response).toMatch(/^output is 4096 bytes, file: \//);
    const file = response.replace(/^output is 4096 bytes, file: /, "");
    expect(fs.readFileSync(file, "utf8")).toBe("x".repeat(4096));
    expect(file.startsWith(path.join(root, "state", "agy", taken.agyid))).toBe(true);
  });

  test("a response not delivered is not delivered again, and status names its seq", async () => {
    deliveries.answer = { delivered: false, reason: "not_running" };
    const c = conversations();
    const taken = await newRun(c, "a");
    await deliveries.until(1);
    const status = await c.status("sid-1", { agyid: taken.agyid });
    expect(status.ok && "undelivered" in status.value ? status.value.undelivered : null).toEqual([
      1,
    ]);
    expect(deliveries.got).toHaveLength(1);
  });

  test("verbose: the request's own usage (the difference from the result before, Q20) and the conversation's total", async () => {
    const c = conversations();
    const taken = await newRun(c, "a", { verbose: true });
    await deliveries.until(1);
    await c.run(asker("s"), { agyid: taken.agyid, prompt: "b", verbose: true });
    await deliveries.until(2);
    const second = body(deliveries.got[1]);
    expect(second.usage).toEqual({ input_tokens: 100, cache_read_tokens: 0 });
    expect(second.usage_total).toEqual({ input_tokens: 200, cache_read_tokens: 7 });
  });
});

describe("status (§8)", () => {
  test("process, pending, the latest result, and the details with verbose", async () => {
    const c = conversations();
    const taken = await newRun(c, "a", { effort: "low" });
    await deliveries.until(1);
    const one = await c.status("sid-1", { agyid: taken.agyid, verbose: true });
    expect(one.ok ? one.value : one.code).toMatchObject({
      agyid: taken.agyid,
      process: "running",
      pending: 0,
      undelivered: [],
      result: { seq: 1, status: "SUCCESS", response: "echo:a" },
      model: "flash",
      effort: "low",
      cwd: workDir,
      dirs: [
        { path: workDir, write: true },
        { path: taken.tmpdir, write: true },
      ],
      usage_total: { input_tokens: 100, cache_read_tokens: 7 },
    });
  });

  test("without an agyid: the asking session's conversations, newest first", async () => {
    const c = conversations();
    const a = await newRun(c, "a");
    const b = await newRun(c, "b");
    await c.run(asker("other-sid"), { prompt: "c", description: "d", model: "flash" });
    const list = await c.status("sid-1", null);
    expect(
      list.ok && "conversations" in list.value ? list.value.conversations.map((x) => x.agyid) : [],
    ).toEqual([b.agyid, a.agyid]);
  });

  // DR-0072 §17: 新しい会話の run の description を記録し、status の応答に含める。
  test("the name a new run gave is recorded and answered by status, with and without an agyid", async () => {
    const c = conversations();
    const run = await c.run(asker("sid-1"), {
      prompt: "a",
      description: "設計の確認",
      model: "flash",
    });
    if (!run.ok) throw new Error(`run refused: ${run.code} ${run.msg}`);
    const one = await c.status("sid-1", { agyid: run.value.agyid });
    expect(one.ok ? one.value : one.code).toMatchObject({ description: "設計の確認" });
    const list = await c.status("sid-1", null);
    expect(
      list.ok && "conversations" in list.value
        ? list.value.conversations.map((x) => [x.agyid, x.description])
        : [],
    ).toEqual([[run.value.agyid, "設計の確認"]]);
  });

  // DR-0072 §17: description を送らない旧 module の新しい会話は、名前の無い会話として受け付ける。
  test("a new run without a name (a module bundled before it) starts a conversation of no name", async () => {
    const c = conversations();
    const run = await c.run(asker("sid-1"), { prompt: "a", model: "flash" });
    if (!run.ok) throw new Error(`run refused: ${run.code} ${run.msg}`);
    const one = await c.status("sid-1", { agyid: run.value.agyid });
    expect(one.ok && "process" in one.value ? one.value.description : "refused").toBeUndefined();
  });

  // DR-0072 の追加の決定 2: 会話の記録を保存するたびに、開始したセッションと
  // プロセスの有無を知らせる (session status の配信と、子孫の木の監視の契機)。
  test("each save of a conversation's record tells who started it and whether it has a process", async () => {
    const told: Array<[string, string, boolean]> = [];
    const c = conversations({
      recorded: (agyid, sid, running) => told.push([agyid, sid, running]),
    });
    const taken = await newRun(c);
    expect(told.at(-1)).toEqual([taken.agyid, "sid-1", true]);
  });
});

describe("abort (§9)", () => {
  test("no turn: nothing is sent", async () => {
    let sent = 0;
    const view: AgyProcessView = {
      ...hostProcessView(),
      interrupt: async () => {
        sent += 1;
        return { sent: true };
      },
    };
    const c = conversations({ processes: view });
    const taken = await newRun(c, "a");
    await deliveries.until(1);
    const aborted = await c.abort(taken.agyid);
    expect(aborted.ok ? aborted.value.outcome : aborted.code).toBe("no_turn");
    expect(sent).toBe(0);
  });

  // Q23: the daemon's own process gets SIGINT through its process group,
  // which reaches agy's body under a shell that does not exec it (A21).
  test("a turn under way, agy under a shell that does not exec it: its process group gets SIGINT, interrupted for the running request, not processed for the one behind it", async () => {
    const c = conversations({ config: WRAPPED_CONFIG });
    const taken = await newRun(c, "sleep:5000:a");
    // The process the daemon holds is the shell, not agy's body.
    expect(c.livePids()).not.toContain(starts()[0]?.pid);
    await c.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    const aborted = await c.abort(taken.agyid);
    expect(aborted.ok ? [aborted.value.outcome, aborted.value.detail] : aborted.code).toEqual([
      "aborted",
      expect.stringContaining("続きは run で頼む"),
    ]);
    await deliveries.until(2);
    expect(body(deliveries.got[0])).toMatchObject({
      seq: 1,
      status: "ERROR",
      finished_reason: "interrupted",
    });
    expect(body(deliveries.got[1]).error).toContain("abort で処理されなかった");
    // The conversation goes on in a new process.
    const more = await c.run(asker("s"), { agyid: taken.agyid, prompt: "c" });
    expect(more.ok ? more.value.seq : more.code).toBe(3);
    await deliveries.until(3);
    expect(body(deliveries.got[2])).toMatchObject({ seq: 3, response: "echo:c" });
    expect(starts()).toHaveLength(2);
  });

  test("a signal the view did not send: unconfirmed, saying why and what to do, and the turn goes on", async () => {
    const view: AgyProcessView = {
      ...hostProcessView(),
      interrupt: async () => ({ sent: false, why: "pid 1 はもう居ない" }),
    };
    const c = conversations({ processes: view });
    const taken = await newRun(c, "sleep:300:a");
    const aborted = await c.abort(taken.agyid);
    expect(aborted.ok ? [aborted.value.outcome, aborted.value.detail] : aborted.code).toEqual([
      "unconfirmed",
      expect.stringContaining("中断の信号を送っていない: pid 1 はもう居ない"),
    ]);
    expect(aborted.ok ? aborted.value.detail : "").toContain("status");
    await deliveries.until(1);
    expect(body(deliveries.got[0]).status).toBe("SUCCESS");
  });

  test("a turn that does not end within the wait: unconfirmed", async () => {
    const view: AgyProcessView = {
      ...hostProcessView(),
      interrupt: async () => ({ sent: true }),
    };
    const c = conversations({ processes: view, abortWaitMs: 50 });
    const taken = await newRun(c, "sleep:400:a");
    const aborted = await c.abort(taken.agyid);
    expect(aborted.ok ? [aborted.value.outcome, aborted.value.detail] : aborted.code).toEqual([
      "unconfirmed",
      expect.stringContaining("止まったと確かめられなかった"),
    ]);
  });

  test("an abort whose signal did not go leaves the mark of an earlier abort whose signal went: the requests the process leaves without a result end as not processed by the abort", async () => {
    // The first abort's signal is taken as sent but arrives late (sent below,
    // after both aborts answered); the second's does not go.
    let calls = 0;
    const view: AgyProcessView = {
      ...hostProcessView(),
      interrupt: async () => {
        calls += 1;
        return calls === 1 ? { sent: true } : { sent: false, why: "ps を読めなかった" };
      },
    };
    const c = conversations({ processes: view, abortWaitMs: 50 });
    const taken = await newRun(c, "sleep:5000:a");
    await c.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    const first = await c.abort(taken.agyid);
    const second = await c.abort(taken.agyid);
    const onDisk = abortingOnDisk(taken.agyid);
    process.kill(-(starts()[0]?.pid ?? 0), "SIGINT");
    await deliveries.until(2);
    expect({
      first: first.ok ? first.value.outcome : first.code,
      second: second.ok ? second.value.detail?.split(":")[0] : second.code,
      onDisk,
      seq2: endOf(deliveries.got[1]),
    }).toEqual({
      first: "unconfirmed",
      second: "中断の信号を送っていない",
      onDisk: true,
      seq2: { seq: 2, why: "abort で処理されなかった" },
    });
  });

  test("an abort whose signal did not go takes its own mark off: the record on disk has none, and the requests left by a process that ends for another reason end as ended without a response", async () => {
    const view: AgyProcessView = {
      ...hostProcessView(),
      interrupt: async () => ({ sent: false, why: "ps を読めなかった" }),
    };
    const c = conversations({ processes: view });
    const taken = await newRun(c, "sleep:5000:a");
    await c.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    const aborted = await c.abort(taken.agyid);
    const onDisk = abortingOnDisk(taken.agyid);
    // Not an abort's: agy ends by a signal it does not answer.
    process.kill(-(starts()[0]?.pid ?? 0), "SIGTERM");
    await deliveries.until(2);
    expect({
      outcome: aborted.ok ? aborted.value.outcome : aborted.code,
      onDisk,
      ends: deliveries.got.map((d) => endOf(d)),
    }).toEqual({
      outcome: "unconfirmed",
      onDisk: undefined,
      ends: [
        { seq: 1, why: "応答せずに終わった" },
        { seq: 2, why: "応答せずに終わった" },
      ],
    });
  });

  test("an abort whose mark cannot be saved sends no signal and leaves no mark in memory: the next abort saves the mark before its signal", async () => {
    const onDiskAtSignal: (boolean | undefined)[] = [];
    const host = hostProcessView();
    let agyid = "";
    const c = conversations({
      processes: {
        ...host,
        interrupt: async (mark) => {
          onDiskAtSignal.push(abortingOnDisk(agyid));
          return await host.interrupt(mark);
        },
      },
    });
    const taken = await newRun(c, "sleep:5000:a");
    agyid = taken.agyid;
    await c.run(asker("sid-1"), { agyid, prompt: "b" });
    // The conversation's directory not writable: its record cannot be saved
    // (a write lands by a rename into it).
    const dir = path.join(root, "state", "agy", agyid);
    fs.chmodSync(dir, 0o500);
    let first: Awaited<ReturnType<AgyConversations["abort"]>>;
    try {
      first = await c.abort(agyid);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    const signalsAfterFirst = onDiskAtSignal.length;
    const second = await c.abort(agyid);
    await deliveries.until(2);
    expect({
      first: first.ok ? first.value.detail?.split(":")[0] : first.code,
      signalsAfterFirst,
      second: second.ok ? second.value.outcome : second.code,
      onDiskAtSignal,
      seq2: endOf(deliveries.got[1]),
    }).toEqual({
      first: "中断の信号を送っていない",
      signalsAfterFirst: 0,
      second: "aborted",
      onDiskAtSignal: [true],
      seq2: { seq: 2, why: "abort で処理されなかった" },
    });
  });

  test("an abort is among what the shutdown waits for, from its taking to its answer", async () => {
    const asked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const view: AgyProcessView = {
      ...hostProcessView(),
      interrupt: async () => {
        asked.resolve();
        await gate.promise;
        return { sent: false, why: "ps を読めなかった" };
      },
    };
    const c = conversations({ processes: view });
    const taken = await newRun(c, "sleep:5000:a");
    const before = c.unansweredCount();
    const aborting = c.abort(taken.agyid);
    const atTaking = c.unansweredCount();
    await asked.promise;
    const atSignal = c.unansweredCount();
    gate.resolve();
    await aborting;
    expect({ before, atTaking, atSignal, after: c.unansweredCount() }).toEqual({
      before: 0,
      atTaking: 1,
      atSignal: 1,
      after: 0,
    });
  });
});

describe("the daemon's end and the next daemon (§10)", () => {
  test("a turn under way at shutdown goes on, and the next daemon delivers its response", async () => {
    // The first daemon, which in this test's process outlives its shutdown,
    // delivers to the same place: after its shutdown it delivers nothing
    // (§10), so what is delivered is the second's alone.
    const first = conversations();
    const taken = await newRun(first, "sleep:400:a");
    await first.shutdown();
    expect(deliveries.got).toHaveLength(0);
    const second = conversations({
      processes: { ...hostProcessView(), survivor: async () => "alive" },
    });
    await second.load();
    await deliveries.until(1);
    expect(body(deliveries.got[0])).toMatchObject({ seq: 1, response: "echo:sleep:400:a" });
    expect(deliveries.got[0]?.mark).toBe(`agyid:${taken.agyid} から:`);
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    await second.endsRecorded();
    expect(deliveries.got).toHaveLength(1);
  });

  test("after its shutdown, a daemon neither delivers nor records its processes' output and ends: the record of the next daemon, which reads on, stays the file's", async () => {
    // The first daemon, which in this test's process outlives its shutdown:
    // a delivery it made would be held until the second's record of the same
    // result is on disk, so what the first recorded after it would be the
    // file's last.
    const held = Promise.withResolvers<void>();
    const firstDelivered: string[] = [];
    const firstSaved: boolean[] = [];
    const first = conversations({
      deliver: async (_to, _mark, text) => {
        firstDelivered.push(text);
        await held.promise;
        return { delivered: true };
      },
      recorded: (_agyid, _createdBy, running) => {
        firstSaved.push(running);
      },
    });
    const taken = await newRun(first, "sleep:300:a");
    await first.shutdown();
    const savedByShutdown = firstSaved.length;
    const second = conversations({
      processes: { ...hostProcessView(), survivor: async () => "alive" },
    });
    await second.load();
    await deliveries.until(1);
    // The second's record of the result (the process kept, read past the
    // result) is on disk.
    await second.endsRecorded();
    await waitGone(starts()[0]?.pid ?? 0);
    held.resolve();
    // What the first does on the process's output and end, if anything.
    await first.endsRecorded();
    expect(firstDelivered).toEqual([]);
    expect(firstSaved.slice(savedByShutdown)).toEqual([]);
    expect(deliveries.got).toHaveLength(1);
    const record = v.parse(
      RecordSchema,
      fs.readFileSync(path.join(root, "state", "agy", taken.agyid, "conversation.json"), "utf8"),
    );
    expect(record.process).toBeDefined();
  });

  test("a response being delivered at shutdown is recorded, and the read past it, before the shutdown ends (§10: the records written before the lock goes)", async () => {
    const held = Promise.withResolvers<void>();
    const delivering = Promise.withResolvers<void>();
    const first = conversations({
      deliver: async (to, mark, text) => {
        delivering.resolve();
        await held.promise;
        return await deliveries.deliver(to, mark, text);
      },
    });
    const taken = await newRun(first, "a");
    await delivering.promise;
    const shut = first.shutdown();
    // Its standard input closed by the shutdown, the waiting process ends.
    await waitGone(starts()[0]?.pid ?? 0);
    held.resolve();
    await shut;
    const dir = path.join(root, "state", "agy", taken.agyid);
    const request = v.parse(
      RequestRecordSchema,
      fs.readFileSync(path.join(dir, "request-1.json"), "utf8"),
    );
    expect(request.delivered).toBe("yes");
    const record = v.parse(
      v.pipe(
        v.string(),
        v.parseJson(),
        v.looseObject({
          process: v.optional(v.looseObject({ run: v.string(), offset: v.number() })),
        }),
      ),
      fs.readFileSync(path.join(dir, "conversation.json"), "utf8"),
    );
    const output = fs.readFileSync(
      path.join(dir, record.process?.run ?? "", "stdout.jsonl"),
      "utf8",
    );
    const resultEnd = output.indexOf("\n", output.indexOf('"event":"result"')) + 1;
    expect(record.process?.offset).toBe(Buffer.byteLength(output.slice(0, resultEnd)));
  });

  test("the end of a process that ended before the shutdown, being delivered, is recorded before the shutdown ends: the open request's end and delivery, and the record without the process", async () => {
    const held = Promise.withResolvers<void>();
    const delivering = Promise.withResolvers<void>();
    const first = conversations({
      deliver: async (to, mark, text) => {
        // The end of the request the abort left unstarted (seq 2).
        if (v.parse(BodySchema, text).seq === 2) {
          delivering.resolve();
          await held.promise;
        }
        return await deliveries.deliver(to, mark, text);
      },
    });
    const taken = await newRun(first, "sleep:5000:a");
    await first.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    const aborted = await first.abort(taken.agyid);
    expect(aborted.ok ? aborted.value.outcome : aborted.code).toBe("aborted");
    await delivering.promise;
    let shutDown = false;
    const shut = first.shutdown().then(() => {
      shutDown = true;
    });
    // The end's delivery is held: the shutdown waits for it.
    expect(shutDown).toBe(false);
    held.resolve();
    await shut;
    const dir = path.join(root, "state", "agy", taken.agyid);
    const request = v.parse(
      RequestRecordSchema,
      fs.readFileSync(path.join(dir, "request-2.json"), "utf8"),
    );
    expect([request.end, request.delivered]).toEqual(["aborted_unstarted", "yes"]);
    const record = v.parse(
      RecordSchema,
      fs.readFileSync(path.join(dir, "conversation.json"), "utf8"),
    );
    expect(record.process).toBeUndefined();
  });

  test("a new conversation's run taken before the shutdown, still waiting for its init: the shutdown waits for its answer, then closes the standard input of the process it started, and records and delivers nothing after; the next daemon delivers the response", async () => {
    // What the first daemon records and delivers, and when its shutdown
    // ended: nothing of the first's comes after the shutdown, as nothing may
    // after the daemon lock is released (§10).
    const log = new Log();
    const happened: string[] = [];
    const first = conversations({
      log,
      env: { FAKE_AGY_INIT_DELAY_MS: "300" },
      recorded: () => {
        happened.push("saved");
      },
      deliver: async () => {
        happened.push("delivered");
        return { delivered: true };
      },
    });
    let answered = false;
    const running = first
      .run(asker("sid-1"), { prompt: "a", description: "d", model: "flash" })
      .finally(() => {
        answered = true;
      });
    // Started, its init not yet written.
    await log.until("agy: started pid");
    await first.shutdown();
    happened.push("shutdown ended");
    expect(answered).toBe(true);
    // The run's process started after the shutdown began: its output is read
    // by none of the first's.
    expect(first.readingConversations()).toEqual([]);
    const taken = await running;
    if (!taken.ok) throw new Error(`run refused: ${taken.code} ${taken.msg}`);
    const dir = path.join(root, "state", "agy", taken.value.agyid);
    const request = v.parse(
      v.pipe(v.string(), v.parseJson(), v.looseObject({ written: v.string() })),
      fs.readFileSync(path.join(dir, "request-1.json"), "utf8"),
    );
    expect(request.written).toBe("yes");
    // Its standard input closed by the shutdown, the process answers the
    // request written to it and ends.
    await waitGone(starts()[0]?.pid ?? 0);
    const second = conversations();
    await second.load();
    await deliveries.until(1);
    await second.endsRecorded();
    await first.endsRecorded();
    expect(happened.slice(happened.indexOf("shutdown ended"))).toEqual(["shutdown ended"]);
    expect(happened).not.toContain("delivered");
    expect(deliveries.got).toHaveLength(1);
    expect(body(deliveries.got[0])).toMatchObject({ seq: 1, response: "echo:a" });
    expect(deliveries.got[0]?.mark).toBe(`agyid:${taken.value.agyid} から:`);
  });

  test("a run of a conversation without a process, taken before the shutdown, still waiting for its init: the shutdown waits for its answer, then closes the standard input of the process it started, and records and delivers nothing after; the next daemon delivers the response", async () => {
    const log = new Log();
    const happened: string[] = [];
    const { taken, second } = await endedConversation({
      log,
      env: { FAKE_AGY_INIT_DELAY_MS: "300" },
      recorded: () => {
        happened.push("saved");
      },
      deliver: async () => {
        happened.push("delivered");
        return { delivered: true };
      },
    });
    let answered = false;
    const running = second.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" }).finally(() => {
      answered = true;
    });
    await log.until("agy: started pid");
    await second.shutdown();
    happened.push("shutdown ended");
    expect(answered).toBe(true);
    expect(second.readingConversations()).toEqual([]);
    const more = await running;
    expect(more.ok ? more.value.seq : `${more.code} ${more.msg}`).toBe(2);
    const dir = path.join(root, "state", "agy", taken.agyid);
    const request = v.parse(
      v.pipe(v.string(), v.parseJson(), v.looseObject({ written: v.string() })),
      fs.readFileSync(path.join(dir, "request-2.json"), "utf8"),
    );
    expect(request.written).toBe("yes");
    await waitGone(starts()[1]?.pid ?? 0);
    const third = conversations();
    await third.load();
    await deliveries.until(2);
    await third.endsRecorded();
    await second.endsRecorded();
    expect(happened.slice(happened.indexOf("shutdown ended"))).toEqual(["shutdown ended"]);
    expect(happened).not.toContain("delivered");
    expect(deliveries.got).toHaveLength(2);
    expect(body(deliveries.got[1])).toMatchObject({ seq: 2, response: "echo:b" });
  });

  test("the shutdown stops the reads of the conversations' output in the turn it is called in, before it waits for anything", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    expect(first.readingConversations()).toEqual([taken.agyid]);
    const shut = first.shutdown();
    expect(first.readingConversations()).toEqual([]);
    await shut;
  });

  test("a run taken before the shutdown, of a conversation whose process exited after the shutdown began (an abort's): refused as stopping, nothing written, and the next daemon delivers the turn's result alone", async () => {
    const first = conversations();
    const taken = await newRun(first, "sleep:5000:a");
    // In one turn: the abort is taken, the run waits behind it, and the
    // shutdown begins before the process the abort stops exits.
    const aborting = first.abort(taken.agyid);
    const running = first.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    const shut = first.shutdown();
    const aborted = await aborting;
    expect(aborted.ok ? aborted.value.outcome : aborted.code).toBe("aborted");
    const more = await running;
    expect(more.ok ? more.value.seq : more.code).toBe("agy_shutting_down");
    await shut;
    const dir = path.join(root, "state", "agy", taken.agyid);
    expect(fs.existsSync(path.join(dir, "request-2.json"))).toBe(false);
    await first.endsRecorded();
    expect(deliveries.got).toHaveLength(0);
    const second = conversations();
    await second.load();
    await deliveries.until(1);
    await second.endsRecorded();
    expect(deliveries.got).toHaveLength(1);
    expect(body(deliveries.got[0])).toMatchObject({
      seq: 1,
      status: "ERROR",
      error: "interrupted",
    });
  });

  test("an abort taken before the shutdown, of a turn under way: the shutdown waits for its answer, its SIGINT goes before the shutdown ends with the process marked as being aborted on disk, and the next daemon ends the request behind as not processed by the abort", async () => {
    // What the first daemon does, in order: nothing of the first's may come
    // after its shutdown ends, as nothing may after the daemon lock is
    // released (§10).
    const happened: string[] = [];
    const onDiskAtSignal: (boolean | undefined)[] = [];
    const host = hostProcessView();
    let agyid = "";
    const first = conversations({
      processes: {
        ...host,
        interrupt: async (mark) => {
          onDiskAtSignal.push(abortingOnDisk(agyid));
          const sent = await host.interrupt(mark);
          happened.push("signal");
          return sent;
        },
      },
    });
    const taken = await newRun(first, "sleep:5000:a");
    agyid = taken.agyid;
    await first.run(asker("sid-1"), { agyid, prompt: "b" });
    // In one turn: the abort is taken, and the shutdown begins before its
    // turn in the conversation comes.
    let answered = false;
    const aborting = first.abort(agyid).finally(() => {
      answered = true;
    });
    await first.shutdown();
    happened.push("shutdown ended");
    const answeredAtShutdownEnd = answered;
    const aborted = await aborting;
    // The abort's process has ended (its exit is what the abort waited for).
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    const deliveredByFirst = deliveries.got.length;
    const second = conversations();
    await second.load();
    await deliveries.until(2);
    await second.endsRecorded();
    expect({
      answeredAtShutdownEnd,
      happened,
      outcome: aborted.ok ? aborted.value.outcome : aborted.code,
      onDiskAtSignal,
      deliveredByFirst,
      seq1: body(deliveries.got[0]).finished_reason,
      seq2: endOf(deliveries.got[1]),
      delivered: deliveries.got.length,
    }).toEqual({
      answeredAtShutdownEnd: true,
      happened: ["signal", "shutdown ended"],
      outcome: "aborted",
      onDiskAtSignal: [true],
      deliveredByFirst: 0,
      seq1: "interrupted",
      seq2: { seq: 2, why: "abort で処理されなかった" },
      delivered: 2,
    });
  });

  test("an abort whose turn comes after the shutdown began, of a conversation whose process exited after it began (an earlier abort's): refused as stopping, and the next daemon ends the request behind as not processed by the earlier abort", async () => {
    const first = conversations();
    const taken = await newRun(first, "sleep:5000:a");
    await first.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    // In one turn: two aborts are taken, and the shutdown begins before the
    // process the first stops exits.
    const earlier = first.abort(taken.agyid);
    const later = first.abort(taken.agyid);
    await first.shutdown();
    const answers = await Promise.all([earlier, later]);
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    const second = conversations();
    await second.load();
    await deliveries.until(2);
    await second.endsRecorded();
    expect({
      answers: answers.map((a) => (a.ok ? a.value.outcome : a.code)),
      seq2: endOf(deliveries.got[1]),
    }).toEqual({
      answers: ["aborted", "agy_shutting_down"],
      seq2: { seq: 2, why: "abort で処理されなかった" },
    });
  });

  test("an abort whose turn comes after the shutdown began, of a conversation whose earlier daemon's process is in the record: refused as stopping, no signal, and the turn goes on to the next daemon", async () => {
    const first = conversations();
    const taken = await newRun(first, "sleep:1000:a");
    await first.shutdown();
    let signals = 0;
    const host = hostProcessView();
    const second = conversations({
      processes: {
        ...host,
        // Running at the load, however long the load takes beside the turn.
        survivor: async () => "alive",
        interrupt: async (mark) => {
          signals += 1;
          return await host.interrupt(mark);
        },
      },
      // An abort that signalled would wait this long for the result the
      // stopped reads never bring, and answer within the test's time.
      abortWaitMs: 50,
    });
    await second.load();
    const aborting = second.abort(taken.agyid);
    await second.shutdown();
    // The turn under way when the second's shutdown ended: none of its
    // results delivered by then, the second delivers nothing after (§10).
    const deliveredAtShutdownEnd = deliveries.got.length;
    const aborted = await aborting;
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    await second.endsRecorded();
    const third = conversations();
    await third.load();
    await deliveries.until(1);
    expect({
      outcome: aborted.ok ? aborted.value.outcome : aborted.code,
      signals,
      deliveredAtShutdownEnd,
      delivered: deliveries.got.length,
      seq1: body(deliveries.got[0]).response,
    }).toEqual({
      outcome: "agy_shutting_down",
      signals: 0,
      seq1: "echo:sleep:1000:a",
      deliveredAtShutdownEnd: 0,
      delivered: 1,
    });
  });

  test("an abort whose turn comes after the shutdown began, of a conversation whose process ended before it and whose end is being recorded: the end is recorded first, and there is no turn to stop", async () => {
    const held = Promise.withResolvers<void>();
    const delivering = Promise.withResolvers<void>();
    const first = conversations({
      deliver: async (to, mark, text) => {
        // The end of the request the first abort left unstarted (seq 2).
        if (v.parse(BodySchema, text).seq === 2) {
          delivering.resolve();
          await held.promise;
        }
        return await deliveries.deliver(to, mark, text);
      },
    });
    const taken = await newRun(first, "sleep:5000:a");
    await first.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    const earlier = await first.abort(taken.agyid);
    await delivering.promise;
    // In one turn: the abort is taken, and the shutdown begins while the end
    // of the process, which exited before it, is being recorded.
    const later = first.abort(taken.agyid);
    const shut = first.shutdown();
    held.resolve();
    const answer = await later;
    await shut;
    expect({
      earlier: earlier.ok ? earlier.value.outcome : earlier.code,
      later: answer.ok ? answer.value.outcome : answer.code,
      ends: deliveries.got.map((d) => body(d).seq),
    }).toEqual({ earlier: "aborted", later: "no_turn", ends: [1, 2] });
  });

  test("an abort that sent its signal to an earlier daemon's process before the shutdown began: no result is read after it began, so the abort answers unconfirmed after its wait; the next daemon ends the request behind as not processed by the abort", async () => {
    const first = conversations();
    const taken = await newRun(first, "sleep:5000:a");
    await first.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    await first.shutdown();
    const host = hostProcessView();
    let shut: Promise<void> | undefined;
    const second: AgyConversations = conversations({
      processes: {
        ...host,
        // The shutdown begins once the abort is past its look and before its
        // signal, and the reads under way are done: none reads the result
        // the signal brings.
        interrupt: async (mark) => {
          shut = second.shutdown();
          await second.endsRecorded();
          return await host.interrupt(mark);
        },
      },
      abortWaitMs: 50,
      survivorCheckMs: 3_600_000,
    });
    await second.load();
    const aborted = await second.abort(taken.agyid);
    await shut;
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    await second.endsRecorded();
    const deliveredBySecond = deliveries.got.length;
    const third = conversations();
    await third.load();
    await deliveries.until(2);
    expect({
      outcome: aborted.ok ? aborted.value.outcome : aborted.code,
      detail: aborted.ok ? aborted.value.detail?.split("、")[0] : "",
      deliveredBySecond,
      seq1: body(deliveries.got[0]).finished_reason,
      seq2: endOf(deliveries.got[1]),
    }).toEqual({
      outcome: "unconfirmed",
      detail: "中断の信号 (SIGINT) は送ったが",
      deliveredBySecond: 0,
      seq1: "interrupted",
      seq2: { seq: 2, why: "abort で処理されなかった" },
    });
  });

  test("a run taken before the shutdown, of a conversation whose earlier daemon's process has ended unseen: refused as stopping, and the next daemon ends the process", async () => {
    const first = conversations();
    const taken = await newRun(first, "sleep:300:a");
    await first.shutdown();
    let alive = true;
    const second = conversations({
      processes: {
        ...hostProcessView(),
        survivor: async () => (alive ? "alive" : "gone"),
      },
      // No periodic look sees the end before the run.
      survivorCheckMs: 3_600_000,
    });
    await second.load();
    await deliveries.until(1);
    await waitGone(starts()[0]?.pid ?? 0);
    alive = false;
    // In one turn: the run waits for the conversation's turn, and the
    // shutdown begins before it looks at the process.
    const running = second.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    await second.shutdown();
    const more = await running;
    expect(more.ok ? more.value.seq : more.code).toBe("agy_shutting_down");
    await first.endsRecorded();
    await second.endsRecorded();
    const third = conversations();
    await third.load();
    const status = await third.status("sid-1", { agyid: taken.agyid });
    expect(status.ok && "process" in status.value ? status.value.process : "?").toBe("none");
    expect(starts()).toHaveLength(1);
  });

  test("a run taken before the shutdown records the read point of its process at the end of the last whole line read, so the next daemon reads a line cut short by the start's read whole", async () => {
    const log = new Log();
    const first = conversations({
      log,
      env: { FAKE_AGY_INIT_DELAY_MS: "300", FAKE_AGY_PARTIAL_AFTER_INIT: "1" },
    });
    const running = first.run(asker("sid-1"), { prompt: "a", description: "d", model: "flash" });
    await log.until("agy: started pid");
    await first.shutdown();
    const taken = await running;
    if (!taken.ok) throw new Error(`run refused: ${taken.code} ${taken.msg}`);
    const dir = path.join(root, "state", "agy", taken.value.agyid);
    const record = v.parse(
      v.pipe(
        v.string(),
        v.parseJson(),
        v.looseObject({
          process: v.optional(v.looseObject({ run: v.string(), offset: v.number() })),
        }),
      ),
      fs.readFileSync(path.join(dir, "conversation.json"), "utf8"),
    );
    const output = fs.readFileSync(
      path.join(dir, record.process?.run ?? "", "stdout.jsonl"),
      "utf8",
    );
    // The end of `init`, the first line: the cut line's head after it is
    // not past the read point.
    expect(record.process?.offset).toBe(
      Buffer.byteLength(output.slice(0, output.indexOf("\n") + 1)),
    );
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    const second = conversations();
    await second.load();
    await deliveries.until(1);
    expect(body(deliveries.got[0])).toMatchObject({ seq: 1, response: "echo:a" });
  });

  test("after its shutdown, a status asked of a daemon records nothing, even when the earlier daemon's process is seen gone", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    let alive = true;
    let saved = 0;
    const second = conversations({
      processes: {
        ...hostProcessView(),
        survivor: async () => (alive ? "alive" : "gone"),
      },
      recorded: () => {
        saved += 1;
      },
    });
    await second.load();
    await second.shutdown();
    const savedBefore = saved;
    alive = false;
    const status = await second.status("sid-1", { agyid: taken.agyid });
    expect(status.ok && "process" in status.value ? status.value.process : "?").toBe("running");
    await second.endsRecorded();
    expect(saved).toBe(savedBefore);
    const record = v.parse(
      RecordSchema,
      fs.readFileSync(path.join(root, "state", "agy", taken.agyid, "conversation.json"), "utf8"),
    );
    expect(record.process).toBeDefined();
  });

  test("a conversation recorded on a series the tool no longer offers does not go on (kawaz 2026-11-30)", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    const second = conversations({ models: models({ offered: AGY_OFFERED_SERIES }) });
    await second.load();
    const more = await second.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    expect(more.ok ? "ok" : [more.code, more.msg]).toEqual([
      "invalid_args",
      "この会話の model gemini-3.8-flash-medium は今の agy の tool では使えない。hydrogen / neon / carbon で新しい会話を始める",
    ]);
    expect(starts()).toHaveLength(1);
  });

  test("an earlier daemon's process that ends after the next daemon took it over: the next run starts a new process (§10)", async () => {
    const first = conversations();
    const taken = await newRun(first, "sleep:400:a");
    await first.shutdown();
    let alive = true;
    const second = conversations({
      processes: {
        ...hostProcessView(),
        survivor: async () => (alive ? "alive" : "gone"),
      },
    });
    await second.load();
    await deliveries.until(1);
    await waitGone(starts()[0]?.pid ?? 0);
    alive = false;
    const status = await second.status("sid-1", { agyid: taken.agyid });
    expect(status.ok && "process" in status.value ? status.value.process : "?").toBe("none");
    await first.endsRecorded();
    const before = deliveries.got.length;
    const more = await second.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    expect(more.ok ? more.value.seq : more.msg).toBe(2);
    await deliveries.until(before + 1);
    expect(body(deliveries.got.at(-1))).toMatchObject({ seq: 2, response: "echo:b" });
  });

  test("a request recorded but not known to be written ends as unconfirmed, neither done nor not done", async () => {
    const first = conversations();
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    // What a daemon that fell between the record and the write leaves (§10).
    const dir = path.join(root, "state", "agy", taken.agyid);
    fs.writeFileSync(
      path.join(dir, "request-2.json"),
      JSON.stringify({
        seq: 2,
        received_at: new Date().toISOString(),
        to: { sid: "sid-1" },
        verbose: false,
        prompt_bytes: 1,
        written: "no",
      }),
    );
    const record = v.parse(
      RecordSchema,
      fs.readFileSync(path.join(dir, "conversation.json"), "utf8"),
    );
    // The first daemon records no end after its shutdown: its record names
    // the process's run as the shutdown left it (§10).
    const run = record.process?.run ?? "";
    const offset = fs.statSync(path.join(dir, run, "stdout.jsonl")).size;
    fs.writeFileSync(
      path.join(dir, "conversation.json"),
      JSON.stringify({ ...record, process: { pid: 999_999, argv: [], run, offset } }),
    );
    const second = conversations();
    await second.load();
    await deliveries.until(2);
    expect(body(deliveries.got[1]).error).toContain("agy に書けたか確かめられなかった");
  });
});

// The processes an earlier daemon started, as the host's process list shows
// them (§10, §9): told from another process by their start time and command
// line, looked at every survivorCheckMs for their ends.
describe("an earlier daemon's process, on the host's process list (§9, §10)", () => {
  test("is read on while it runs, and its end is seen by the periodic look without a run or status", async () => {
    // The first daemon, which in this test's process outlives its shutdown,
    // delivers to the same place: after its shutdown it delivers and records
    // nothing (§10), so what is delivered and recorded is the second's alone.
    const first = conversations();
    const taken = await newRun(first, "sleep:300:a");
    await first.shutdown();
    const log = new Log();
    const second = conversations({ survivorCheckMs: 20, log });
    await second.load();
    await deliveries.until(1);
    expect(body(deliveries.got[0])).toMatchObject({ seq: 1, response: "echo:sleep:300:a" });
    await log.until(`${taken.agyid} pid`);
    expect(log.lines.join("\n")).toContain("started by an earlier daemon, ended");
    await second.endsRecorded();
    await first.endsRecorded();
    expect(deliveries.got).toHaveLength(1);
    const record = fs.readFileSync(
      path.join(root, "state", "agy", taken.agyid, "conversation.json"),
      "utf8",
    );
    expect(
      v.parse(
        v.pipe(v.string(), v.parseJson(), v.looseObject({ process: v.optional(v.unknown()) })),
        record,
      ).process,
    ).toBeUndefined();
  });

  test("a recorded pid that is now another process (start time and command line differ) is gone: its open request ends, and nothing is signalled", async () => {
    const { taken } = await endedConversation();
    const dir = path.join(root, "state", "agy", taken.agyid);
    const record = v.parse(
      RecordSchema,
      fs.readFileSync(path.join(dir, "conversation.json"), "utf8"),
    );
    const run = Object.keys(record.ended_runs ?? {})[0] ?? "";
    fs.writeFileSync(
      path.join(dir, "request-2.json"),
      JSON.stringify({
        seq: 2,
        received_at: new Date().toISOString(),
        to: { sid: "sid-1" },
        verbose: false,
        prompt_bytes: 1,
        written: "yes",
        written_at: new Date().toISOString(),
      }),
    );
    // This test's own pid: a process that runs, but not the one recorded.
    fs.writeFileSync(
      path.join(dir, "conversation.json"),
      JSON.stringify({
        ...record,
        process: {
          pid: process.pid,
          started_at: "2000-01-01T00:00:00.000Z",
          command: "antigravity --conversation x",
          argv: [],
          run,
          offset: fs.statSync(path.join(dir, run, "stdout.jsonl")).size,
        },
      }),
    );
    const third = conversations();
    await third.load();
    await deliveries.until(2);
    expect(body(deliveries.got[1]).seq).toBe(2);
    expect(body(deliveries.got[1]).error).toContain("応答せずに終わった");
  });

  test("abort: the recorded process's group gets SIGINT, interrupted for the running request, not processed for the one behind it", async () => {
    // The first daemon, which in this test's process outlives its shutdown,
    // delivers to the same place: after its shutdown it delivers nothing
    // (§10), so what is delivered is the second's alone.
    const first = conversations();
    const taken = await newRun(first, "sleep:5000:a");
    await first.run(asker("sid-1"), { agyid: taken.agyid, prompt: "b" });
    await first.shutdown();
    const second = conversations({ survivorCheckMs: 20 });
    await second.load();
    const aborted = await second.abort(taken.agyid);
    expect(aborted.ok ? aborted.value.outcome : aborted.code).toBe("aborted");
    await deliveries.until(2);
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    await second.endsRecorded();
    expect(deliveries.got).toHaveLength(2);
    expect(body(deliveries.got[0])).toMatchObject({
      seq: 1,
      status: "ERROR",
      finished_reason: "interrupted",
    });
    expect(body(deliveries.got[1]).seq).toBe(2);
    expect(body(deliveries.got[1]).error).toContain("abort で処理されなかった");
  });

  test("abort of a process recorded without its start time and command line: no signal, unconfirmed, and the turn goes on", async () => {
    const first = conversations({
      processes: { ...hostProcessView(), identity: async () => undefined },
      deliver: async () => ({ delivered: true }),
    });
    const taken = await newRun(first, "sleep:600:a");
    await first.shutdown();
    const second = conversations({ survivorCheckMs: 20 });
    await second.load();
    const aborted = await second.abort(taken.agyid);
    expect(aborted.ok ? [aborted.value.outcome, aborted.value.detail] : aborted.code).toEqual([
      "unconfirmed",
      expect.stringContaining("起動時刻と引数を記録していない"),
    ]);
    await deliveries.until(1);
    expect(body(deliveries.got[0])).toMatchObject({ seq: 1, status: "SUCCESS" });
  });
});

// Another process holding the conversation, started outside ccmsg (§6, K10,
// K13): found by `--conversation <agyid>` in its arguments.
describe("another process of the conversation (§6, K13)", () => {
  test("one found before a start: nothing is started, and the run is refused naming it", async () => {
    const { taken, second } = await endedConversation();
    const other = startOutside(taken.agyid);
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? "ok" : [run.code, run.msg]).toEqual([
      "agy_conversation_busy",
      `ccmsg の外のプロセス (pid ${String(other.pid)})`,
    ]);
    expect(starts()).toHaveLength(1);
    expect(other.exitCode).toBeNull();
  });

  test("one started later than the daemon's own, found after its init: the later one gets SIGINT, and the request is written to the daemon's own", async () => {
    const { taken, second } = await endedConversation({
      env: { FAKE_AGY_INIT_DELAY_MS: "2500" },
    });
    const run = second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    await waitFor(() => starts().length === 2);
    // Start times are read to the second (Q22): the other starts in a later
    // second than the daemon's own.
    await Bun.sleep(1100);
    const other = startOutside(taken.agyid);
    const got = await run;
    expect(got.ok ? got.value.seq : got.code).toBe(2);
    expect(await other.exited).toBe(1);
    await deliveries.until(2);
    expect(body(deliveries.got[1])).toMatchObject({ seq: 2, response: "echo:b" });
  });

  test("one started before the daemon's own and found only after its init: the daemon's own is stopped and the run refused, the other left running", async () => {
    let looked = 0;
    const host = hostProcessView();
    // The other is opened after the look before the start (「前提」): the
    // first look finds nothing.
    const view: AgyProcessView = {
      ...host,
      othersOf: async (agyid, own) => {
        looked += 1;
        return looked === 1 ? { ok: true, others: [] } : await host.othersOf(agyid, own);
      },
    };
    const { taken, second } = await endedConversation({ processes: view });
    const other = startOutside(taken.agyid);
    await Bun.sleep(1100);
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? "ok" : [run.code, run.msg]).toEqual([
      "agy_duplicate_stopped",
      `相手は pid ${String(other.pid)}`,
    ]);
    await waitGone(starts()[1]?.pid ?? 0);
    expect(other.exitCode).toBeNull();
    expect(second.livePids()).toEqual([]);
  });

  test("another found after the init while the daemon's own start time cannot be read: no order, so the daemon's own, written nothing, is ended by its standard input and the run refused", async () => {
    let looked = 0;
    const host = hostProcessView();
    let signalled = 0;
    const view: AgyProcessView = {
      ...host,
      identity: async () => undefined,
      othersOf: async (agyid, own) => {
        looked += 1;
        return looked === 1 ? { ok: true, others: [] } : await host.othersOf(agyid, own);
      },
      interrupt: async () => {
        signalled += 1;
        return { sent: true };
      },
    };
    const { taken, second } = await endedConversation({ processes: view });
    const other = startOutside(taken.agyid);
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? "ok" : run.code).toBe("agy_duplicate_stopped");
    await waitGone(starts()[1]?.pid ?? 0);
    expect(signalled).toBe(0);
    expect(other.exitCode).toBeNull();
  });

  test("a process list that cannot be read finds no other process: the run goes on, and the daemon's log says so", async () => {
    const log = new Log();
    const view: AgyProcessView = {
      ...hostProcessView(),
      othersOf: async () => ({ ok: false, why: "ps を起こせなかった" }),
    };
    const { taken, second } = await endedConversation({ processes: view, log });
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? run.value.seq : run.code).toBe(2);
    expect(log.lines.join("\n")).toContain("other processes not looked for: ps を起こせなかった");
  });

  test("a resume under a shell that does not exec agy: agy's body, in the daemon's own process group, is not another process", async () => {
    const first = conversations({ config: WRAPPED_CONFIG });
    const taken = await newRun(first, "a");
    await deliveries.until(1);
    await first.shutdown();
    await waitGone(starts()[0]?.pid ?? 0);
    await first.endsRecorded();
    const second = conversations({ config: WRAPPED_CONFIG });
    await second.load();
    const run = await second.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? run.value.seq : run.code).toBe(2);
    await deliveries.until(2);
    expect(body(deliveries.got[1])).toMatchObject({ seq: 2, response: "echo:b" });
  });
});

// The directories agy is given (§2, §3): the conversation's TMPDIR among
// them, writable, and each also by its real path.
describe("the directories agy is given (§2, §3)", () => {
  test("a directory written through a symlink is given both ways, with the same write; each path once", async () => {
    const real = path.join(root, "real");
    fs.mkdirSync(real);
    const link = path.join(root, "link");
    fs.symlinkSync(real, link);
    const c = conversations();
    const taken = await newRun(c, "a", {
      dirs: [
        { path: link, write: true },
        { path: real, write: true },
      ],
    });
    const args = starts()[0]?.args ?? [];
    const added = args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
    expect(added).toEqual([link, real, taken.tmpdir]);
  });

  test("the conversation's TMPDIR under a session TMPDIR reached through a symlink: given as written and by its real path, and recorded among the dirs", async () => {
    const realSession = path.join(root, "real-session");
    fs.mkdirSync(realSession);
    const linkedSession = path.join(root, "linked-session");
    fs.symlinkSync(realSession, linkedSession);
    const c = conversations();
    const run = await c.run(
      { sid: "sid-1", cwd: workDir, tmpdir: linkedSession },
      { prompt: "a", description: "d", model: "flash", dirs: [] },
    );
    if (!run.ok) throw new Error(`run refused: ${run.code} ${run.msg}`);
    const tmpdir = run.value.tmpdir ?? "";
    expect(path.dirname(tmpdir)).toBe(linkedSession);
    const args = starts()[0]?.args ?? [];
    const added = args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
    expect(added).toEqual([tmpdir, path.join(realSession, path.basename(tmpdir))]);
    const status = await c.status("sid-1", { agyid: run.value.agyid, verbose: true });
    expect(status.ok && "dirs" in status.value ? status.value.dirs : null).toEqual([
      { path: tmpdir, write: true },
    ]);
  });

  test("a record kept without its TMPDIR among the dirs gets it at its next process", async () => {
    const { taken, second } = await endedConversation();
    const file = path.join(root, "state", "agy", taken.agyid, "conversation.json");
    const record = v.parse(
      v.pipe(v.string(), v.parseJson(), v.looseObject({ dirs: v.array(v.unknown()) })),
      fs.readFileSync(file, "utf8"),
    );
    fs.writeFileSync(file, JSON.stringify({ ...record, dirs: [{ path: workDir, write: true }] }));
    const reread = conversations();
    await second.shutdown();
    await reread.load();
    const run = await reread.run(asker("s"), { agyid: taken.agyid, prompt: "b" });
    expect(run.ok ? run.value.seq : run.code).toBe(2);
    const args = starts()[1]?.args ?? [];
    expect(args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []))).toEqual([
      taken.tmpdir,
    ]);
    expect(fs.readFileSync(file, "utf8")).toContain(
      JSON.stringify({ path: taken.tmpdir, write: true }),
    );
  });
});

describe("what is not kept (§14)", () => {
  test("no process without a run, no lock file, nothing kept to write later", async () => {
    const c = conversations();
    await c.load();
    expect(c.livePids()).toEqual([]);
    const taken = await newRun(c, "a");
    await deliveries.until(1);
    const unexpected = filesOf(taken.agyid).filter(
      (f) =>
        !/^(conversation\.json|request-\d+\.json|run-[\d-]+(\/(stdout\.jsonl|stderr))?)$/.test(f),
    );
    expect(unexpected).toEqual([]);
  });
});
