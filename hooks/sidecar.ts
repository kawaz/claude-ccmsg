// The run's sidecar and the requests that come through it (DR-0035 §3).
//
// At session.start, and when the session changes its id (/clear, /resume),
// the module starts `ccmsg sidecar`, which binds this run's socket, names the
// run to the daemon, and copies each line the daemon writes there to its
// standard output. The run is named by what the module knows of itself — a
// run id drawn when it was loaded, the session's CLAUDE_CONFIG_DIR, and the
// hyoui terminal checked to be this claude's (own-terminal.ts) — and the
// daemon ties it to a harness process on its own.
// A session without a composer (`-p`, the SDK) gets no sidecar.
//
// A line is a request naming an op (`{ v, op, id, args }`); every request
// with an id gets one reply (`{ id, ok, result }` or `{ id, ok: false, error }`),
// which goes back to the daemon as the op `sidecar_reply` on the module's pipe
// (module-pipe.ts, DR-0071 §6 stage 2). A line that is
// not a request this module runs is logged and not answered: the daemon,
// getting no reply, takes the request as unconfirmed at its deadline. The ops
// are each concern's: `prompt.send` (prompt-send.ts), `session.facts`
// (facts.ts), `agent.append`, `agent.send` and `agent.wake` (subagents.ts), `request.override`
// (request-override.ts), `turn.abort` (turn-abort.ts), `session.rename`
// (session-rename.ts), `fork.ask` and `fork.stop` (fork-ask.ts), `notice.append`
// (agy.ts); `describe` says which
// ops the module has.
import * as v from "valibot";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import {
  type DescribeResult,
  type FailedSidecarReply,
  readSidecarRequest,
  SIDECAR_OP_NAMES,
  SIDECAR_REQUEST_VERSION,
  type SidecarErrorCode,
  type SidecarReplyOf,
  type SidecarRequest,
  sidecarRunId,
} from "@ccmsg/protocol/sidecar";
import { type AgyNoticeState, appendNotice } from "./agy.ts";
import type { Engine, SpawnChunk, SpawnEnd } from "./engine.ts";
import { currentFacts, type FactsState } from "./facts.ts";
import { askFork, type ForkState, stopFork } from "./fork-ask.ts";
import { type PipeState, pipeOp } from "./module-pipe.ts";
import { ownTerminal, type TerminalState } from "./own-terminal.ts";
import { type PromptSendState, type QueuedSend, queuePromptSend } from "./prompt-send.ts";
import { requestOverrideSet } from "./request-override.ts";
import { type LifecycleState, nextGeneration } from "./session-lifecycle.ts";
import { renameSession } from "./session-rename.ts";
import { appendToAgent, sendToAgent, wakeAgent } from "./subagents.ts";
import { abortMainTurn, type TurnAbortState } from "./turn-abort.ts";

/** `ccmsg version`, one process (describe), measured at about 0.3 s. */
export const REPLY_TIMEOUT_MS = 3_000;

/** Respawn delays for a sidecar that keeps dying young: doubled per death
 * from the first value up to the last, and back to the first once a sidecar
 * has lived STABLE_MS. */
export const RESPAWN_MIN_MS = 500;
export const RESPAWN_MAX_MS = 30_000;
export const STABLE_MS = 10_000;

/** The sidecar of this load. */
export interface SidecarState {
  /** The sidecar running now: the session id it serves, the child, and the
   * terminal it named (undefined when it named none). */
  sidecar?: {
    sid: string;
    child: AsyncGenerator<SpawnChunk, SpawnEnd>;
    terminal: string | undefined;
  };
  delay: number;
  /** Sidecar starts run one at a time, so a session.start and a command.run
   * arriving together cannot each start one. */
  starting: Promise<void>;
  /** This run, as every sidecar and the pipe of this load name it: drawn
   * when the first of them starts, which is about when the harness started,
   * and kept across sidecars, pipes and session ids so the daemon sees one
   * run (DR-0071 Q9). */
  run?: { id: string; startedAt: number };
}

export function newSidecarState(): SidecarState {
  return { delay: RESPAWN_MIN_MS, starting: Promise.resolve() };
}

/** What the sidecar reads and writes: its own state, the session it serves,
 * and what the ops it answers run on. */
type SidecarHost = SidecarState &
  PipeState &
  AgyNoticeState &
  LifecycleState &
  PromptSendState &
  FactsState &
  TurnAbortState &
  ForkState &
  TerminalState;

/** The reply to one request this module runs. */
export type Reply =
  | SidecarReplyOf<"describe">
  | SidecarReplyOf<"prompt.send">
  | SidecarReplyOf<"session.facts">
  | SidecarReplyOf<"agent.append">
  | SidecarReplyOf<"agent.send">
  | SidecarReplyOf<"agent.wake">
  | SidecarReplyOf<"notice.append">
  | SidecarReplyOf<"request.override">
  | SidecarReplyOf<"turn.abort">
  | SidecarReplyOf<"session.rename">
  | SidecarReplyOf<"fork.ask">
  | SidecarReplyOf<"fork.stop">;

function failed(id: string, code: SidecarErrorCode, message: string): FailedSidecarReply {
  return { id, ok: false, error: { code, message } };
}

/** Split a stream of text pieces into lines; a piece may end mid-line. */
export function lineSplitter(onLine: (line: string) => void): (piece: string) => void {
  let rest = "";
  return (piece) => {
    const parts = (rest + piece).split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") onLine(part);
  };
}

/** sidecar_reply's reply, as far as the module reads it: whether the daemon
 * took the reply. */
const TakenTextSchema = jsonText(v.object({ ok: v.literal(true) }));

/** Hand `reply` to the daemon on the module's pipe, as the run named there.
 * The daemon pairs it with its request by the run the request was written
 * to, so a reply to a request that came under an id the session has left
 * since (/clear, /resume) is taken on the pipe named under the new one
 * (DR-0071 Q3). Never rejects: a reply that does not land is logged, not sent
 * again (Q6), and the daemon takes its request as unconfirmed at the
 * deadline. */
async function sendReply($: Engine, state: PipeState, reply: Reply): Promise<void> {
  try {
    const asked = await pipeOp($, state, { op: "sidecar_reply", reply });
    if (asked.kind === "answered") {
      if (!parseWith(TakenTextSchema, asked.text).ok) {
        $.ui.log(`ccmsg: reply ${reply.id} refused: ${asked.text}`, { to: "debug" });
      }
      return;
    }
    const why = asked.kind === "outdated" ? "the daemon is older than this plugin" : asked.reason;
    $.ui.log(`ccmsg: reply ${reply.id} not sent (${asked.kind}): ${why}`, { to: "debug" });
  } catch (e) {
    $.ui.log(`ccmsg: reply ${reply.id} failed: ${errorText(e)}`, { to: "debug" });
  }
}

/** describe's result. The version is the one `ccmsg` beside this module
 * prints (the launcher runs its own plugin's CLI, DR-0032 §2.2-4); left out
 * when it cannot be had. */
async function describe($: Engine): Promise<DescribeResult> {
  const described: DescribeResult = { v: [SIDECAR_REQUEST_VERSION], ops: [...SIDECAR_OP_NAMES] };
  try {
    const run = await $.process.run([`${$.plugin.root}/bin/ccmsg`, "version"], {
      timeoutMs: REPLY_TIMEOUT_MS,
    });
    const version = run.stdout.trim();
    if (run.exitCode === 0 && version !== "") return { ...described, version };
  } catch (e) {
    $.ui.log(`ccmsg: describe could not read the version: ${errorText(e)}`, { to: "debug" });
  }
  return described;
}

/** The reply to one request: the op's, or `internal` when anything is thrown
 * on the way, so every request is answered. */
async function replyTo(
  $: Engine,
  state: SidecarHost,
  sid: string,
  generation: number,
  request: SidecarRequest,
): Promise<Reply> {
  const { id } = request;
  try {
    switch (request.op) {
      case "describe":
        return { id, ok: true, result: await describe($) };
      case "prompt.send": {
        const { text, override, mode } = request.args;
        const queued: QueuedSend = {
          id,
          text,
          sid,
          generation,
          ...(override !== undefined ? { override } : {}),
          ...(mode !== undefined ? { mode } : {}),
        };
        return await queuePromptSend($, state, queued);
      }
      case "session.facts":
        return { id, ok: true, result: await currentFacts($, state) };
      case "agent.append":
        return { id, ok: true, result: await appendToAgent($, request.args) };
      case "agent.send":
        return { id, ok: true, result: await sendToAgent($, request.args) };
      case "agent.wake":
        return { id, ok: true, result: await wakeAgent($, request.args) };
      case "notice.append":
        return { id, ok: true, result: await appendNotice($, state, request.args) };
      case "request.override":
        return { id, ok: true, result: requestOverrideSet($, state, request.args) };
      case "turn.abort":
        return { id, ok: true, result: await abortMainTurn($, state) };
      case "session.rename":
        return { id, ok: true, result: await renameSession($, state, request.args) };
      case "fork.ask":
        return { id, ok: true, result: await askFork($, state, request.args) };
      case "fork.stop":
        return { id, ok: true, result: await stopFork($, state, request.args) };
    }
  } catch (e) {
    $.ui.log(`ccmsg: request ${id} failed: ${errorText(e)}`, { to: "debug" });
    return failed(id, "internal", errorText(e));
  }
}

/** Run one request line that arrived under `sid` in `generation`, and reply.
 * A line that is not a request this module runs is logged and not answered.
 * Never rejects: a reply that cannot be sent is logged. */
export function answer(
  $: Engine,
  state: SidecarHost,
  sid: string,
  generation: number,
  line: string,
): Promise<void> {
  const read = readSidecarRequest(line);
  if (!read.ok) {
    $.ui.log(
      `ccmsg sidecar: dropped a line that is not a request this module runs (${read.failure.summary}): ${line.slice(0, 200)}`,
      { to: "debug" },
    );
    return Promise.resolve();
  }
  const { id } = read.value;
  // sendReply catches its own failures; this catches anything else, so the
  // promise never rejects for the caller that drops it.
  return replyTo($, state, sid, generation, read.value)
    .then((r) => sendReply($, state, r))
    .then(() => nameFoundTerminal(state))
    .catch((e: unknown) => {
      $.ui.log(`ccmsg: request ${id} not answered: ${errorText(e)}`, { to: "debug" });
    });
}

/** When a check made after the sidecar started (a prompt.send's, after one
 * that could not read) found the terminal the sidecar did not name, end the
 * sidecar: it is started again as one that dies is (runSidecar), and the new
 * one names the terminal. Only after the reply is sent, so the request that
 * found it is answered first. */
async function nameFoundTerminal(state: SidecarHost): Promise<void> {
  const running = state.sidecar;
  const found = state.checked?.terminal;
  if (running === undefined || found === undefined || running.terminal === found) return;
  await running.child.return(undefined);
}

/** `ccmsg sidecar` for `sid` in run `run`, naming `hyouiSessionId` as the
 * terminal: the one prompt.send presses keys on (ownTerminal), so what the
 * daemon is told the run has is what the module will use. */
async function sidecarArgv(
  $: Engine,
  sid: string,
  run: { id: string; startedAt: number },
  hyouiSessionId: string | undefined,
): Promise<string[]> {
  const configDir = await $.env.get("CLAUDE_CONFIG_DIR");
  return [
    `${$.plugin.root}/bin/ccmsg`,
    "sidecar",
    "--sid",
    sid,
    "--run",
    run.id,
    "--started-at",
    String(run.startedAt),
    ...(configDir ? ["--config-dir", configDir] : []),
    ...(hyouiSessionId !== undefined ? ["--hyoui-session-id", hyouiSessionId] : []),
  ];
}

/** Run one sidecar for `sid` (started with `argv`, naming `terminal`) until
 * it ends, then start the next one unless it was replaced. The next start goes through
 * `$.clock.after`, which a module unload cancels: the unload kills the child,
 * and this is what keeps that death from being answered with a new one. */
async function runSidecar(
  $: Engine,
  state: SidecarHost,
  sid: string,
  argv: readonly string[],
  terminal: string | undefined,
): Promise<void> {
  const child = $.process.spawn({ argv });
  const mine = { sid, child, terminal };
  state.sidecar = mine;
  const startedAt = await $.clock.now();
  const onLine = lineSplitter((line) => {
    void answer($, state, sid, state.generation, line);
  });
  try {
    for await (const piece of child) {
      if (piece.stream === "stdout") onLine(piece.text);
      else $.ui.log(`ccmsg sidecar: ${piece.text.trimEnd()}`, { to: "debug" });
    }
  } catch (e) {
    $.ui.log(`ccmsg sidecar: ${errorText(e)}`, { to: "debug" });
  }
  if (state.sidecar !== mine) return;
  state.sidecar = undefined;
  const lived = (await $.clock.now()) - startedAt;
  if (lived >= STABLE_MS) state.delay = RESPAWN_MIN_MS;
  const wait = state.delay;
  state.delay = Math.min(state.delay * 2, RESPAWN_MAX_MS);
  $.clock.after(wait, () => {
    if (state.sidecar === undefined) startSidecar($, state);
  });
}

/** This run, as the sidecars and the pipe of this load name it: drawn by the
 * first that asks, which is about when the harness started. */
export async function runOf(
  $: Engine,
  state: Pick<SidecarState, "run">,
): Promise<{ id: string; startedAt: number }> {
  if (state.run !== undefined) return state.run;
  const startedAt = await $.clock.now();
  state.run ??= { id: sidecarRunId(startedAt, Math.random()), startedAt };
  return state.run;
}

export function startSidecar($: Engine, state: SidecarHost): void {
  state.starting = state.starting
    .then(() => replaceSidecar($, state))
    .catch((e: unknown) => {
      $.ui.log(`ccmsg sidecar: start failed: ${errorText(e)}`, { to: "debug" });
    });
}

/** Keep one sidecar, bound under the session's current id. A session that
 * changed its id (/clear, /resume) is written to under the new one, and the
 * old sidecar would never be asked again. */
async function replaceSidecar($: Engine, state: SidecarHost): Promise<void> {
  // A command.run can be the first to arrive after a reload; whether the
  // session draws a composer is then asked of the session itself.
  state.interactive ??= (await $.session.surfaces()).length > 0;
  if (!state.interactive) return;
  const sid = await $.session.id();
  if (state.sid !== undefined && state.sid !== sid) nextGeneration(state);
  state.sid = sid;
  if (state.sidecar?.sid === sid) return;
  const run = await runOf($, state);
  // The argv is ready before the old sidecar goes, and the new one is in
  // state.sidecar before this start ends, so the next start sees it.
  const terminal = await ownTerminal($, state);
  const argv = await sidecarArgv($, sid, run, terminal);
  const old = state.sidecar;
  state.sidecar = undefined;
  if (old !== undefined) await old.child.return(undefined);
  void runSidecar($, state, sid, argv, terminal);
}
