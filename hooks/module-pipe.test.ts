// The module's pipe to the daemon (DR-0071) against a stand-in engine: the
// pipe opened while the daemon's socket is there and opened again after it
// ends, the run named and named again when the daemon could not tell the
// process yet, and each reply handed to the request it names. How a session
// event starts the pipe is register.test.ts's.
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@ccmsg/protocol";
import type { Engine } from "./engine.ts";
import { type FakeDaemon, type FakePipe, fakePipes, takesAll } from "./fake-pipe.ts";
import { unknownOpRefusalMsg } from "@ccmsg/protocol/module-op";
import { AGY_ABORT_WAIT_MS } from "@ccmsg/protocol/agy";
import { TOOL_REPLY_WAIT_MS } from "@ccmsg/protocol/module-op";
import {
  askOverPipe,
  NAME_RETRY_MS,
  namedWithin,
  PIPE_REOPEN_MAX_MS,
  PIPE_REOPEN_MIN_MS,
  PIPE_REPLY_WAIT_MS,
  PIPE_SEND_MAX_UNITS,
  PIPE_STABLE_MS,
  pipeOp,
  seenOnPipe,
  sendPieces,
  startPipe,
  whenNamed,
} from "./module-pipe.ts";
import { type ModuleState, newState } from "./register.ts";

const SID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SOCKET = "/home/k/.local/state/ccmsg/daemon.sock";

interface Timer {
  ms: number;
  fn: () => void;
  cancelled: boolean;
}

/** The module's state: the pipe runs the daemon's requests on the states of
 * the concerns they are for. */
type Host = ModuleState;

function unused(): never {
  throw new Error("not used by the pipe");
}

/** An engine with the pipes, the daemon's socket, a clock and a debug log
 * the test holds; whatever else the pipe does not use throws. */
function engine(daemon: FakeDaemon = takesAll) {
  const pipes = fakePipes(daemon);
  const files = new Set<string>([SOCKET]);
  const timers: Timer[] = [];
  const logs: string[] = [];
  const clock = { now: 1_000 };
  const $: Engine = {
    plugin: { root: "/plugin" },
    session: {
      id: async () => SID,
      root: unused,
      surfaces: async () => ["terminal"],
      model: unused,
      usage: unused,
      version: unused,
      append: unused,
      send: unused,
    },
    turn: { abort: unused },
    command: { run: unused },
    agent: { list: unused, spawn: unused, call: unused },
    store: { get: unused, set: unused, delete: unused, keys: unused },
    prompt: { read: unused, fill: unused },
    process: {
      run: unused,
      spawn: unused,
      open: (request) => pipes.open(request),
      send: (input) => pipes.send(input),
      read: (input) => pipes.read(input),
    },
    tool: { register: unused },
    env: { get: async (name) => ({ HOME: "/home/k" })[name] },
    fs: {
      exists: async (path) => files.has(path),
      read: async (path) => {
        if (path === "/plugin/package.json") return '{ "version": "9.9.9" }';
        throw new Error(`HooksError: $.fs.read(${path}) failed: ENOENT`);
      },
      write: unused,
    },
    clock: {
      now: async () => clock.now,
      after: (ms, fn) => {
        const timer = { ms, fn, cancelled: false };
        timers.push(timer);
        return {
          cancel: () => {
            timer.cancelled = true;
          },
        };
      },
    },
    ui: {
      log: (text) => {
        logs.push(text);
      },
    },
  };
  const state: Host = { ...newState(), interactive: true };
  return { $, pipes, files, timers, logs, clock, state };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function pipeAt(pipes: { opened: FakePipe[] }, index: number): FakePipe {
  const pipe = pipes.opened[index];
  if (pipe === undefined) throw new Error(`no pipe #${String(index)}`);
  return pipe;
}

/** Fire the one pending timer of `ms`, and say it was there. */
function fireTimer(timers: Timer[], ms: number): void {
  const at = timers.findIndex((t) => t.ms === ms && !t.cancelled);
  const timer = timers[at];
  if (timer === undefined) {
    throw new Error(`no timer of ${String(ms)} ms in ${timers.map((t) => t.ms).join(",")}`);
  }
  timers.splice(at, 1);
  timer.fn();
}

/** A daemon that answers no request: the test writes its lines. */
const silent: FakeDaemon = () => {};

describe("opening the pipe", () => {
  test("opened once while the daemon's socket is there, and the run named on it", async () => {
    const { $, pipes, state, logs } = engine();
    startPipe($, state);
    startPipe($, state);
    await settle();
    expect(pipes.opened.length).toBe(1);
    expect(pipeAt(pipes, 0).requests.map((r) => r.op)).toEqual(["module_hello"]);
    expect(logs).toContain(`ccmsg pipe: the run is named as ${SID}`);
  });

  // DR-0002 §2: neither the module nor the pipe starts a daemon. The module
  // looks for the socket again after a wait, and opens a pipe once it is
  // there.
  test("no daemon's socket: no pipe, and a look again after a wait that doubles", async () => {
    const { $, pipes, files, timers, state } = engine();
    files.delete(SOCKET);
    startPipe($, state);
    await settle();
    expect(pipes.opened).toEqual([]);
    fireTimer(timers, PIPE_REOPEN_MIN_MS);
    await settle();
    expect(pipes.opened).toEqual([]);
    files.add(SOCKET);
    fireTimer(timers, PIPE_REOPEN_MIN_MS * 2);
    await settle();
    expect(pipes.opened.length).toBe(1);
  });

  // A pipe ends when the daemon closes its connection (stopped, restarted)
  // or the pipe is killed: the module opens another and names the run on it.
  test("a pipe that ends is opened again and the run named again", async () => {
    const { $, pipes, timers, state } = engine();
    startPipe($, state);
    await settle();
    pipeAt(pipes, 0).exit(0);
    await settle();
    expect(state.modulePipe.open).toBeUndefined();
    fireTimer(timers, PIPE_REOPEN_MIN_MS);
    await settle();
    expect(pipes.opened.length).toBe(2);
    const [first, second] = [pipeAt(pipes, 0), pipeAt(pipes, 1)];
    expect(second.requests.map((r) => r.op)).toEqual(["module_hello"]);
    expect(second.requests[0]?.run_id).toBe(first.requests[0]?.run_id);
  });

  test("pipes that die young wait longer each time, up to the last wait", async () => {
    const { $, pipes, timers, state } = engine();
    startPipe($, state);
    await settle();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      pipeAt(pipes, i).exit(1);
      await settle();
      const timer = timers.find((t) => !t.cancelled);
      if (timer === undefined) throw new Error("no timer");
      waits.push(timer.ms);
      fireTimer(timers, timer.ms);
      await settle();
    }
    expect(waits).toEqual([250, 500, 1_000, 2_000, 4_000, PIPE_REOPEN_MAX_MS, PIPE_REOPEN_MAX_MS]);
  });

  test("a pipe that lived long enough is opened again after the first wait", async () => {
    const { $, pipes, timers, state, clock } = engine();
    state.modulePipe.delay = PIPE_REOPEN_MAX_MS;
    startPipe($, state);
    await settle();
    clock.now += PIPE_STABLE_MS;
    pipeAt(pipes, 0).exit(0);
    await settle();
    expect(timers.filter((t) => !t.cancelled).map((t) => t.ms)).toEqual([PIPE_REOPEN_MIN_MS]);
  });

  test("what the pipe says on standard error goes to the debug log", async () => {
    const { $, pipes, state, logs } = engine();
    startPipe($, state);
    await settle();
    pipeAt(pipes, 0).writeErr("ccmsg sidecar pipe: the daemon closed /s/daemon.sock\n");
    pipeAt(pipes, 0).exit(0);
    await settle();
    expect(logs).toContain("ccmsg pipe: ccmsg sidecar pipe: the daemon closed /s/daemon.sock");
    expect(logs).toContain("ccmsg pipe: ended (code 0, signal null)");
  });

  test("a session without a composer opens none", async () => {
    const { $, pipes, state } = engine();
    state.interactive = false;
    startPipe($, state);
    await settle();
    expect(pipes.opened).toEqual([]);
  });
});

describe("naming the run", () => {
  const refuse =
    (code: string, times: number): FakeDaemon =>
    (pipe, request) => {
      const refused = pipe.requests.filter((r) => r.op === "module_hello").length <= times;
      pipe.write(
        `${JSON.stringify(
          refused
            ? { ok: false, error: { code, msg: "no" }, request_id: request.request_id }
            : { ok: true, request_id: request.request_id },
        )}\n`,
      );
    };

  // The process's record of its session (`sessions/<pid>.json`) can be
  // written just after the module named the run (/clear): the name is tried
  // again a few times.
  test("refused as unknown_peer: named again after a wait, until it is taken", async () => {
    const { $, pipes, timers, state, logs } = engine(refuse("unknown_peer", 2));
    startPipe($, state);
    await settle();
    fireTimer(timers, NAME_RETRY_MS[0] ?? 0);
    await settle();
    fireTimer(timers, NAME_RETRY_MS[1] ?? 0);
    await settle();
    expect(pipeAt(pipes, 0).requests.map((r) => r.op)).toEqual([
      "module_hello",
      "module_hello",
      "module_hello",
    ]);
    expect(logs).toContain(`ccmsg pipe: the run is named as ${SID}`);
    expect(timers.filter((t) => !t.cancelled)).toEqual([]);
  });

  test("refused as unknown_peer every time: the tries stop", async () => {
    const { $, pipes, timers, state } = engine(refuse("unknown_peer", 100));
    startPipe($, state);
    await settle();
    for (const ms of NAME_RETRY_MS) {
      fireTimer(timers, ms);
      await settle();
    }
    expect(pipeAt(pipes, 0).requests.length).toBe(NAME_RETRY_MS.length + 1);
    expect(timers.filter((t) => !t.cancelled)).toEqual([]);
  });

  // A daemon from before module_hello refuses the op it does not know: the
  // name waits for the next daemon, which the next session's begin brings up.
  test("refused otherwise: logged, not tried again", async () => {
    const { $, pipes, timers, state, logs } = engine(refuse("invalid_args", 100));
    startPipe($, state);
    await settle();
    expect(pipeAt(pipes, 0).requests.length).toBe(1);
    expect(timers).toEqual([]);
    expect(logs.some((l) => l.startsWith(`ccmsg pipe: the name as ${SID} was refused: {`))).toBe(
      true,
    );
  });

  test("a try still waiting when the pipe ends is not made on the next pipe", async () => {
    const { $, pipes, timers, state } = engine(refuse("unknown_peer", 100));
    startPipe($, state);
    await settle();
    pipeAt(pipes, 0).exit(0);
    await settle();
    fireTimer(timers, NAME_RETRY_MS[0] ?? 0);
    await settle();
    expect(pipeAt(pipes, 0).requests.length).toBe(1);
  });
});

describe("requests and their replies", () => {
  async function opened(daemon: FakeDaemon = silent) {
    const held = engine(daemon);
    startPipe(held.$, held.state);
    await settle();
    return { ...held, pipe: pipeAt(held.pipes, 0) };
  }

  const reply = (request: JsonObject | undefined, body: object): string =>
    `${JSON.stringify({ ...body, request_id: request?.request_id })}\n`;

  test("each reply goes to the request it names, in whatever order they come", async () => {
    const { $, state, pipe } = await opened();
    const first = askOverPipe($, state, { op: "ping" });
    const second = askOverPipe($, state, { op: "peers" });
    await settle();
    const [, a, b] = pipe.requests;
    expect([a?.op, b?.op]).toEqual(["ping", "peers"]);
    expect(new Set(pipe.requests.map((r) => r.request_id)).size).toBe(3);
    // One line split across pieces, and two lines in one piece.
    const late = reply(b, { ok: true, peers: [] });
    pipe.write(late.slice(0, 5));
    pipe.write(late.slice(5) + reply(a, { ok: true, pong: "名前" }));
    expect(await second).toEqual({ kind: "answered", text: late.trimEnd() });
    expect(await first).toEqual({
      kind: "answered",
      text: reply(a, { ok: true, pong: "名前" }).trimEnd(),
    });
  });

  // DR-0071 Q6: a request that went out and got no reply before the pipe
  // ended may or may not have reached the daemon.
  test("the pipe ending settles what still waits as unanswered", async () => {
    const { $, state, pipe } = await opened();
    const asked = askOverPipe($, state, { op: "ping" });
    await settle();
    pipe.exit(0);
    expect(await asked).toEqual({
      kind: "unanswered",
      cause: "pipe_ended",
      reason: "the pipe ended before the reply",
    });
  });

  test("no pipe open: nothing goes out", async () => {
    const { $, state } = engine();
    expect(await askOverPipe($, state, { op: "ping" })).toEqual({
      kind: "not_sent",
      reason: "no pipe is open",
    });
  });

  test("a send refused: nothing went out", async () => {
    const { $, state, pipes, pipe } = await opened();
    pipes.refuseNextSend = new Error("$.process.spawn: denied by a plugin");
    expect(await askOverPipe($, state, { op: "ping" })).toEqual({
      kind: "not_sent",
      reason: "Error: $.process.spawn: denied by a plugin",
    });
    expect(pipe.requests.length).toBe(1);
  });

  test("past the wait a caller gives, unanswered; the late reply is dropped", async () => {
    const { $, state, pipe, timers, logs } = await opened();
    const asked = askOverPipe($, state, { op: "ping" }, { timeoutMs: 3_000 });
    await settle();
    fireTimer(timers, 3_000);
    expect(await asked).toEqual({
      kind: "unanswered",
      cause: "timeout",
      reason: "no reply within 3 s",
    });
    pipe.write(reply(pipe.requests[1], { ok: true }));
    await settle();
    expect(logs.some((l) => l.startsWith("ccmsg pipe: a reply no request waits for:"))).toBe(true);
  });

  test("the daemon's restarting is read past; another line is logged", async () => {
    const { pipe, logs } = await opened();
    pipe.write('{"ev":"restarting"}\n{"ev":"peers","peers":[]}\nnot json\n');
    await settle();
    expect(logs.filter((l) => l.startsWith("ccmsg pipe: dropped a line"))).toEqual([
      'ccmsg pipe: dropped a line: {"ev":"peers","peers":[]}',
      "ccmsg pipe: dropped a line: not json",
    ]);
  });
});

// DR-0071 §6 stage 2: what the module asks as its run (the rows that went
// into the conversation, the replies to the daemon's requests) goes on the
// pipe once the daemon took the run's name, and is never sent again (Q6).
describe("asking the daemon as the run (pipeOp)", () => {
  /** A daemon that takes the name and answers nothing else: the test writes
   * those replies. */
  const namesOnly: FakeDaemon = (pipe, request) => {
    if (request.op === "module_hello") takesAll(pipe, request);
  };

  async function named(daemon: FakeDaemon = takesAll) {
    const held = engine(daemon);
    startPipe(held.$, held.state);
    await settle();
    return { ...held, pipe: pipeAt(held.pipes, 0) };
  }

  test("named: the request goes out on the pipe and its reply is the answer", async () => {
    const { $, state, pipe } = await named();
    const asked = await pipeOp($, state, { op: "ping" });
    expect(pipe.requests.map((r) => r.op)).toEqual(["module_hello", "ping"]);
    expect(asked).toEqual({ kind: "answered", text: '{"ok":true,"request_id":"m2"}' });
  });

  test("no pipe open: no_daemon, nothing sent", async () => {
    const { $, state } = engine();
    expect(await pipeOp($, state, { op: "ping" })).toEqual({
      kind: "no_daemon",
      reason: "no pipe is open",
      daemonSocket: true,
    });
  });

  test("before the daemon took the name: no_daemon, nothing sent", async () => {
    const { $, state, pipe } = await named(silent);
    expect(await pipeOp($, state, { op: "ping" })).toEqual({
      kind: "no_daemon",
      reason: "the run is not named yet",
      daemonSocket: true,
    });
    expect(pipe.requests.map((r) => r.op)).toEqual(["module_hello"]);
  });

  // The rows of the session's conversation are its id's now: asked as the
  // session, a request goes out only while the run is named as it.
  test("asked as a session the run is not named as: no_daemon, nothing sent", async () => {
    const { $, state, pipe } = await named();
    const other = "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    expect(await pipeOp($, state, { op: "ping" }, { asSession: other })).toEqual({
      kind: "no_daemon",
      reason: `the run is named as ${SID}, not ${other}`,
      daemonSocket: true,
    });
    expect((await pipeOp($, state, { op: "ping" }, { asSession: SID })).kind).toBe("answered");
    expect(pipe.requests.map((r) => r.op)).toEqual(["module_hello", "ping"]);
  });

  test("the pipe ending before the reply: unanswered, and not sent again on the next pipe", async () => {
    const { $, state, pipe, pipes, timers } = await named(namesOnly);
    const asked = pipeOp($, state, { op: "ping" });
    await settle();
    pipe.exit(0);
    expect(await asked).toEqual({
      kind: "unanswered",
      cause: "pipe_ended",
      reason: "the pipe ended before the reply",
    });
    fireTimer(timers, PIPE_REOPEN_MIN_MS);
    await settle();
    expect(pipeAt(pipes, 1).requests.map((r) => r.op)).toEqual(["module_hello"]);
    // While no pipe is open, nothing is sent.
    pipeAt(pipes, 1).exit(0);
    await settle();
    expect((await pipeOp($, state, { op: "ping" })).kind).toBe("no_daemon");
  });

  test("no reply within the bound: unanswered, and what waits behind it goes on", async () => {
    const { $, state, pipe, timers } = await named(namesOnly);
    const asked = pipeOp($, state, { op: "ping" });
    await settle();
    fireTimer(timers, PIPE_REPLY_WAIT_MS.ping);
    expect(await asked).toEqual({
      kind: "unanswered",
      cause: "timeout",
      reason: `no reply within ${String(PIPE_REPLY_WAIT_MS.ping / 1000)} s`,
    });
    const next = pipeOp($, state, { op: "ping" });
    await settle();
    pipe.write(`${JSON.stringify({ ok: true, request_id: pipe.requests[2]?.request_id })}\n`);
    expect((await next).kind).toBe("answered");
  });

  // DR-0071 Q6 and DR-0046 §6: what went nowhere says whether the daemon's
  // socket is there, so a tool can tell no daemon from one not reached yet.
  test("no pipe and no daemon's socket: no_daemon without the socket", async () => {
    const { $, state, files } = engine();
    files.delete(SOCKET);
    expect(await pipeOp($, state, { op: "ping" })).toEqual({
      kind: "no_daemon",
      reason: "no pipe is open",
      daemonSocket: false,
    });
  });

  // DR-0071 Q12: each op waits for its reply longer than the daemon takes to
  // answer it at worst; past that it is unanswered. The ops a tool's hook
  // waits on are answered by the daemon within TOOL_REPLY_WAIT_MS, and the
  // module's wait for them ends inside the hook's 10 s budget, which counts
  // it.
  test("each op waits its own bound, longer than the daemon's, inside a tool hook's budget", async () => {
    const toolOps = [
      "send_message",
      "peer_list",
      "session_tool",
      "comment_reply",
      "agy_run",
      "agy_status",
      "agy_abort",
    ] as const;
    for (const op of toolOps) {
      expect(PIPE_REPLY_WAIT_MS[op]).toBeGreaterThan(TOOL_REPLY_WAIT_MS);
      expect(PIPE_REPLY_WAIT_MS[op]).toBeLessThan(10_000);
    }
    expect(PIPE_REPLY_WAIT_MS.agy_abort).toBeGreaterThan(AGY_ABORT_WAIT_MS);
    expect(PIPE_REPLY_WAIT_MS.agy_models).toBeGreaterThan(15_000);
    const { $, state, timers } = await named(namesOnly);
    const asks = [
      pipeOp($, state, { op: "session_tool", call: { op: "continue", cwd: "/w", prompt: "p" } }),
      pipeOp($, state, { op: "agy_run", run: { prompt: "p", description: "d", model: "flash" } }),
      pipeOp($, state, { op: "agy_abort", abort: { agyid: "c1" } }),
      pipeOp($, state, { op: "send_message", to: { session_id: SID }, text: "hi" }),
      pipeOp($, state, { op: "peer_list" }),
      pipeOp($, state, { op: "transcript_push", rows: [] }),
    ];
    await settle();
    expect(timers.filter((t) => !t.cancelled).map((t) => t.ms)).toEqual([
      PIPE_REPLY_WAIT_MS.session_tool,
      PIPE_REPLY_WAIT_MS.agy_run,
      PIPE_REPLY_WAIT_MS.agy_abort,
      PIPE_REPLY_WAIT_MS.send_message,
      PIPE_REPLY_WAIT_MS.peer_list,
      PIPE_REPLY_WAIT_MS.transcript_push,
    ]);
    for (const timer of timers) timer.fn();
    expect((await Promise.all(asks)).map((a) => a.kind)).toEqual(asks.map(() => "unanswered"));
  });

  // DR-0071 Q5: a daemon from before module_hello refuses it as an op it does
  // not know. Nothing is asked of it; the session's next begin brings up a
  // daemon of this build, whose new connection is named.
  test("a daemon from before the name: outdated, nothing asked, the name not tried again", async () => {
    const old: FakeDaemon = (pipe, request) => {
      pipe.write(
        `${JSON.stringify({
          ok: false,
          error: { code: "invalid_args", msg: unknownOpRefusalMsg("module_hello") },
          request_id: request.request_id,
        })}\n`,
      );
    };
    const { $, state, pipe, timers, logs } = await named(old);
    expect(await pipeOp($, state, { op: "transcript_push", rows: [] })).toEqual({
      kind: "outdated",
    });
    expect(pipe.requests.map((r) => r.op)).toEqual(["module_hello"]);
    expect(timers).toEqual([]);
    expect(logs).toContain(
      "ccmsg pipe: the daemon is older than this plugin (it does not know module_hello): nothing is asked on the pipe until a newer daemon runs",
    );
  });
});

describe("a request longer than one send", () => {
  test("cut into pieces of the most a send carries, none between a surrogate pair's halves", () => {
    const text = `${"a".repeat(PIPE_SEND_MAX_UNITS - 1)}😀${"b".repeat(5)}`;
    const pieces = sendPieces(text);
    expect(pieces.map((p) => p.length)).toEqual([PIPE_SEND_MAX_UNITS - 1, 7]);
    expect(pieces.join("")).toBe(text);
    expect(sendPieces("short")).toEqual(["short"]);
  });

  test("its pieces go back to back and the daemon reads the one request they make", async () => {
    const { $, pipes, state } = engine();
    const sent: number[] = [];
    $.process = {
      ...$.process,
      send: (input) => {
        sent.push(input.text.length);
        return pipes.send(input);
      },
    };
    startPipe($, state);
    await settle();
    const text = "あ".repeat(PIPE_SEND_MAX_UNITS + 10);
    const rows = [{ uuid: "u1", door: "prompt", message: { text } }];
    const asked = await pipeOp($, state, { op: "transcript_push", rows });
    expect(asked.kind).toBe("answered");
    expect(sent.length).toBe(3);
    const request = pipeAt(pipes, 0).requests[1];
    expect([request?.op, request?.rows]).toEqual(["transcript_push", rows]);
  });

  // Some of the line went: the daemon read a broken line, and answers no
  // request under its id.
  test("a piece refused after another went: unanswered", async () => {
    const { $, pipes, state } = engine();
    let sends = 0;
    $.process = {
      ...$.process,
      send: (input) => {
        sends += 1;
        if (sends === 3) return Promise.reject(new Error("$.process.spawn: denied by a plugin"));
        return sends === 2 ? Promise.resolve({}) : pipes.send(input);
      },
    };
    startPipe($, state);
    await settle();
    const message = { text: "x".repeat(PIPE_SEND_MAX_UNITS) };
    const asked = await pipeOp($, state, {
      op: "transcript_push",
      rows: [{ uuid: "u1", door: "prompt", message }],
    });
    expect(asked).toEqual({
      kind: "unanswered",
      cause: "send_failed",
      reason: "part of the request was not sent: Error: $.process.spawn: denied by a plugin",
    });
  });
});

// DR-0070: the module's own talk on its pipe is not kept as event samples.
// The engine raises an open and each send as `process.spawn` naming the
// child (`hch_<uuid>`), and each read as `process.read` naming the token,
// before it does them (it lets a hook refuse them).
describe("the pipe's own events (seenOnPipe)", () => {
  const PIPE_ARGV = ["/plugin/bin/ccmsg", "sidecar", "pipe"];

  test("its sends and reads are its own; its open, another child's and another token's are not", async () => {
    const { $, pipes, state } = engine();
    const raised: { event: string; e: object; own: boolean }[] = [];
    const raise = (event: string, e: object): void => {
      raised.push({ event, e, own: seenOnPipe(state, event, e) });
    };
    $.process = {
      ...$.process,
      open: (request) => {
        raise("process.spawn", { argv: request.argv, cwd: "/w", child: "hch_pipe" });
        return pipes.open(request);
      },
      send: (input) => {
        raise("process.spawn", {
          argv: PIPE_ARGV,
          cwd: "/w",
          child: "hch_pipe",
          input: input.text,
        });
        return pipes.send(input);
      },
      read: (input) => {
        raise("process.read", { token: input.token, as: "text", subject: { argv: PIPE_ARGV } });
        return pipes.read(input);
      },
    };
    startPipe($, state);
    await settle();
    await pipeOp($, state, { op: "ping" });
    raise("process.spawn", { argv: ["git", "status"], cwd: "/w", child: "hch_git", input: "x" });
    raise("process.spawn", { argv: ["cat"], cwd: "/w", child: "hch_cat" });
    raise("process.read", { token: "tok_other", as: "text" });
    raise("process.run", { argv: PIPE_ARGV });
    expect(raised.map((r) => [r.event, r.own])).toEqual([
      ["process.spawn", false],
      ["process.read", true],
      ["process.spawn", true],
      ["process.read", true],
      ["process.spawn", true],
      ["process.read", true],
      ["process.spawn", false],
      ["process.spawn", false],
      ["process.read", false],
      ["process.run", false],
    ]);
  });

  // The child is learned from the module's own open alone: another
  // process.spawn with no input (another plugin's open, a spawn) seen while
  // it is under way does not take its place.
  test("the child is the one the module's own open started", async () => {
    const { $, pipes, state } = engine();
    $.process = {
      ...$.process,
      open: (request) => {
        seenOnPipe(state, "process.spawn", { argv: ["other"], cwd: "/w", child: "hch_other" });
        seenOnPipe(state, "process.spawn", { argv: request.argv, cwd: "/w", child: "hch_pipe" });
        return pipes.open(request);
      },
    };
    startPipe($, state);
    await settle();
    const send = (child: string) =>
      seenOnPipe(state, "process.spawn", { argv: PIPE_ARGV, child, input: "{}\n" });
    expect([send("hch_pipe"), send("hch_other")]).toEqual([true, false]);
  });
});

// What asks the daemon once right after the session's start (the guidance's
// URL) waits for the run to be named first, within its bound; what waits for
// the name (the agy tool's list) is settled when the daemon takes it.
describe("waiting for the name", () => {
  test("whenNamed settles at the name, and at once when the run is named", async () => {
    const held: { pipe?: FakePipe; request?: JsonObject } = {};
    const { $, state } = engine((pipe, request) => {
      held.pipe = pipe;
      held.request = request;
    });
    let settled = false;
    void whenNamed(state).then(() => {
      settled = true;
    });
    startPipe($, state);
    await settle();
    expect(settled).toBe(false);
    if (held.pipe === undefined || held.request === undefined) throw new Error("no name");
    takesAll(held.pipe, held.request);
    await settle();
    expect(settled).toBe(true);
    let again = false;
    void whenNamed(state).then(() => {
      again = true;
    });
    await settle();
    expect(again).toBe(true);
  });

  test("namedWithin waits for the name, no longer than its bound", async () => {
    const held: { pipe?: FakePipe; request?: JsonObject } = {};
    const { $, state, timers } = engine((pipe, request) => {
      held.pipe = pipe;
      held.request = request;
    });
    startPipe($, state);
    await settle();
    let done = false;
    void namedWithin($, state, 3_000).then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    if (held.pipe === undefined || held.request === undefined) throw new Error("no name");
    takesAll(held.pipe, held.request);
    await settle();
    expect(done).toBe(true);
    // Never named: the bound ends the wait.
    const other = engine(silent);
    startPipe(other.$, other.state);
    await settle();
    let late = false;
    void namedWithin(other.$, other.state, 3_000).then(() => {
      late = true;
    });
    await settle();
    expect(late).toBe(false);
    fireTimer(other.timers, 3_000);
    await settle();
    expect(late).toBe(true);
    expect(timers.filter((t) => t.ms === 3_000 && !t.cancelled)).toEqual([]);
  });

  test("namedWithin does not wait while no daemon's socket is there", async () => {
    const { $, state, files, timers } = engine();
    files.delete(SOCKET);
    await namedWithin($, state, 3_000);
    expect(timers.filter((t) => t.ms === 3_000)).toEqual([]);
  });
});
