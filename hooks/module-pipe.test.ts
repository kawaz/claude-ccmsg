// The module's pipe to the daemon (DR-0071) against a stand-in engine: the
// pipe opened while the daemon's socket is there and opened again after it
// ends, the run named and named again when the daemon could not tell the
// process yet, and each reply handed to the request it names. How a session
// event starts the pipe is register.test.ts's.
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@ccmsg/protocol";
import type { Engine } from "./engine.ts";
import { type FakeDaemon, type FakePipe, fakePipes, takesAll } from "./fake-pipe.ts";
import {
  askOverPipe,
  NAME_RETRY_MS,
  newPipeState,
  PIPE_REOPEN_MAX_MS,
  PIPE_REOPEN_MIN_MS,
  PIPE_STABLE_MS,
  type PipeState,
  startPipe,
} from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";
import type { SidecarState } from "./sidecar.ts";
import type { TerminalState } from "./own-terminal.ts";

const SID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SOCKET = "/home/k/.local/state/ccmsg/daemon.sock";

interface Timer {
  ms: number;
  fn: () => void;
  cancelled: boolean;
}

type Host = PipeState & Pick<SidecarState, "run"> & LifecycleState & TerminalState;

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
    http: { fetch: unused },
    fs: {
      exists: async (path) => files.has(path),
      read: async (path) => {
        if (path === "/plugin/package.json") return '{ "version": "9.9.9" }';
        throw new Error(`HooksError: $.fs.read(${path}) failed: ENOENT`);
      },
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
  const state: Host = { ...newPipeState(), generation: 0, interactive: true };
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
    expect(await asked).toEqual({ kind: "unanswered", reason: "no reply within 3 s" });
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
