// The `*` hook that keeps samples of every event (DR-0070), against a
// stand-in engine whose process.run runs the argv for real: what it keeps of
// each kind, when it writes them and where (the session's directory under the
// state dir, a file of JSON lines per kind), how a kind's file is kept, and
// that every event goes on through `next` whatever comes of keeping it.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type EventSampleLine, EventSampleLineSchema } from "@ccmsg/protocol/event-samples";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { Engine, HookArgs, HookedEvent, HookOf, On, StarHook } from "./engine.ts";
import {
  EVENT_SAMPLES_WRITE_INTERVAL_MS,
  type EventSamplesHost,
  type EventSamplesState,
  kindOf,
  measureArgv,
  newEventSamplesState,
  registerEventSamples,
  writeArgv,
  WRITE_SCRIPT,
} from "./event-samples.ts";

const SID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const MB = 1024 * 1024;

interface Ran {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run `argv` with `stdin`, as the engine's process.run does. */
async function runReal(argv: readonly string[], stdin: string | undefined): Promise<Ran> {
  const proc = Bun.spawn([...argv], {
    stdin: Buffer.from(stdin ?? ""),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

interface Fake {
  $: Engine;
  /** Each process.run: the argv and its standard input. */
  runs: { argv: readonly string[]; stdin: string | undefined }[];
  /** The id the session has now (`$.session.id()`). */
  sid: { value: string };
  logs: string[];
  env: Record<string, string | undefined>;
  /** How many `$.process.open` were asked. */
  opens: number;
  /** What process.run does: runs the argv for real when absent. */
  run?: (argv: readonly string[], stdin: string | undefined) => Promise<Ran>;
}

const unused = (): never => {
  throw new Error("not used by the event samples");
};

let stateDir: string;
beforeEach(() => {
  setSystemTime(new Date(T0));
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-hook-samples-"));
});
afterEach(() => {
  setSystemTime();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function fakeEngine(): Fake {
  const runs: Fake["runs"] = [];
  const logs: string[] = [];
  const env: Fake["env"] = { HOME: "/home/k", CCMSG_STATE_DIR: stateDir };
  const sid = { value: SID };
  const fake: Fake = { $: engineOf(), runs, sid, logs, env, opens: 0 };
  return fake;

  function engineOf(): Engine {
    return {
      plugin: { root: "/plugin" },
      session: {
        id: async () => sid.value,
        root: async () => "/w",
        surfaces: async () => ["terminal"],
        model: async () => "claude-opus-5-5",
        usage: async () => ({ context: { window: 1 } }),
        version: async () => ({ version: "2.1.339", base: "2.1.339" }),
        append: unused,
        send: unused,
      },
      turn: { abort: unused },
      command: { run: unused },
      agent: { list: unused, spawn: unused, call: unused },
      store: { get: unused, set: unused, delete: unused, keys: unused },
      prompt: { read: unused, fill: unused },
      process: {
        run: async (argv, init) => {
          runs.push({ argv, stdin: init?.stdin });
          return fake.run !== undefined ? fake.run(argv, init?.stdin) : runReal(argv, init?.stdin);
        },
        spawn: unused,
        // At a process's end, session.end's `$.process.open` is refused.
        open: async () => {
          fake.opens += 1;
          throw new Error("process.open is refused in session.end");
        },
        send: unused,
        read: unused,
      },
      tool: { register: unused },
      env: { get: async (name) => env[name] },
      fs: { exists: async () => true, read: unused, write: unused },
      clock: { now: async () => Date.now(), after: () => ({ cancel: () => {} }) },
      ui: {
        log: (text) => {
          logs.push(text);
        },
      },
    };
  }
}

/** The module's `*` hook and its `.catch`, as registerEventSamples gives them
 * (with `isOwnTalk` when given). */
function registered(
  state: EventSamplesState,
  isOwnTalk?: (event: string, e: unknown) => boolean,
): { hook: StarHook; caught: StarHook; host: EventSamplesHost } {
  const held: Partial<{ [K in HookedEvent]: HookArgs[K] }> = {};
  const caughtBy: Partial<{ [K in HookedEvent]: HookOf[K] }> = {};
  const on: On = (event, ...args) => {
    held[event] = args;
    return {
      catch: (handler) => {
        caughtBy[event] = handler;
      },
    };
  };
  const host: EventSamplesHost = state;
  registerEventSamples(on, host, isOwnTalk);
  const hook = held["*"]?.[0];
  const caught = caughtBy["*"];
  if (hook === undefined || caught === undefined) throw new Error("`*` not registered");
  expect(Object.keys(held)).toEqual(["*"]);
  return { hook, caught, host };
}

/** A `next` for `event` that counts its calls and answers `answer`. */
function nextOf(event: string, answer: unknown = { passed: event }) {
  const calls: unknown[] = [];
  const next = Object.assign(
    (e: unknown) => {
      calls.push(e);
      return answer;
    },
    { event },
  );
  return { calls, next };
}

/** Fire `event` with `e` through the hook and settle what it answers. */
async function fire(
  fake: Fake,
  hook: StarHook,
  event: string,
  e: unknown,
): Promise<{ answer: unknown; calls: unknown[] }> {
  const { calls, next } = nextOf(event);
  const answer = await hook(fake.$, e, next);
  return { answer, calls };
}

/** Let a write started in the background (the hourly one) run to its end. */
async function settled(host: EventSamplesHost): Promise<void> {
  await host.eventSamples.writing;
}

/** The directory of session `sid`'s samples. */
const dirOf = (sid = SID): string => path.join(stateDir, "sessions", `${sid}.event-samples`);

const LineTextSchema = jsonText(EventSampleLineSchema);

/** The lines of the kind's file `name` of session `sid`, read; none when the
 * file is not there. */
function linesOf(name: string, sid = SID): EventSampleLine[] {
  const file = path.join(dirOf(sid), name);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((text) => {
      const read = parseWith(LineTextSchema, text);
      if (!read.ok) throw new Error(`${name}: ${read.failure.summary}`);
      return read.value;
    });
}

const eventsOf = (name: string, sid = SID): unknown[] => linesOf(name, sid).map((l) => l.event);

/** The write runs (not the measures) made so far. */
const writes = (fake: Fake) => fake.runs.filter((r) => r.argv[2] === WRITE_SCRIPT);

describe("the kinds", () => {
  test("an event's name is its kind; session.append's door, session.state's status (and what it waits for), a tool event's tool and SessionStart's source tell their kinds apart", () => {
    expect(kindOf("turn.start", { turnId: "t" })).toBe("turn.start");
    expect(kindOf("session.append", { door: "prompt", uuid: "u" })).toBe("session.append:prompt");
    expect(kindOf("session.append", { door: "response" })).toBe("session.append:response");
    expect(kindOf("session.append", { uuid: "u" })).toBe("session.append:?");
    expect(kindOf("session.state", { status: "busy" })).toBe("session.state:busy");
    expect(kindOf("session.state", { status: "waiting", waitingFor: "permission prompt" })).toBe(
      "session.state:waiting:permission prompt",
    );
    expect(kindOf("session.state", {})).toBe("session.state:?");
    expect(kindOf("tool.call", { tool: "Bash", command: "ls" })).toBe("tool.call:Bash");
    expect(kindOf("classic.PreToolUse", { tool: "Edit" })).toBe("classic.PreToolUse:Edit");
    expect(kindOf("classic.PostToolUse", { tool_name: "Write" })).toBe("classic.PostToolUse:Write");
    expect(kindOf("tool.judge", {})).toBe("tool.judge:?");
    expect(kindOf("classic.SessionStart", { source: "resume" })).toBe(
      "classic.SessionStart:resume",
    );
  });
});

describe("passing the event on", () => {
  test("every event goes on through next once, its answer as next answered it", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    for (const event of ["engine.create", "session.start", "session.state", "ui.render"]) {
      const e = { n: event };
      const { answer, calls } = await fire(fake, hook, event, e);
      expect(answer).toEqual({ passed: event });
      expect(calls).toEqual([e]);
    }
  });

  // turn.step is a stream: what next answers (the stream beneath) is handed
  // back as it is, not wrapped in a promise.
  test("a streaming event's stream is returned as next answered it", () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    const stream = (async function* () {
      yield 1;
    })();
    const { next } = nextOf("turn.step", stream);
    expect(hook(fake.$, { messages: [] }, next)).toBe(stream);
  });

  test("a failure in keeping the event does not stop next", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    state.eventSamples.kinds.get = () => {
      throw new Error("kinds broke");
    };
    const { hook } = registered(state);
    const { answer, calls } = await fire(fake, hook, "turn.start", { turnId: "t" });
    expect(answer).toEqual({ passed: "turn.start" });
    expect(calls).toHaveLength(1);
  });

  test("session.end goes on once its write failed", async () => {
    const fake = fakeEngine();
    fake.run = async () => {
      throw new Error("no shell");
    };
    const { hook } = registered(newEventSamplesState());
    const { answer, calls } = await fire(fake, hook, "session.end", { sessionId: SID });
    expect(answer).toEqual({ passed: "session.end" });
    expect(calls).toHaveLength(1);
    expect(fake.logs.some((l) => l.includes("event samples not written"))).toBe(true);
  });

  test("the .catch passes the event on", () => {
    const fake = fakeEngine();
    const { caught } = registered(newEventSamplesState());
    const { calls, next } = nextOf("turn.start");
    expect(caught(fake.$, { a: 1 }, next)).toEqual({ passed: "turn.start" });
    expect(calls).toEqual([{ a: 1 }]);
  });
});

describe("what is kept", () => {
  test("each kind keeps its 10 newest, newest first", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    for (let n = 1; n <= 12; n++) await fire(fake, hook, "turn.start", { n });
    await fire(fake, hook, "session.append", { door: "prompt", n: 1 });
    await fire(fake, hook, "session.append", { door: "response", n: 1 });
    const kinds = state.eventSamples.kinds;
    expect(kinds.get("turn.start")?.map((r) => r.event)).toEqual(
      [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((n) => ({ n })),
    );
    expect(kinds.get("session.append:prompt")).toHaveLength(1);
    expect(kinds.get("session.append:response")).toHaveLength(1);
  });

  test("the event is kept whole, the object the engine handed", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    const e = Object.freeze({ messages: ["x".repeat(3 * MB)] });
    await fire(fake, hook, "turn.step", e);
    expect(state.eventSamples.kinds.get("turn.step")?.[0]?.event).toBe(e);
  });

  // The write's own process.run holds the lines written: kept, they would
  // come back in the next write.
  test("the process.run of the samples' own measure and write is not kept", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    await fire(fake, hook, "process.run", { argv: measureArgv(dirOf(), ["k.jsonl"]) });
    await fire(fake, hook, "process.run", { argv: writeArgv(dirOf()), init: { stdin: "x" } });
    await fire(fake, hook, "process.run", { argv: ["git", "status"] });
    expect(state.eventSamples.kinds.get("process.run")?.map((r) => r.event)).toEqual([
      { argv: ["git", "status"] },
    ]);
  });
});

// The module's own talk with the daemon on its pipe (module-pipe.ts) comes
// with every request: passed on, not kept (DR-0071 Q2).
describe("the module's own talk", () => {
  test("an event isOwnTalk picks out goes on through next and is not kept", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const own = { token: "tok_pipe" };
    const { hook } = registered(state, (_event, e) => e === own);
    const passed = await fire(fake, hook, "process.read", own);
    expect(passed.calls).toEqual([own]);
    await fire(fake, hook, "process.read", { token: "tok_other" });
    expect(state.eventSamples.kinds.get("process.read")?.map((r) => r.event)).toEqual([
      { token: "tok_other" },
    ]);
  });
});

describe("when the samples are written", () => {
  test("not within an hour of the module's load; by the first event an hour after", async () => {
    const fake = fakeEngine();
    const { hook, host } = registered(newEventSamplesState());
    await fire(fake, hook, "turn.start", { n: 1 });
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS - 1));
    await fire(fake, hook, "turn.start", { n: 2 });
    await settled(host);
    expect(fake.runs).toHaveLength(0);
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "turn.start", { n: 3 });
    await settled(host);
    expect(writes(fake)).toHaveLength(1);
    expect(eventsOf("turn.start.jsonl")).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  test("not again within an hour of a write; again an hour after it", async () => {
    const fake = fakeEngine();
    const { hook, host } = registered(newEventSamplesState());
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "turn.start", { n: 1 });
    await settled(host);
    expect(writes(fake)).toHaveLength(1);
    setSystemTime(new Date(T0 + 2 * EVENT_SAMPLES_WRITE_INTERVAL_MS - 1));
    await fire(fake, hook, "turn.start", { n: 2 });
    await settled(host);
    expect(writes(fake)).toHaveLength(1);
    setSystemTime(new Date(T0 + 2 * EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "turn.start", { n: 3 });
    await settled(host);
    expect(writes(fake)).toHaveLength(2);
    expect(eventsOf("turn.start.jsonl")).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  // `$` is still empty at engine.create: a write due then waits for the
  // next event.
  test("engine.create starts no write", async () => {
    const fake = fakeEngine();
    const { hook, host } = registered(newEventSamplesState());
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "engine.create", {});
    await settled(host);
    expect(fake.runs).toHaveLength(0);
    await fire(fake, hook, "session.start", {});
    await settled(host);
    expect(writes(fake)).toHaveLength(1);
  });

  test("session.end writes before it goes on, whatever the throttle, as the ending session", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    const ending = "11111111-2222-4333-8444-555555555555";
    await fire(fake, hook, "turn.start", { n: 1 });
    let atNext: unknown[] = [];
    const next = Object.assign(
      (e: unknown) => {
        atNext = eventsOf("turn.start.jsonl", ending);
        return e;
      },
      { event: "session.end" },
    );
    await hook(fake.$, { sessionId: ending, reason: "clear" }, next);
    expect(atNext).toEqual([{ n: 1 }]);
    expect(fs.readdirSync(dirOf(ending)).sort()).toEqual(["session.end.jsonl", "turn.start.jsonl"]);
    expect(fs.existsSync(dirOf(SID))).toBe(false);
  });

  // The issue 2026-12-01-event-samples-exit-not-taken: at a process's end
  // (/exit, Ctrl+D) the module's pipe to the daemon is gone and
  // `$.process.open` is refused; the samples are written all the same, and
  // nothing is asked of the daemon.
  test("at a process's end, with no pipe to the daemon, session.end writes the samples", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "turn.start", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID, reason: "prompt_input_exit" });
    expect(eventsOf("turn.start.jsonl")).toEqual([{ n: 1 }]);
    expect(linesOf("session.end.jsonl").map((l) => l.kind)).toEqual(["session.end"]);
    expect(fake.opens).toBe(0);
    expect(fake.logs).toEqual([]);
  });

  test("what is written leaves the memory: the next write adds only what came after", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    await fire(fake, hook, "turn.start", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(state.eventSamples.kinds.get("turn.start")).toBeUndefined();
    await fire(fake, hook, "turn.start", { n: 2 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(eventsOf("turn.start.jsonl")).toEqual([{ n: 1 }, { n: 2 }]);
    expect(eventsOf("session.end.jsonl")).toEqual([{ sessionId: SID }, { sessionId: SID }]);
  });
});

describe("what is written", () => {
  test("into the session's directory under the state dir, readable by the user alone, a line per sample with its kind, the engine's version and when it was received", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "classic.PostToolUse", { tool_name: "Edit" });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(fs.readdirSync(dirOf()).sort()).toEqual([
      "classic.PostToolUse_Edit.jsonl",
      "session.end.jsonl",
    ]);
    expect(linesOf("classic.PostToolUse_Edit.jsonl")).toEqual([
      {
        kind: "classic.PostToolUse:Edit",
        claude_code_version: "2.1.339",
        received_at: new Date(T0).toISOString(),
        event: { tool_name: "Edit" },
      },
    ]);
    expect(fs.statSync(dirOf()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dirOf(), "session.end.jsonl")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dirOf()).filter((n) => n.startsWith(".tmp-"))).toEqual([]);
  });

  test("the state dir is the daemon's: XDG_STATE_HOME's ccmsg, else HOME's", async () => {
    const fake = fakeEngine();
    fake.env.CCMSG_STATE_DIR = undefined;
    fake.env.XDG_STATE_HOME = "/x/state";
    fake.run = async () => ({ exitCode: 0, stdout: "", stderr: "" });
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(fake.runs[0]?.argv.slice(4)).toEqual([
      `/x/state/ccmsg/sessions/${SID}.event-samples`,
      "session.end.jsonl",
    ]);
    fake.env.XDG_STATE_HOME = undefined;
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(fake.runs.at(-2)?.argv[4]).toBe(
      `/home/k/.local/state/ccmsg/sessions/${SID}.event-samples`,
    );
  });

  test("kinds whose files are one go into it by time, each line with its kind", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "x:y", { n: 1 });
    setSystemTime(new Date(T0 + 1));
    await fire(fake, hook, "x/y", { n: 2 });
    setSystemTime(new Date(T0 + 2));
    await fire(fake, hook, "x:y", { n: 3 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(linesOf("x_y.jsonl").map((l) => [l.kind, l.event])).toEqual([
      ["x:y", { n: 1 }],
      ["x/y", { n: 2 }],
      ["x:y", { n: 3 }],
    ]);
  });

  test("the sizes are applied: past 2 MB the older are dropped", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    for (let n = 1; n <= 3; n++) await fire(fake, hook, "turn.step", { n, body: "x".repeat(MB) });
    await fire(fake, hook, "session.end", { sessionId: SID });
    // 1 MB + 1 MB and a bit is past 2 MB: the 2 newest are kept anyway.
    expect(eventsOf("turn.step.jsonl")).toEqual([
      { n: 2, body: "x".repeat(MB) },
      { n: 3, body: "x".repeat(MB) },
    ]);
  });

  test("two events of 5 MB: both written", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    for (let n = 1; n <= 3; n++)
      await fire(fake, hook, "turn.step", { n, body: "x".repeat(5 * MB) });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(eventsOf("turn.step.jsonl")).toEqual([
      { n: 2, body: "x".repeat(5 * MB) },
      { n: 3, body: "x".repeat(5 * MB) },
    ]);
  });

  test("an event JSON does not hold is left out", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "odd.event", { n: 1n });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(fs.existsSync(path.join(dirOf(), "odd.event.jsonl"))).toBe(false);
  });

  test("http.fetch: the body cut to 4 KiB, its size kept, the credentials hidden", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    const e = Object.freeze({
      url: "https://h/v1/messages",
      init: Object.freeze({
        method: "POST",
        headers: Object.freeze({
          authorization: "Bearer sk-x",
          "x-api-key": "sk-y",
          "x-app": "cli",
        }),
        body: "b".repeat(9000),
      }),
    });
    await fire(fake, hook, "http.fetch", e);
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(linesOf("http.fetch.jsonl")).toEqual([
      {
        kind: "http.fetch",
        claude_code_version: "2.1.339",
        received_at: new Date(T0).toISOString(),
        truncated: { "init.body": 9000 },
        event: {
          url: "https://h/v1/messages",
          init: {
            method: "POST",
            headers: { authorization: "<redacted>", "x-api-key": "<redacted>", "x-app": "cli" },
            body: "b".repeat(4096),
          },
        },
      },
    ]);
    expect(fs.readFileSync(path.join(dirOf(), "http.fetch.jsonl"), "utf8")).not.toContain("sk-");
  });

  test("other events are kept whole, a body among them", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    const e = { init: { body: "b".repeat(9000), headers: { authorization: "a" } } };
    await fire(fake, hook, "other.fetch", e);
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(linesOf("other.fetch.jsonl")[0]?.event).toEqual(e);
  });
});

/** The inode of the kind's file `name`: the same after an append, another
 * after a rewrite (a new file renamed over it). */
const inodeOf = (name: string): number => fs.statSync(path.join(dirOf(), name)).ino;

describe("the cut goes by the event a kind is of", () => {
  test("an http.fetch kind told apart by a separator is cut the same", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    state.eventSamples.kinds.set("http.fetch:POST", [
      { event: { init: { headers: { "X-Api-Key": "sk-z" }, body: "b".repeat(5000) } }, at: T0 },
    ]);
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(linesOf("http.fetch_POST.jsonl")[0]).toMatchObject({
      kind: "http.fetch:POST",
      truncated: { "init.body": 5000 },
      event: { init: { headers: { "X-Api-Key": "<redacted>" }, body: "b".repeat(4096) } },
    });
  });
});

describe("how a kind's file is kept", () => {
  test("lines that fit are appended; past 10 the file is rewritten with the 10 newest", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    for (let n = 1; n <= 6; n++) await fire(fake, hook, "k", { n });
    await fire(fake, hook, "session.end", { sessionId: SID });
    const first = inodeOf("k.jsonl");
    for (let n = 7; n <= 10; n++) await fire(fake, hook, "k", { n });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(inodeOf("k.jsonl")).toBe(first);
    expect(eventsOf("k.jsonl")).toHaveLength(10);
    for (let n = 11; n <= 13; n++) await fire(fake, hook, "k", { n });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(inodeOf("k.jsonl")).not.toBe(first);
    expect(eventsOf("k.jsonl")).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => ({ n })));
    expect(fs.statSync(path.join(dirOf(), "k.jsonl")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dirOf()).filter((n) => n.startsWith(".tmp-"))).toEqual([]);
  });

  test("past 2 MB with the file's lines, the older go and the 2 newest stay", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "turn.step", { n: 1, body: "x".repeat(MB) });
    await fire(fake, hook, "session.end", { sessionId: SID });
    await fire(fake, hook, "turn.step", { n: 2, body: "x".repeat(MB) });
    await fire(fake, hook, "turn.step", { n: 3, body: "x".repeat(MB) });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(eventsOf("turn.step.jsonl").map((e) => JSON.stringify(e).slice(0, 6))).toEqual([
      '{"n":2',
      '{"n":3',
    ]);
  });

  test("a file another process wrote is kept with the new lines (a resumed session)", async () => {
    fs.mkdirSync(dirOf(), { recursive: true });
    const before = Array.from(
      { length: 9 },
      (_, i) =>
        `{"kind":"k","received_at":"2026-11-01T00:00:0${String(i)}.000Z","event":{"old":${String(i)}}}\n`,
    ).join("");
    fs.writeFileSync(path.join(dirOf(), "k.jsonl"), before);
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "k", { n: 1 });
    await fire(fake, hook, "k", { n: 2 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(eventsOf("k.jsonl")).toEqual([
      ...Array.from({ length: 8 }, (_, i) => ({ old: i + 1 })),
      { n: 1 },
      { n: 2 },
    ]);
  });

  // A rewrite goes to a file of its own, renamed over the kind's once whole.
  test("a rewrite cut short leaves the file as it was; an append before it in the same write stays", async () => {
    fs.mkdirSync(dirOf(), { recursive: true });
    const held = '{"kind":"k","received_at":"2026-11-01T00:00:00.000Z","event":{"old":0}}\n';
    fs.writeFileSync(path.join(dirOf(), "k.jsonl"), held);
    // `a.jsonl` takes its one line; `k.jsonl` is to keep its line and take
    // two, but the input ends after one.
    const input = 'a.jsonl\ta\t0\t0\t1\n{"a":1}\nk.jsonl\tr\t0\t1\t2\n{"k":1}\n';
    const ran = await runReal(writeArgv(dirOf()), input);
    expect(ran.exitCode).not.toBe(0);
    expect(ran.stderr).toContain("k.jsonl");
    expect(fs.readFileSync(path.join(dirOf(), "k.jsonl"), "utf8")).toBe(held);
    expect(fs.readFileSync(path.join(dirOf(), "a.jsonl"), "utf8")).toBe('{"a":1}\n');
    expect(fs.readdirSync(dirOf()).sort()).toEqual(["a.jsonl", "k.jsonl"]);
  });

  test("a rewrite replaces the file with the lines kept and the new ones", async () => {
    fs.mkdirSync(dirOf(), { recursive: true });
    fs.writeFileSync(path.join(dirOf(), "k.jsonl"), "1\n2\n3\n");
    const ran = await runReal(writeArgv(dirOf()), "k.jsonl\tr\t1\t1\t2\n4\n5\n");
    expect(ran).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(fs.readFileSync(path.join(dirOf(), "k.jsonl"), "utf8")).toBe("2\n4\n5\n");
  });
});

// The samples are a sampling: a write that fails is logged, and its samples
// are not kept to be written again.
describe("a write that fails", () => {
  test("not measured: nothing written, said in the log, the samples gone from the memory", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    fake.run = async () => ({ exitCode: 1, stdout: "", stderr: "denied" });
    await fire(fake, hook, "turn.start", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(writes(fake)).toEqual([]);
    expect(fake.logs.some((l) => l.includes("not measured: exit 1: denied"))).toBe(true);
    expect(state.eventSamples.kinds.size).toBe(0);
    fake.run = undefined;
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(eventsOf("turn.start.jsonl")).toEqual([]);
  });

  test("not written: said in the log, the samples gone from the memory", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    fake.run = async (argv) =>
      argv[2] === WRITE_SCRIPT
        ? { exitCode: 3, stdout: "", stderr: "mv failed" }
        : { exitCode: 0, stdout: "", stderr: "" };
    await fire(fake, hook, "a", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(state.eventSamples.kinds.size).toBe(0);
    expect(
      fake.logs.some((l) => l.includes("not written") && l.includes("exit 3: mv failed")),
    ).toBe(true);
  });

  test("a process.run that throws: said in the log, the samples gone from the memory", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    fake.run = async () => {
      throw new Error("no shell");
    };
    await fire(fake, hook, "a", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(state.eventSamples.kinds.size).toBe(0);
  });
});

// DR-0071 §7: a session started with `-p` (no composer) is not one ccmsg
// serves. Once session.start has said so, nothing is kept and nothing
// written, its session.end's included.
describe("a session without a composer", () => {
  test("keeps no sample and writes none", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook, host } = registered(state);
    await fire(fake, hook, "engine.create", { n: 0 });
    host.interactive = false;
    await fire(fake, hook, "turn.start", { n: 1 });
    const { calls } = await fire(fake, hook, "session.end", { sessionId: SID });
    expect(calls).toHaveLength(1);
    expect(state.eventSamples.kinds.size).toBe(0);
    expect(fake.runs).toEqual([]);
    expect(fs.existsSync(path.join(stateDir, "sessions"))).toBe(false);
  });
});
