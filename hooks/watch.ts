// The tool `watch` (DR-0077): an agent registers a command, and the module
// runs it and adds its output to the main conversation as it changes.
//
// - The tool (§14): answered at `tool.run`, after the call went through
//   permission (WT-Q9, as agy's). Only the main conversation's calls are
//   taken (WT-Q13). `run` asks the daemon to register (`watch_run`), which
//   draws the id (W8), and the module starts judging it; `abort` and
//   `status` are the daemon's to answer.
// - The command runs in the watch child (`ccmsg sidecar watch`, §15), one
//   child for the load, opened when the first registration starts and again
//   after it ended. The child selects the messages to tell (`match`); its
//   lines go to each registration's judge (watch-judge.ts), which gathers
//   them into notices and sends them (`buffer`).
// - Notices go into the main conversation the way agy's responses do
//   (conversation-append.ts, §16): with a wake for the output, the failures
//   and the recovery, without one for the text that a registration ended.
// - The daemon is told each record as it changes, and every record again
//   (with the ends it was not told) whenever it takes the run's name (§17
//   状態の送り直し). The daemon's watch.start starts a registration this
//   process ran under an earlier load of the module, one of its session
//   (§18), or one of its cwd moved to it (§8); its watch.stop stops one (a
//   move away ends it here without a word, as it goes on elsewhere); its
//   watch.note adds a text of the moves of the cwd's registrations, without
//   a turn (§20).
import * as v from "valibot";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import { RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import type { NoticeAppendResult, SidecarArgs, SidecarResult } from "@ccmsg/protocol/sidecar";
import {
  readWatchCall,
  WatchAbortResponseSchema,
  type WatchEnded,
  watchEndText,
  WatchFieldsSchema,
  watchPlanOf,
  type WatchRecord,
  WatchReportResponseSchema,
  WatchRunResponseSchema,
  watchSpecProblem,
  WatchStatusResponseSchema,
  watchStatusOf,
} from "@ccmsg/protocol/watch";
import { type WatchChildRequest, WatchChildEventLineSchema } from "@ccmsg/protocol/watch-child";
import { type AppendHost, appendToConversation } from "./conversation-append.ts";
import type { Engine } from "./engine.ts";
import { lineSplitter, type PipeOpOutcome, pipeOp } from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";
import { inputRefusalText, WATCH_DESCRIPTION } from "./tool-descriptions.ts";
import { type JudgeHost, WatchJudge } from "./watch-judge.ts";

/** A child the module holds open for the registrations' commands. */
interface WatchChild {
  readonly token: string;
  /** It ended, or a write to it was refused: no run is started on it. */
  ended: boolean;
  /** The registrations whose run was started on it and has not ended:
   * only their lines are taken from it, and their stops go to it. */
  readonly runs: Set<string>;
}

export interface WatchToolState {
  watch: {
    /** The registrations this load runs, by id. */
    judges: Map<string, WatchJudge>;
    /** The child new runs start on. */
    child?: WatchChild;
    /** Every child still read: the one above, and one left behind (a write
     * to it was refused) whose runs are still on. */
    children: WatchChild[];
    /** The open under way, so two starts open one child. */
    opening?: Promise<WatchChild | undefined>;
    /** Registrations that ended while the daemon could not be told. */
    endedUntold: WatchEnded[];
    /** The ids whose `abort` this module asked: the tool's result says they
     * ended, so the daemon's watch.stop adds nothing for them (W16). */
    ownAborts: Set<string>;
    /** Whether the report at each name is hooked on the pipe. */
    listening: boolean;
  };
}

export function newWatchToolState(): WatchToolState {
  return {
    watch: {
      judges: new Map(),
      children: [],
      endedUntold: [],
      ownAborts: new Set(),
      listening: false,
    },
  };
}

/** What the watch reads and writes: its own state, the pipe its requests go
 * on, the conversation its notices go into, and the session's id. */
export type WatchHost = WatchToolState & AppendHost & Pick<LifecycleState, "sid">;

// --- the watch child -----------------------------------------------------------------

/** `ccmsg sidecar watch`, beside this module. */
function watchChildArgv(root: string): string[] {
  return [`${root}/bin/ccmsg`, "sidecar", "watch"];
}

/** The child open now, or one opened for it; undefined when none opens. */
async function watchChild($: Engine, state: WatchHost): Promise<WatchChild | undefined> {
  const held = state.watch.child;
  if (held !== undefined && !held.ended) return held;
  state.watch.opening ??= openWatchChild($, state).finally(() => {
    state.watch.opening = undefined;
  });
  return state.watch.opening;
}

async function openWatchChild($: Engine, state: WatchHost): Promise<WatchChild | undefined> {
  let opened: { token: string; pid: number };
  try {
    opened = await $.process.open({ argv: watchChildArgv($.plugin.root) });
  } catch (e) {
    $.ui.log(`ccmsg watch: the watch child is not opened: ${errorText(e)}`, { to: "debug" });
    return undefined;
  }
  const child: WatchChild = { token: opened.token, ended: false, runs: new Set() };
  state.watch.child = child;
  state.watch.children.push(child);
  void readWatchChild($, state, child);
  return child;
}

/** Read the child until it ends, each line of a run started on it to its
 * registration's judge. When it ends, every run still on it is ended with
 * it (a failure). */
async function readWatchChild($: Engine, state: WatchHost, child: WatchChild): Promise<void> {
  const onLine = lineSplitter((line) => {
    const read = parseWith(WatchChildEventLineSchema, line);
    if (!read.ok) {
      $.ui.log(`ccmsg watch: dropped a line of the child's: ${line.slice(0, 200)}`, {
        to: "debug",
      });
      return;
    }
    const ev = read.value;
    if (ev.ev === "refused") {
      $.ui.log(`ccmsg watch: the child refused ${ev.id ?? "a line"}: ${ev.reason}`, {
        to: "debug",
      });
    }
    if (ev.id === undefined || !child.runs.has(ev.id)) return;
    if (ev.ev === "exit" || ev.ev === "start_failed") child.runs.delete(ev.id);
    state.watch.judges.get(ev.id)?.onEvent(ev);
  });
  try {
    for (;;) {
      const piece = await $.process.read({ token: child.token });
      if ("exit" in piece) break;
      if (piece.stream === "stdout") onLine(piece.text);
      else $.ui.log(`ccmsg watch child: ${piece.text.trimEnd()}`, { to: "debug" });
    }
  } catch (e) {
    $.ui.log(`ccmsg watch: ${errorText(e)}`, { to: "debug" });
  }
  child.ended = true;
  state.watch.children = state.watch.children.filter((c) => c !== child);
  const at = await $.clock.now();
  const left = [...child.runs];
  child.runs.clear();
  for (const id of left) {
    state.watch.judges.get(id)?.onEvent({
      ev: "exit",
      id,
      at,
      code: null,
      signal: null,
      killed_by: null,
      stderr_head: "watch の子プロセスが終わった",
    });
  }
}

/** Tell the judge of `id` its run did not start, for `error`. */
async function startFailed($: Engine, state: WatchHost, id: string, error: string): Promise<void> {
  state.watch.judges.get(id)?.onEvent({ ev: "start_failed", id, at: await $.clock.now(), error });
}

/** Write `request` to a watch child: a start to the child new runs start
 * on (opened when there is none), a stop or a forget to the child the
 * registration's run is on (or that one), a sent to the child the run is on
 * only. A start that cannot be written is a run that did not start, and the
 * child that refused it is left behind (no more runs start on it). Other
 * refusals are logged. */
async function toChild($: Engine, state: WatchHost, request: WatchChildRequest): Promise<void> {
  const holding =
    request.op === "start" ? undefined : state.watch.children.find((c) => c.runs.has(request.id));
  if (request.op === "sent" && holding === undefined) return;
  const child = holding ?? (await watchChild($, state));
  if (child === undefined) {
    if (request.op === "start") {
      await startFailed($, state, request.id, "watch の子プロセスを起動できなかった");
    }
    return;
  }
  if (request.op === "start") child.runs.add(request.id);
  try {
    await $.process.send({ token: child.token, text: `${JSON.stringify(request)}\n` });
  } catch (e) {
    $.ui.log(`ccmsg watch: ${request.op} ${request.id} not sent: ${errorText(e)}`, {
      to: "debug",
    });
    if (request.op !== "start") return;
    child.runs.delete(request.id);
    child.ended = true;
    if (state.watch.child === child) state.watch.child = undefined;
    await startFailed(
      $,
      state,
      request.id,
      `watch の子プロセスに起動を書けなかった: ${errorText(e)}`,
    );
  }
}

// --- the judges' host ------------------------------------------------------------------

/** `<id>-<UTC yyyymmddThhmmssZ>-<8 hex>.jsonl`: a notice's file (§5), named
 * as the watch child names a message's, so two of one second do not share a
 * name. */
export function noticeFileName(id: string, now: number): string {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `${id}-${stamp}-${hex}.jsonl`;
}

/** A judge's host: the engine and the module's state. */
function judgeHost($: Engine, state: WatchHost, recordOf: () => WatchRecord): JudgeHost {
  return {
    after: (ms, fn) =>
      $.clock.after(ms, () => {
        void $.clock.now().then(fn);
      }),
    start: (record) => {
      const plan = watchPlanOf(record.spec, record.registered_at);
      void toChild($, state, {
        op: "start",
        id: record.id,
        cmd: record.spec.cmd,
        cwd: record.cwd,
        dir: record.dir,
        boundary: plan.boundary,
        ...(plan.runTimeoutMs !== undefined ? { run_timeout_ms: plan.runTimeoutMs } : {}),
        match: plan.match,
        ...(record.hash !== undefined ? { hash: record.hash } : {}),
        state: watchStatusOf(record),
      });
    },
    stop: (id) => {
      void toChild($, state, { op: "stop", id });
    },
    sent: (id, group) => {
      void toChild($, state, { op: "sent", id, group });
    },
    notify: async (text) => {
      const sid = state.sid ?? (await $.session.id());
      const appended = await appendToConversation($, state, { sid }, text, { wake: true });
      return appended.outcome === "appended";
    },
    writeNotice: async (content) => {
      const { id, dir } = recordOf();
      try {
        const path = `${dir}/${noticeFileName(id, await $.clock.now())}`;
        await $.fs.write(path, content);
        return { path };
      } catch (e) {
        $.ui.log(`ccmsg watch: a notice's file not written: ${errorText(e)}`, { to: "debug" });
        return { error: errorText(e) };
      }
    },
    note: async (text) => {
      const sid = state.sid ?? (await $.session.id());
      await appendToConversation($, state, { sid }, text, { wake: false });
    },
    report: (record) => {
      void reportWatches($, state, [record], []);
    },
    ended: (id, reason) => {
      state.watch.judges.delete(id);
      void toChild($, state, { op: "forget", id, dir: recordOf().dir });
      // Moved to another session of its cwd by the daemon: it goes on there.
      if (reason !== "moved") void reportWatches($, state, [], [{ id, reason }]);
    },
    sessionId: () => state.sid ?? recordOf().session_id,
  };
}

/** Run `record` from `now`: a judge made, held and begun. */
function runRecord($: Engine, state: WatchHost, record: WatchRecord, now: number): WatchJudge {
  let judge: WatchJudge | undefined;
  const host = judgeHost($, state, () => judge?.record ?? record);
  judge = new WatchJudge(record, host);
  state.watch.judges.set(record.id, judge);
  listenForNames($, state);
  judge.begin(now);
  return judge;
}

// --- reports to the daemon -----------------------------------------------------------

const WatchReportResponseTextSchema = jsonText(WatchReportResponseSchema);

/** Tell the daemon `running` and `ended` (watch_report). Ends it did not
 * take are kept for the report at the next name. Never rejects. */
async function reportWatches(
  $: Engine,
  state: WatchHost,
  running: readonly WatchRecord[],
  ended: readonly WatchEnded[],
): Promise<void> {
  const asked = await pipeOp($, state, {
    op: "watch_report",
    running: [...running],
    ended: [...ended],
  });
  const answered =
    asked.kind === "answered" ? parseWith(WatchReportResponseTextSchema, asked.text) : undefined;
  if (answered?.ok === true) {
    // Stopped from outside while the stop did not reach this module.
    for (const stop of answered.value.stopped) await stopWatch($, state, stop);
    return;
  }
  for (const end of ended) {
    if (!state.watch.endedUntold.some((told) => told.id === end.id)) {
      state.watch.endedUntold.push(end);
    }
  }
}

/** At every name the daemon takes (it started again, the pipe opened
 * again): every record this load runs, and the ends it was not told. */
function listenForNames($: Engine, state: WatchHost): void {
  if (state.watch.listening) return;
  state.watch.listening = true;
  state.modulePipe.namedListeners.push(() => {
    const running = [...state.watch.judges.values()].map((judge) => judge.report);
    const ended = state.watch.endedUntold.splice(0);
    if (running.length === 0 && ended.length === 0) return;
    void reportWatches($, state, running, ended);
  });
}

// --- the daemon's requests -----------------------------------------------------------

/** watch.start (§18): run the registration this process ran under an
 * earlier load. One this load runs already goes on. A record of another
 * session starts its count of runs again (W9). */
export async function startWatch(
  $: Engine,
  state: WatchHost,
  args: SidecarArgs<"watch.start">,
): Promise<SidecarResult<"watch.start">> {
  const { record } = args;
  if (state.watch.judges.has(record.id)) return { outcome: "running" };
  const sid = state.sid ?? (await $.session.id());
  const mine: WatchRecord =
    record.session_id === sid ? record : { ...record, session_id: sid, runs: 0 };
  runRecord($, state, mine, await $.clock.now());
  return { outcome: "started" };
}

/** watch.stop (§17), and a stop the daemon's answer to a report tells:
 * stop the registration `id`. Its end is added to the conversation unless
 * this module's own `abort` stopped it, whose result says so (W16), or it
 * moved to another session of its cwd (§8), where it goes on. */
export async function stopWatch(
  $: Engine,
  state: WatchHost,
  args: SidecarArgs<"watch.stop">,
): Promise<SidecarResult<"watch.stop">> {
  const judge = state.watch.judges.get(args.id);
  if (judge === undefined) return { outcome: "not_running" };
  const told = state.watch.ownAborts.has(args.id) || args.reason === "moved";
  judge.abort(args.reason);
  if (!told) {
    const { id, spec } = judge.record;
    const sid = state.sid ?? (await $.session.id());
    await appendToConversation($, state, { sid }, watchEndText(id, spec.description, args.reason), {
      wake: false,
    });
  }
  return { outcome: "stopped" };
}

/** watch.note (§20, W14): the daemon's text of the moves of the cwd's
 * registrations, added to the main conversation without starting a turn. */
export async function noteWatch(
  $: Engine,
  state: WatchHost,
  sid: string,
  args: SidecarArgs<"watch.note">,
): Promise<NoticeAppendResult> {
  return appendToConversation($, state, { sid }, args.text, { wake: false });
}

// --- the tool -------------------------------------------------------------------------

/** The engine's field a subagent's or a teammate's call carries. */
const CallerSchema = v.object({ agentId: v.optional(v.string()) });

const WatchRunResponseTextSchema = jsonText(WatchRunResponseSchema);
const WatchAbortResponseTextSchema = jsonText(WatchAbortResponseSchema);
const WatchStatusResponseTextSchema = jsonText(WatchStatusResponseSchema);

const START_DAEMON = "daemon を起こす (`ccmsg daemon start`)";
const WAIT_FOR_DAEMON =
  "少し待ってから呼び直す (daemon の起動・再起動の直後は数秒かかる。続くなら daemon を起こす: `ccmsg daemon start`)";
const UPDATE_DAEMON = "daemon を更新する (`ccmsg daemon restart`)";
const RUN_UNCONFIRMED = "登録されたか確かめられなかった。同じ登録を投げ直さず、status で確かめる";

function notTheInput(summary: string): string {
  return inputRefusalText("watch", WATCH_DESCRIPTION, summary);
}

/** Why the daemon's answer is not the op's, in words. */
function notAnswered(asked: Exclude<PipeOpOutcome, { kind: "answered" }>): string {
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので何もしていない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので何もしていない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので何もしていない。${UPDATE_DAEMON}`;
    case "unanswered":
      return `ccmsg の daemon から返事が無かった: ${asked.reason}`;
  }
}

/** The daemon's refusal of an op, in words, or undefined when `text` is not
 * one. */
function refusalOf(text: string): string | undefined {
  const refusal = parseWith(RefusalTextSchema, text);
  return refusal.ok ? refusal.value.error.msg : undefined;
}

/** The tool `watch`: read the call, ask the daemon, and say what came of it.
 * Never rejects. */
export async function watchTool<E>($: Engine, state: WatchHost, e: E): Promise<string> {
  const caller = parseWith(CallerSchema, e);
  if (caller.ok && caller.value.agentId !== undefined) {
    return "watch は main のセッションだけが使える (subagent / teammate からは使えない)。何もしていない";
  }
  const fields = parseWith(WatchFieldsSchema, e);
  if (!fields.ok) return notTheInput(fields.failure.summary);
  const call = readWatchCall(fields.value);
  if (!call.ok) return notTheInput(call.failure.summary);
  const value = call.value;
  switch (value.op) {
    case "run": {
      const now = await $.clock.now();
      const problem = watchSpecProblem(value.spec, now);
      if (problem !== undefined) return `${problem}。何もしていない`;
      const cwd = await $.session.root();
      const sid = state.sid ?? (await $.session.id());
      const asked = await pipeOp($, state, { op: "watch_run", spec: value.spec, cwd });
      if (asked.kind !== "answered") {
        $.ui.log(`ccmsg watch: run not answered: ${asked.kind}`, { to: "debug" });
        return asked.kind === "unanswered"
          ? `${notAnswered(asked)}。${RUN_UNCONFIRMED}`
          : notAnswered(asked);
      }
      const answered = parseWith(WatchRunResponseTextSchema, asked.text);
      if (!answered.ok) {
        const why = refusalOf(asked.text);
        return why !== undefined
          ? `登録できなかった: ${why}`
          : `ccmsg が登録の結果を返さなかった。${RUN_UNCONFIRMED}`;
      }
      const { id, dir, registered_at } = answered.value;
      runRecord(
        $,
        state,
        {
          id,
          spec: value.spec,
          registered_at,
          cwd,
          dir,
          session_id: sid,
          runs: 0,
          failures: 0,
          fail_noticed: 0,
        },
        await $.clock.now(),
      );
      return JSON.stringify({ id });
    }
    case "abort": {
      const { id } = value;
      // Read before asking: the daemon's watch.stop, which comes before its
      // answer, ends the judge.
      const description = state.watch.judges.get(id)?.record.spec.description;
      state.watch.ownAborts.add(id);
      try {
        const asked = await pipeOp($, state, { op: "watch_abort", id });
        if (asked.kind !== "answered") return notAnswered(asked);
        if (!parseWith(WatchAbortResponseTextSchema, asked.text).ok) {
          const why = refusalOf(asked.text);
          return why !== undefined ? `止めなかった: ${why}` : "ccmsg が停止の結果を返さなかった";
        }
        // Stopped here too, should the daemon's watch.stop not have come.
        state.watch.judges.get(id)?.abort("abort");
        return description !== undefined
          ? watchEndText(id, description, "abort")
          : JSON.stringify({ id, reason: "abort" });
      } finally {
        state.watch.ownAborts.delete(id);
      }
    }
    case "status": {
      const asked = await pipeOp($, state, {
        op: "watch_status",
        ...(value.id !== undefined ? { id: value.id } : {}),
      });
      if (asked.kind !== "answered") return notAnswered(asked);
      const answered = parseWith(WatchStatusResponseTextSchema, asked.text);
      if (answered.ok) return JSON.stringify(answered.value.watches);
      const why = refusalOf(asked.text);
      return why !== undefined ? `状態を返せなかった: ${why}` : "ccmsg が状態を返さなかった";
    }
  }
}
