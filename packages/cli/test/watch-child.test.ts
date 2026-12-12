// `ccmsg sidecar watch` (DR-0077 §15): the child a hooks module holds open
// to run the `cmd` of its `watch` registrations. These run real commands
// with `/bin/sh -c` and check what the module is told and what is left.
//
// Whether a command's processes are gone is read from a FIFO they hold open
// for writing (fd 3, inherited by every process the shell starts): the
// test reads it to its end, which comes when the last of them is gone. The
// processes write their pids to it first, then `ready`, so the test acts on
// a command that is running.
import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseWith,
  WATCH_FILE_MAX_BYTES,
  WATCH_INLINE_MAX_BYTES,
  WatchChildEventLineSchema,
  type WatchChildEvent,
  type WatchChildMatch,
  type WatchChildRequest,
  type WatchStartRequest,
} from "@ccmsg/protocol";
import { runWatchChild } from "../src/watch-child.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const CLI = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const HOLDER = fileURLToPath(new URL("./watch-child-holder.ts", import.meta.url));

const tmpDir = perTestTmpDir();

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

type EventOf<E extends WatchChildEvent["ev"]> = Extract<WatchChildEvent, { ev: E }>;

function isEvent<E extends WatchChildEvent["ev"]>(
  event: WatchChildEvent,
  ev: E,
): event is EventOf<E> {
  return event.ev === ev;
}

/** The events written so far, read from their lines, and a wait for one. */
function eventLog() {
  const events: WatchChildEvent[] = [];
  const waiters: (() => void)[] = [];
  let rest = "";
  return {
    events,
    /** Takes output as it comes, split anywhere. */
    take(text: string): void {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const read = parseWith(WatchChildEventLineSchema, line);
        if (!read.ok) throw new Error(`not an event line: ${line} (${read.failure.summary})`);
        events.push(read.value);
      }
      for (const wake of waiters.splice(0)) wake();
    },
    /** The `nth` (from 0) event of kind `ev` for `id`, once written. */
    async next<E extends WatchChildEvent["ev"]>(ev: E, id?: string, nth = 0): Promise<EventOf<E>> {
      for (;;) {
        const found = events.filter(
          (e): e is EventOf<E> => isEvent(e, ev) && (id === undefined || e.id === id),
        )[nth];
        if (found !== undefined) return found;
        const { promise, resolve } = Promise.withResolvers<void>();
        waiters.push(resolve);
        await promise;
      }
    },
    of<E extends WatchChildEvent["ev"]>(ev: E, id: string): EventOf<E>[] {
      return events.filter((e): e is EventOf<E> => isEvent(e, ev) && e.id === id);
    },
  };
}

/** A watch child run in this process, as the module would hold it. */
function inProcess(options: { killGraceMs?: number; signal?: AbortSignal } = {}) {
  const log = eventLog();
  const { readable, writable } = new TransformStream<string, string>();
  const writer = writable.getWriter();
  const done = runWatchChild({
    input: readable,
    write: (line) => log.take(line),
    env: process.env,
    ...options,
  });
  return {
    ...log,
    done,
    send(request: WatchChildRequest | string): void {
      void writer.write(`${typeof request === "string" ? request : JSON.stringify(request)}\n`);
    },
    end(): void {
      void writer.close();
    },
  };
}

/** Children started in this process the test did not stop itself. */
const started: { close(): void }[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.close();
});

/** A FIFO the command's processes hold open (fd 3). */
function lifeline(dir: string) {
  const fifo = path.join(dir, "line");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const ready = Promise.withResolvers<number[]>();
  const gone = Promise.withResolvers<number[]>();
  let text = "";
  const pids = (): number[] =>
    text
      .split("\n")
      .filter((l) => /^\d+$/.test(l))
      .map(Number);
  const stream = fs.createReadStream(fifo, { encoding: "utf8" });
  stream.on("data", (chunk) => {
    text += String(chunk);
    if (text.includes("ready\n")) ready.resolve(pids());
  });
  stream.on("end", () => gone.resolve(pids()));
  stream.on("error", (e) => gone.reject(e));
  return {
    /** The start of a command whose processes hold the line: the shell and
     * a sleep in the background write their pids, then `ready`. */
    hold: `exec 3>'${fifo}'; sleep 1000 & echo $! >&3; echo $$ >&3; echo ready >&3`,
    ready: ready.promise,
    gone: gone.promise,
  };
}

/** Whether `pid` is gone (a zombie not yet reaped counts as gone). */
function isGone(pid: number): boolean {
  const ps = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
  const stat = ps.stdout.toString().trim();
  return stat === "" || stat.startsWith("Z");
}

/** A match that selects every message, the same or empty too: each
 * message the run's output is cut into comes as it was cut. */
const EVERY_MESSAGE: WatchChildMatch = {
  ignores: [],
  masks: [],
  scopes: [],
  patterns: [],
  changed: false,
  before: 0,
  after: 0,
  after_in_read: false,
};

function startOf(
  dir: string,
  id: string,
  cmd: string,
  more: Partial<Omit<WatchStartRequest, "op">> = {},
): WatchStartRequest {
  return {
    op: "start",
    id,
    cmd,
    cwd: dir,
    dir: path.join(dir, "watch"),
    boundary: "run",
    match: EVERY_MESSAGE,
    state: { id },
    ...more,
  };
}

/** The text of a message's body, read from its file when it is in one. */
function bodyText(event: EventOf<"message"> | EventOf<"after">): string {
  return "text" in event.body ? event.body.text : fs.readFileSync(event.body.file, "utf8");
}

describe("the state file and the standard input", () => {
  test("the state is written 0600 before the run, named by CCMSG_WATCH_STATE; stdin is empty", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const statePath = path.join(dir, "watch", "w1.state.json");
    // One left by someone else, open to all: written over, and 0600.
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "old", { mode: 0o644 });
    const child = inProcess();
    const cmd = `printf 'state='; cat "$CCMSG_WATCH_STATE"; printf 'stdin='; cat; printf 'end\\n'`;
    child.send(startOf(dir, "w1", cmd, { state: { runs: 1 } }));
    const startedEvent = await child.next("started", "w1");
    expect(startedEvent.state_path).toBe(statePath);
    expect((await child.next("message", "w1")).body).toEqual({
      text: 'state={"runs":1}\nstdin=end\n',
    });
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    expect((await child.next("exit", "w1")).code).toBe(0);

    // The next run writes it again.
    child.send(startOf(dir, "w1", cmd, { state: { runs: 2 } }));
    expect((await child.next("message", "w1", 1)).body).toEqual({
      text: 'state={"runs":2}\nstdin=end\n',
    });
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    await child.next("exit", "w1", 1);

    // forget removes it.
    child.send({ op: "forget", id: "w1", dir: path.join(dir, "watch") });
    child.end();
    await child.done;
    expect(fs.existsSync(statePath)).toBe(false);
  });
});

describe("pieces (§4, §5)", () => {
  test("line: lines that arrive split inside a line and inside a character, ANSI stripped", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    const cmd = [
      `printf 'a'`,
      `printf 'b\\nc'`,
      `printf '\\343'`,
      `printf '\\201\\202\\n'`,
      `printf '\\033[1;32mok\\033[0m\\n'`,
      `printf 'last'`,
    ].join("; ");
    child.send(startOf(dir, "w1", cmd, { boundary: "line" }));
    await child.next("exit", "w1");
    child.end();
    await child.done;
    expect(child.of("message", "w1").map(bodyText)).toEqual(["ab\n", "cあ\n", "ok\n", "last"]);
    const ok = child.of("message", "w1")[2];
    expect(ok?.hash).toBe(sha256("ok"));
    expect(ok?.bytes).toBe(3);
  });

  test("run: 32 KiB in the line, one byte more in a file", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    const x = (n: number) => `head -c ${String(n)} /dev/zero | tr '\\0' x`;
    child.send(startOf(dir, "at", x(WATCH_INLINE_MAX_BYTES)));
    child.send(startOf(dir, "over", x(WATCH_INLINE_MAX_BYTES + 1)));
    const at = await child.next("message", "at");
    const over = await child.next("message", "over");
    child.end();
    await child.done;
    expect(at.body).toEqual({ text: "x".repeat(WATCH_INLINE_MAX_BYTES) });
    expect(over.bytes).toBe(WATCH_INLINE_MAX_BYTES + 1);
    if (!("file" in over.body)) throw new Error("not in a file");
    expect(path.dirname(over.body.file)).toBe(path.join(dir, "watch"));
    expect(fs.readFileSync(over.body.file, "utf8")).toBe("x".repeat(WATCH_INLINE_MAX_BYTES + 1));
    expect(fs.statSync(over.body.file).mode & 0o777).toBe(0o600);
  });

  test("run: past 5 MiB the file keeps 5 MiB, and the hash is of that; bytes are of all of it", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    const size = 6 * 1024 * 1024;
    child.send(startOf(dir, "big", `head -c ${String(size)} /dev/zero | tr '\\0' y`));
    const big = await child.next("message", "big");
    child.end();
    await child.done;
    expect(big.bytes).toBe(size);
    expect(big.hash).toBe(sha256("y".repeat(WATCH_FILE_MAX_BYTES)));
    if (!("file" in big.body)) throw new Error("not in a file");
    expect(big.body.kept_bytes).toBe(WATCH_FILE_MAX_BYTES);
    expect(fs.statSync(big.body.file).size).toBe(WATCH_FILE_MAX_BYTES);
  });

  test("run: no output is one empty piece", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    child.send(startOf(dir, "w1", "true"));
    const message = await child.next("message", "w1");
    child.end();
    await child.done;
    expect(message).toMatchObject({ bytes: 0, hash: sha256(""), body: { text: "" } });
  });

  test("idle: a piece once the output paused, a line still coming held for the next", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const gate = path.join(dir, "gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    const child = inProcess();
    // The command waits on the gate after "b"; the test opens it once the
    // first piece came, so the pause is the command's, not a timer's.
    const cmd = `printf 'a\\nb'; read x < '${gate}'; printf 'c\\n'`;
    child.send(startOf(dir, "w1", cmd, { boundary: { idle_ms: 50 } }));
    expect(bodyText(await child.next("message", "w1"))).toBe("a\n");
    await fs.promises.writeFile(gate, "go\n");
    await child.next("exit", "w1");
    child.end();
    await child.done;
    expect(child.of("message", "w1").map(bodyText)).toEqual(["a\n", "bc\n"]);
  });

  test("the standard error's first lines come with the exit, ANSI stripped, not as pieces", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    const cmd = `i=0; while [ $i -lt 15 ]; do printf '\\033[31me%s\\033[0m\\n' $i >&2; i=$((i+1)); done; echo out; exit 4`;
    child.send(startOf(dir, "w1", cmd, { boundary: "line" }));
    const exit = await child.next("exit", "w1");
    child.end();
    await child.done;
    expect(exit.code).toBe(4);
    expect(exit.stderr_head).toBe(Array.from({ length: 10 }, (_, i) => `e${String(i)}\n`).join(""));
    expect(child.of("message", "w1").map(bodyText)).toEqual(["out\n"]);
  });
});

describe("match (§4): the child tells only the messages it selects", () => {
  const DEFAULT: WatchChildMatch = { ...EVERY_MESSAGE, patterns: ["."], changed: true };

  test("the default: an empty message and a repeat of the one selected last are not told; the start's hash is the first compared", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    child.send(
      startOf(dir, "w1", "printf 'a\\nb\\nb\\n\\na\\n'", {
        boundary: "line",
        match: DEFAULT,
        hash: sha256("a"),
      }),
    );
    await child.next("exit", "w1");
    child.end();
    await child.done;
    expect(child.of("message", "w1").map(bodyText)).toEqual(["b\n", "a\n"]);
    expect(child.of("message", "w1").map((m) => m.hash)).toEqual([sha256("b"), sha256("a")]);
  });

  test("before and after: the messages around a selected one go with it", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    child.send(
      startOf(dir, "w1", "printf 'x\\nw\\nHIT 1\\ny\\nz\\n'", {
        boundary: "line",
        match: { ...DEFAULT, patterns: ["HIT"], before: 1, after: 1 },
      }),
    );
    await child.next("exit", "w1");
    child.end();
    await child.done;
    const message = await child.next("message", "w1");
    expect(bodyText(message)).toBe("HIT 1\n");
    expect(message.before?.map((p) => p.body)).toEqual([{ text: "w\n" }]);
    expect(message.joins).toBeUndefined();
    expect(child.of("after", "w1").map((a) => a.body)).toEqual([{ text: "y\n" }]);
    // The order on the line: the message, then what was added after it, then the exit.
    expect(child.events.filter((e) => "id" in e && e.id === "w1").map((e) => e.ev)).toEqual([
      "started",
      "message",
      "after",
      "exit",
    ]);
  });

  test("sent: the messages after it are not added to the notice that went out", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const gate = path.join(dir, "gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    const child = inProcess();
    const cmd = `printf 'HIT 1\\na\\n'; read x < '${gate}'; printf 'b\\nHIT 2\\n'`;
    child.send(
      startOf(dir, "w1", cmd, {
        boundary: "line",
        match: { ...DEFAULT, patterns: ["HIT"], before: 1, after: 5 },
      }),
    );
    await child.next("after", "w1");
    child.send({ op: "sent", id: "w1", group: 1 });
    // The lines are taken in order: once a later one was acted on, so was the sent.
    child.send(startOf(dir, "probe", "true"));
    await child.next("started", "probe");
    await fs.promises.writeFile(gate, "go\n");
    await child.next("exit", "w1");
    child.end();
    await child.done;
    expect(child.of("after", "w1").map(bodyText)).toEqual(["a\n"]);
    const second = await child.next("message", "w1", 1);
    expect(bodyText(second)).toBe("HIT 2\n");
    expect(second.joins).toBeUndefined();
    expect(second.group).toBe(2);
    expect(second.before?.map((p) => p.body)).toEqual([{ text: "b\n" }]);
  });

  test("groups go on across the runs of a registration: a late sent of an earlier run does not stop a later run's after", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const gate = path.join(dir, "gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    const child = inProcess();
    const match = { ...DEFAULT, patterns: ["HIT"], after: 2 };
    child.send(startOf(dir, "w1", "printf 'HIT 1\\n'", { boundary: "line", match }));
    const first = await child.next("message", "w1");
    await child.next("exit", "w1");
    child.send(
      startOf(dir, "w1", `printf 'HIT 2\\n'; read x < '${gate}'; printf 'a\\n'`, {
        boundary: "line",
        match,
      }),
    );
    const second = await child.next("message", "w1", 1);
    expect(second.group).toBeGreaterThan(first.group);
    // The sent of the first run's notice, late.
    child.send({ op: "sent", id: "w1", group: first.group });
    child.send(startOf(dir, "probe", "true"));
    await child.next("started", "probe");
    await fs.promises.writeFile(gate, "go\n");
    await child.next("exit", "w1", 1);
    child.end();
    await child.done;
    expect(child.of("after", "w1").map(bodyText)).toEqual(["a\n"]);
    expect(child.of("after", "w1")[0]?.group).toBe(second.group);
  });

  test("after_in_read: the after cut in the read of the selected one, an after_end, none of the next read", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const gate = path.join(dir, "gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    const child = inProcess();
    // Each printf is one write, read at once; the command waits on the gate
    // between them, so each is a read of its own.
    const cmd = [
      `printf 'x\\nERROR 1\\na\\nERROR 2\\nb\\n'`,
      `read x < '${gate}'`,
      `printf 'c\\nERROR 3\\n'`,
      `read x < '${gate}'`,
      `printf 'd\\n'`,
    ].join("; ");
    child.send(
      startOf(dir, "w1", cmd, {
        boundary: "line",
        match: { ...DEFAULT, patterns: ["ERROR"], before: 1, after: 2, after_in_read: true },
      }),
    );
    await child.next("after_end", "w1");
    await fs.promises.writeFile(gate, "go\n");
    await child.next("after_end", "w1", 1);
    await fs.promises.writeFile(gate, "go\n");
    await child.next("exit", "w1");
    child.end();
    await child.done;
    const told = child.events
      .filter((e) => "id" in e && e.id === "w1")
      .map((e) => {
        switch (e.ev) {
          case "message":
            return `M${String(e.group)}${e.joins !== undefined ? `+${String(e.joins)}` : ""}:${bodyText(e).trim()}${e.before !== undefined ? `[${e.before.map((p) => ("text" in p.body ? p.body.text.trim() : "")).join(",")}]` : ""}`;
          case "after":
            return `A${String(e.group)}:${bodyText(e).trim()}`;
          case "after_end":
            return `E${String(e.group)}`;
          default:
            return e.ev;
        }
      });
    expect(told).toEqual([
      "started",
      "M1:ERROR 1[x]",
      "A1:a",
      "M2+1:ERROR 2",
      "A2:b",
      "E2",
      "M3:ERROR 3[c]",
      "E3",
      "exit",
    ]);
  });

  test("a regular expression that does not compile: start_failed, naming it, and nothing run", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    const marker = path.join(dir, "ran");
    child.send(
      startOf(dir, "w1", `touch '${marker}'`, { match: { ...DEFAULT, masks: ["(?i:ok)", "[(]"] } }),
    );
    const failed = await child.next("start_failed", "w1");
    expect(failed.error).toContain("message.match.masks[1]");
    child.end();
    await child.done;
    expect(child.events.filter((e) => "id" in e && e.id === "w1")).toEqual([failed]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("nothing left running (§15)", () => {
  test("stop: the shell and what it put in the background are gone", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const child = inProcess();
    child.send(startOf(dir, "w1", `${line.hold}; sleep 1000`));
    const pids = await line.ready;
    child.send({ op: "stop", id: "w1" });
    const exit = await child.next("exit", "w1");
    expect(exit).toMatchObject({ code: null, signal: "SIGTERM", killed_by: "stop" });
    expect(await line.gone).toEqual(pids);
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
    child.end();
    await child.done;
  });

  test("run_timeout: stopped as by stop, and says so", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const child = inProcess();
    child.send(startOf(dir, "w1", `${line.hold}; sleep 1000`, { run_timeout_ms: 1000 }));
    const pids = await line.ready;
    const exit = await child.next("exit", "w1");
    expect(exit).toMatchObject({ code: null, signal: "SIGTERM", killed_by: "run_timeout" });
    await line.gone;
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
    child.end();
    await child.done;
  });

  test("the shell ends: what it left in the background goes too", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const child = inProcess();
    child.send(startOf(dir, "w1", `${line.hold}; echo done`));
    const pids = await line.ready;
    const exit = await child.next("exit", "w1");
    expect(exit).toMatchObject({ code: 0, signal: null, killed_by: null });
    expect(bodyText(await child.next("message", "w1"))).toBe("done\n");
    await line.gone;
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
    child.end();
    await child.done;
  });

  test("processes that ignore SIGTERM get SIGKILL after the grace", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const child = inProcess({ killGraceMs: 200 });
    // The ignored SIGTERM is inherited by the sleeps the shell starts.
    child.send(startOf(dir, "w1", `trap '' TERM; ${line.hold}; sleep 1000`));
    const pids = await line.ready;
    child.send({ op: "stop", id: "w1" });
    const exit = await child.next("exit", "w1");
    expect(exit).toMatchObject({ code: null, signal: "SIGKILL", killed_by: "stop" });
    await line.gone;
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
    child.end();
    await child.done;
  });

  test("a process that left the group and holds the output: the run still ends", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const gate = path.join(dir, "gate");
    expect(Bun.spawnSync(["mkfifo", gate]).exitCode).toBe(0);
    const child = inProcess({ killGraceMs: 100 });
    // A sleep in a session of its own (out of the group), holding the
    // standard output and the line. The shell waits on the gate until it
    // left, then ends.
    const escape = `perl -MPOSIX -e 'POSIX::setsid(); open(G, ">", $ARGV[0]); print G "out\\n"; close G; exec "sleep", "1000"' '${gate}' &`;
    const cmd = `exec 3>'${path.join(dir, "line")}'; ${escape} echo $! >&3; read x < '${gate}'; echo ready >&3`;
    child.send(startOf(dir, "w1", cmd));
    const pids = await line.ready;
    const exit = await child.next("exit", "w1");
    expect(exit).toMatchObject({ code: 0, killed_by: null });
    // It is beyond the child (§15): the test stops it.
    const escaped = pids[0];
    if (escaped === undefined) throw new Error("no pid");
    expect(isGone(escaped)).toBe(false);
    process.kill(escaped, "SIGKILL");
    await line.gone;
    child.end();
    await child.done;
  });

  test("the input ends: every run's group is stopped, and the child is done", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const lines = [lifeline(tmpDir("ccmsg-wc-")), lifeline(tmpDir("ccmsg-wc-"))];
    const child = inProcess();
    lines.forEach((line, i) => {
      child.send(startOf(dir, `w${String(i)}`, `${line.hold}; sleep 1000`));
    });
    const pids = (await Promise.all(lines.map((line) => line.ready))).flat();
    child.end();
    await child.done;
    await Promise.all(lines.map((line) => line.gone));
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
  });

  test("the signal aborts: the same as the input's end", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const ended = new AbortController();
    const child = inProcess({ signal: ended.signal });
    started.push({ close: () => child.end() });
    child.send(startOf(dir, "w1", `${line.hold}; sleep 1000`));
    const pids = await line.ready;
    ended.abort();
    await child.done;
    await line.gone;
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
  });
});

describe("requests it does not act on", () => {
  test("a forget whose state file cannot be removed: refused, and the child goes on", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const watchDir = path.join(dir, "watch");
    // A directory where the state file would be: rm without recursive fails.
    fs.mkdirSync(path.join(watchDir, "w1.state.json"), { recursive: true });
    const child = inProcess();
    child.send({ op: "forget", id: "w1", dir: watchDir });
    const refused = await child.next("refused", "w1");
    expect(refused.reason).toContain("the state file was not removed");
    child.send(startOf(dir, "w2", "echo still"));
    expect((await child.next("message", "w2")).body).toEqual({ text: "still\n" });
    child.end();
    await child.done;
  });

  test("a start while a run of the id is on, and a line that is no request, are refused", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const child = inProcess();
    child.send(startOf(dir, "w1", `${line.hold}; sleep 1000`));
    await line.ready;
    child.send(startOf(dir, "w1", "echo again"));
    expect(await child.next("refused", "w1")).toMatchObject({ reason: "a run of w1 is on" });
    child.send("not json");
    child.send({ op: "stop", id: "unknown" });
    child.send({ op: "stop", id: "w1" });
    await child.next("exit", "w1");
    child.end();
    await child.done;
    const refused = child.events.filter((e) => e.ev === "refused");
    expect(refused).toHaveLength(2);
    expect(refused[1]?.ev === "refused" && refused[1].reason.startsWith("not a request")).toBe(
      true,
    );
    expect(child.of("started", "w1")).toHaveLength(1);
    await line.gone;
  });

  test("a cwd that is not there: start_failed, and nothing else for the id", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = inProcess();
    child.send({ ...startOf(dir, "w1", "echo hi"), cwd: path.join(dir, "nope") });
    const failed = await child.next("start_failed", "w1");
    expect(failed.error).toContain(path.join(dir, "nope"));
    child.end();
    await child.done;
    expect(child.events.filter((e) => "id" in e && e.id === "w1")).toEqual([failed]);
  });

  test("a dir the state file cannot be written in: start_failed", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const blocked = path.join(dir, "file");
    fs.writeFileSync(blocked, "");
    const child = inProcess();
    child.send({ ...startOf(dir, "w1", "echo hi"), dir: path.join(blocked, "watch") });
    expect((await child.next("start_failed", "w1")).error).toContain("the state file");
    child.end();
    await child.done;
  });
});

describe("ccmsg sidecar watch (the CLI)", () => {
  test("the holder of its standard input SIGKILLed: the command's processes are gone, and so is the child", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const request = JSON.stringify(startOf(dir, "w1", `${line.hold}; sleep 1000`));
    const holder = Bun.spawn([process.execPath, HOLDER, CLI, request], {
      stdout: "pipe",
      // The watch child writes to the holder's standard error too: it ends
      // once both are gone.
      stderr: "pipe",
    });
    started.push({ close: () => holder.kill("SIGKILL") });
    const pids = await line.ready;
    holder.kill("SIGKILL");
    await holder.exited;
    await line.gone;
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
    expect(await new Response(holder.stderr).text()).toBe("");
  });

  test("SIGTERM to the child: the command's processes are gone, and it exits 0", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const line = lifeline(dir);
    const child = Bun.spawn([process.execPath, CLI, "sidecar", "watch"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    started.push({ close: () => child.kill("SIGKILL") });
    void child.stdin.write(`${JSON.stringify(startOf(dir, "w1", `${line.hold}; sleep 1000`))}\n`);
    await child.stdin.flush();
    const pids = await line.ready;
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    await line.gone;
    expect(pids.filter((pid) => !isGone(pid))).toEqual([]);
  });

  test("a command run through the CLI: its events on standard output", async () => {
    const dir = tmpDir("ccmsg-wc-");
    const child = Bun.spawn([process.execPath, CLI, "sidecar", "watch"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    started.push({ close: () => child.kill("SIGKILL") });
    const log = eventLog();
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) log.take(decoder.decode(chunk, { stream: true }));
    })();
    void child.stdin.write(`${JSON.stringify(startOf(dir, "w1", "echo hi"))}\n`);
    await child.stdin.flush();
    expect((await log.next("message", "w1")).body).toEqual({ text: "hi\n" });
    await log.next("exit", "w1");
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    await reading;
    expect(log.events.map((e) => e.ev)).toEqual(["started", "message", "exit"]);
  });

  test("an argument: refused with exit 2", async () => {
    const child = Bun.spawn([process.execPath, CLI, "sidecar", "watch", "--id", "w1"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(2);
    expect(await new Response(child.stderr).text()).toContain("unexpected argument '--id'");
  });
});
