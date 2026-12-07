// The `*` hook that keeps samples of every event (DR-0070), against a
// stand-in engine: what it keeps of each kind, when it writes them and where,
// what it names to the daemon (on the module's pipe, DR-0071), and that every
// event goes on through `next` whatever comes of keeping it.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import * as v from "valibot";
import { EventSampleSchema, eventSamplesTempName } from "@ccmsg/protocol/event-samples";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { Engine, HookArgs, HookedEvent, HookOf, On, StarHook } from "./engine.ts";
import {
  EVENT_SAMPLES_WRITE_INTERVAL_MS,
  type EventSamplesHost,
  type EventSamplesState,
  kindOf,
  newEventSamplesState,
  registerEventSamples,
  writeArgv,
} from "./event-samples.ts";
import { type FakePipe, fakePipes, takesAll } from "./fake-pipe.ts";
import { newPipeState, startPipe } from "./module-pipe.ts";
import { newState } from "./register.ts";

const SID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const MB = 1024 * 1024;

interface Fake {
  $: Engine;
  /** Each process.run: the argv and its standard input. */
  runs: { argv: readonly string[]; stdin: string | undefined }[];
  /** Each request the module asked on its pipe other than the run's name,
   * with the session the run was named as when it came. */
  ops: { op: string; path?: string; sid: string }[];
  /** The id the session has now (`$.session.id()`). */
  sid: { value: string };
  logs: string[];
  env: Record<string, string | undefined>;
  /** What process.run does: exit 0 when absent. */
  run?: (argv: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** A request on the pipe, as far as the fake daemon reads it. */
const PipeRequestSchema = v.object({
  op: v.string(),
  sid: v.optional(v.string()),
  path: v.optional(v.string()),
});

const unused = (): never => {
  throw new Error("not used by the event samples");
};

function fakeEngine(): Fake {
  const runs: Fake["runs"] = [];
  const ops: Fake["ops"] = [];
  const logs: string[] = [];
  const env: Fake["env"] = { HOME: "/home/k", TMPDIR: "/tmp/sess/" };
  const sid = { value: SID };
  // The daemon at the pipe's other end takes every request, and keeps each
  // one but the name with the session the run was named as.
  const named = new Map<FakePipe, string>();
  const pipes = fakePipes((pipe, request) => {
    const read = parseWith(PipeRequestSchema, request);
    if (!read.ok) throw new Error(read.failure.summary);
    const { op, sid: name, path } = read.value;
    if (op === "module_hello" && name !== undefined) named.set(pipe, name);
    else ops.push({ op, ...(path !== undefined ? { path } : {}), sid: named.get(pipe) ?? "" });
    takesAll(pipe, request);
  });
  const fake: Fake = { $: engineOf(), runs, ops, sid, logs, env };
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
        version: async () => ({ version: "2.1.333", base: "2.1.333" }),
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
          return fake.run !== undefined ? fake.run(argv) : { exitCode: 0, stdout: "", stderr: "" };
        },
        spawn: unused,
        open: (request) => pipes.open(request),
        send: (input) => pipes.send(input),
        read: (input) => pipes.read(input),
      },
      tool: { register: unused },
      env: { get: async (name) => env[name] },
      fs: { exists: async () => true, read: async () => '{"version":"9.9.9"}' },
      clock: { now: async () => Date.now(), after: () => ({ cancel: () => {} }) },
      ui: {
        log: (text) => {
          logs.push(text);
        },
      },
    };
  }
}

/** `state` with the module's pipe beside it (no pipe open until
 * `namedAs`), for a session whose composer `interactive` says. */
function hostOf(state: EventSamplesState, interactive?: boolean): EventSamplesHost {
  return Object.assign(state, newPipeState(), interactive !== undefined ? { interactive } : {});
}

/** Open the module's pipe and have the daemon take the run's name as
 * session `sid`, as the session's start does. */
async function namedAs(fake: Fake, state: EventSamplesHost, sid: string): Promise<void> {
  fake.sid.value = sid;
  // The module's other states beside it: the pipe runs the daemon's
  // requests on them.
  startPipe(fake.$, Object.assign(state, { ...newState(), ...state, interactive: true }));
  await settle();
  await settle();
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
  const host = hostOf(state);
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

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const SamplesFileSchema = jsonText(
  v.object({ kinds: v.record(v.string(), v.array(EventSampleSchema)) }),
);

/** The samples file the `at`th write wrote. */
function written(fake: Fake, at = -1) {
  const run = fake.runs.at(at);
  const read = parseWith(SamplesFileSchema, run?.stdin ?? "");
  if (!read.ok) throw new Error(`not a samples file: ${read.failure.summary}`);
  return read.value.kinds;
}

beforeEach(() => setSystemTime(new Date(T0)));
afterEach(() => setSystemTime());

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

  // The write's own process.run holds the whole file: kept, it would carry
  // the previous file into the next.
  test("the process.run that writes the samples is not kept", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    const file = `/tmp/sess/${eventSamplesTempName(SID)}`;
    state.eventSamples.writingTo = file;
    await fire(fake, hook, "process.run", { argv: writeArgv(file), init: { stdin: "{}" } });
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
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "turn.start", { n: 1 });
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS - 1));
    await fire(fake, hook, "turn.start", { n: 2 });
    await settle();
    expect(fake.runs).toHaveLength(0);
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "turn.start", { n: 3 });
    await settle();
    expect(fake.runs).toHaveLength(1);
    expect(written(fake)["turn.start"]?.map((s) => s.event)).toEqual([
      { n: 3 },
      { n: 2 },
      { n: 1 },
    ]);
  });

  test("not again within an hour of a write; again an hour after it", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "turn.start", { n: 1 });
    await settle();
    expect(fake.runs).toHaveLength(1);
    setSystemTime(new Date(T0 + 2 * EVENT_SAMPLES_WRITE_INTERVAL_MS - 1));
    await fire(fake, hook, "turn.start", { n: 2 });
    await settle();
    expect(fake.runs).toHaveLength(1);
    setSystemTime(new Date(T0 + 2 * EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "turn.start", { n: 3 });
    await settle();
    expect(fake.runs).toHaveLength(2);
  });

  // `$` is still empty at engine.create: a write due then waits for the
  // next event.
  test("engine.create starts no write", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    setSystemTime(new Date(T0 + EVENT_SAMPLES_WRITE_INTERVAL_MS));
    await fire(fake, hook, "engine.create", {});
    await settle();
    expect(fake.runs).toHaveLength(0);
    await fire(fake, hook, "session.start", {});
    await settle();
    expect(fake.runs).toHaveLength(1);
  });

  test("session.end writes before it goes on, whatever the throttle, as the ending session", async () => {
    const fake = fakeEngine();
    const { hook, host } = registered(newEventSamplesState());
    const ending = "11111111-2222-4333-8444-555555555555";
    // At /clear's session.end the run is still named as the ending session.
    await namedAs(fake, host, ending);
    fake.sid.value = SID;
    await fire(fake, hook, "turn.start", { n: 1 });
    let runsAtNext = -1;
    const next = Object.assign(
      (e: unknown) => {
        runsAtNext = fake.runs.length;
        return e;
      },
      { event: "session.end" },
    );
    await hook(fake.$, { sessionId: ending, reason: "clear" }, next);
    expect(runsAtNext).toBe(1);
    const file = `/tmp/sess/${eventSamplesTempName(ending)}`;
    expect(fake.runs[0]?.argv).toEqual(writeArgv(file));
    expect(fake.ops).toEqual([{ op: "event_samples", path: file, sid: ending }]);
    expect(Object.keys(written(fake)).sort()).toEqual(["session.end", "turn.start"]);
  });

  test("a write leaves the memory as it was; the next write has the samples again", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    await fire(fake, hook, "turn.start", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(state.eventSamples.kinds.get("turn.start")).toHaveLength(1);
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(written(fake, 1)["turn.start"]?.map((s) => s.event)).toEqual([{ n: 1 }]);
  });
});

describe("what is written", () => {
  test("to $TMPDIR, by a process that keeps it to the user, named to the daemon", async () => {
    const fake = fakeEngine();
    const { hook, host } = registered(newEventSamplesState());
    await namedAs(fake, host, SID);
    await fire(fake, hook, "session.end", { sessionId: SID });
    const file = `/tmp/sess/ccmsg-event-samples-${SID}.json`;
    expect(fake.runs[0]?.argv).toEqual(["/bin/sh", "-c", 'umask 077 && cat > "$1"', "sh", file]);
    expect(fake.ops).toEqual([{ op: "event_samples", path: file, sid: SID }]);
  });

  test("each sample has the engine's version and when it was received", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "turn.start", { n: 1 });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(written(fake)["turn.start"]).toEqual([
      { claude_code_version: "2.1.333", received_at: new Date(T0).toISOString(), event: { n: 1 } },
    ]);
  });

  test("the sizes are applied: past 2 MB the older are dropped, from the memory too", async () => {
    const fake = fakeEngine();
    const state = newEventSamplesState();
    const { hook } = registered(state);
    for (let n = 1; n <= 3; n++) await fire(fake, hook, "turn.step", { n, body: "x".repeat(MB) });
    await fire(fake, hook, "session.end", { sessionId: SID });
    // 1 MB + 1 MB and a bit is past 2 MB: the 2 newest are kept anyway.
    expect(written(fake)["turn.step"]?.map((s) => s.event)).toEqual([
      { n: 3, body: "x".repeat(MB) },
      { n: 2, body: "x".repeat(MB) },
    ]);
    expect(state.eventSamples.kinds.get("turn.step")).toHaveLength(2);
  });

  test("two events of 5 MB: both written", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    for (let n = 1; n <= 3; n++)
      await fire(fake, hook, "turn.step", { n, body: "x".repeat(5 * MB) });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(written(fake)["turn.step"]?.map((s) => s.event)).toEqual([
      { n: 3, body: "x".repeat(5 * MB) },
      { n: 2, body: "x".repeat(5 * MB) },
    ]);
    expect((fake.runs[0]?.stdin ?? "").length).toBeGreaterThan(10 * MB);
  });

  test("an event JSON does not hold is left out", async () => {
    const fake = fakeEngine();
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "odd.event", { n: 1n });
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(written(fake)["odd.event"]).toBeUndefined();
  });

  test("no TMPDIR: nothing written, and said in the log", async () => {
    const fake = fakeEngine();
    fake.env.TMPDIR = undefined;
    const { hook } = registered(newEventSamplesState());
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(fake.runs).toHaveLength(0);
    expect(fake.logs).toContain("ccmsg: event samples not written: no TMPDIR");
  });

  test("a write that fails is not named to the daemon", async () => {
    const fake = fakeEngine();
    fake.run = async () => ({ exitCode: 1, stdout: "", stderr: "denied" });
    const { hook, host } = registered(newEventSamplesState());
    await namedAs(fake, host, SID);
    await fire(fake, hook, "session.end", { sessionId: SID });
    expect(fake.ops).toEqual([]);
    expect(fake.logs.some((l) => l.includes("exit 1: denied"))).toBe(true);
  });
});

// DR-0071 §7: a session started with `-p` (no composer) is not one ccmsg
// serves. Once session.start has said so, nothing is kept, nothing written,
// and nothing named to the daemon, its session.end's included.
describe("a session without a composer", () => {
  test("keeps no sample, writes none and names none to the daemon", async () => {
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
    expect(fake.ops).toEqual([]);
  });
});
