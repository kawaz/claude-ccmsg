// The module's pipe to the daemon (DR-0071): one child the module holds open
// with `$.process.open` (`ccmsg sidecar pipe`), which passes what the module
// sends to the daemon's socket and what the daemon writes back. Everything
// that needs judgement is here, not in the pipe: the run's name, which reply
// answers which request, and opening the pipe again.
//
// - The name: once the pipe is open, and again whenever the session changes
//   its id (/clear, /resume, on the same pipe: DR-0071 Q3), the module writes
//   `module_hello`: the session id, the build and the wire's version, where
//   the session is (from the state file `ccmsg sidecar begin` writes, Q4),
//   and the run as the sidecar names it (the same run id: the daemon counts
//   one run, Q9). The daemon checks the session against the pipe's parent
//   process; a name refused as `unknown_peer` is tried again a few times,
//   since the process's record of its session may be written just after the
//   module asked (`sessions/<pid>.json` after /clear) — see NAME_RETRY_MS.
// - Requests and replies: each request goes out with a `request_id` drawn on
//   this pipe, and the reply naming it settles the call waiting for it
//   (askOverPipe). A pipe that ends settles what is still waiting as
//   unanswered (Q6). Every request the module asks of the daemon is asked as
//   the run (pipeOp): the rows that went into the conversation, the replies
//   to the daemon's requests, the session's facts, the tools' requests, the
//   guidance's URL and the event samples (DR-0071 §6, stages 2 and 3). One
//   goes out only once the daemon took the name, waits for its reply as long
//   as its op's bound (PIPE_REPLY_WAIT_MS, Q12), and is not sent again: what
//   does not arrive is the daemon's to find again, or the caller's to say
//   (Q6).
// - A daemon from before the pipe's name refuses it as an op it does not
//   know: the pipe is then outdated, and asks nothing of it (Q5).
// - Opening again: a pipe that ends (the daemon stopped, the pipe was
//   killed) is opened again after a wait that doubles while pipes keep dying
//   young, and named again. Neither the module nor the pipe starts a daemon
//   (DR-0002 §2): while the daemon's socket is not there no pipe is opened.
//
// A session without a composer gets no pipe, as it gets no sidecar. A Claude
// Code without `$.process.open` (before 2.1.336) gets none either, and one
// line in the debug log says so (DR-0071 §8).
import * as v from "valibot";
import type { RequestInput } from "@ccmsg/protocol";
import { AGY_ABORT_WAIT_MS, AGY_INIT_WAIT_MS } from "@ccmsg/protocol/agy";
import { LAUNCH_TOOL_WAIT_MS } from "@ccmsg/protocol/launch";
import { DAEMON_SOCKET, stateDirOf, unknownOpRefusalMsg } from "@ccmsg/protocol/module-op";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import { RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import { PROTOCOL_VERSION } from "@ccmsg/protocol/protocol-version";
import { SessionStateFileTextSchema } from "@ccmsg/protocol/session-files";
import type { Engine } from "./engine.ts";
import { ownTerminal, type TerminalState } from "./own-terminal.ts";
import { hasComposer, type LifecycleState } from "./session-lifecycle.ts";
import { lineSplitter, runOf, type SidecarState } from "./sidecar.ts";

/** Waits before opening the pipe again: doubled per pipe that dies young (or
 * per look that finds no daemon's socket), from the first value up to the
 * last, and back to the first once a pipe has lived PIPE_STABLE_MS. The last
 * is the longest a daemon that started waits for the session's name.
 *
 * Design rationale: waiting on a timer rather than on an event. Nothing tells
 * the module that a daemon started listening (the sidecar's naming retries
 * the same way, packages/cli/src/sidecar.ts), and a look for the socket costs
 * one `$.fs.exists`, a pipe that cannot connect one short process. */
export const PIPE_REOPEN_MIN_MS = 250;
export const PIPE_REOPEN_MAX_MS = 5_000;
export const PIPE_STABLE_MS = 10_000;

/** Waits before naming the run again after the daemon refused the name as
 * `unknown_peer`, one per try: about 20 s in all, then the name waits for the
 * next change of id or the next pipe. */
export const NAME_RETRY_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000];

/** A request the module asks of the daemon as the run named on its pipe
 * (pipeOp). */
export type PipeRequest = Extract<RequestInput, { op: keyof typeof PIPE_REPLY_WAIT_MS }>;

/** How long a request asked as the run (pipeOp) waits for its reply, by op:
 * past it the request is unanswered, and a reply that comes later is
 * dropped. Each is longer than the daemon takes to answer the op at worst,
 * so a request the daemon is still working on is not given up on (DR-0071
 * Q12):
 *
 * - `send_message`: each run's write (2 s), the look for a refusal (0.25 s)
 *   and the read of `sessions/` (1 s), a subagent's through its session's
 *   module (5 s), the sessions side by side; but in line behind the sends
 *   the daemon is still making, so no worst is fixed: 30 s, the bound the
 *   host gives a fetch (DR-0046 §6)
 * - `launch_tool`: the daemon answers by LAUNCH_TOOL_WAIT_MS, as still
 *   running when the command has not ended; 5 s over it
 * - `agy_models`: the list may wait for `agy models` (15 s); 5 s over it
 * - `agy_run`: the list (15 s), read once more for a series it does not
 *   have (15 s), and agy's start (AGY_INIT_WAIT_MS); 5 s over them
 * - `agy_abort`: the wait for agy's turn to end (AGY_ABORT_WAIT_MS); 5 s
 *   over it
 * - `ping`: the prompt waits for it before it goes in (the guidance's URL),
 *   so 3 s whatever the daemon takes (DR-0046 §6)
 * - the rest the daemon answers on reading, with no wait of its own: 10 s
 *
 * Design rationale: the module bounds the wait itself, as the host bounds a
 * fetch: nothing ends a request on the pipe that is never answered, and the
 * facts and the rows wait behind the one out. A tool's hook that waits here
 * has its wait counted against its 10 s budget (the read loop that settles
 * it runs on another hook's `$`; measured, DR-0071 Q12, still to be decided):
 * there, a bound over 10 s is cut short by the budget and the tool's `.catch`
 * answers. */
export const PIPE_REPLY_WAIT_MS = {
  transcript_push: 10_000,
  sidecar_reply: 10_000,
  session_facts: 10_000,
  event_samples: 10_000,
  send_message: 30_000,
  peer_list: 10_000,
  launch_tool: LAUNCH_TOOL_WAIT_MS + 5_000,
  comment_reply: 10_000,
  agy_models: 20_000,
  agy_run: 15_000 + 15_000 + AGY_INIT_WAIT_MS + 5_000,
  agy_status: 10_000,
  agy_abort: AGY_ABORT_WAIT_MS + 5_000,
  ping: 3_000,
} as const;

/** The most of a request one `$.process.send` carries, in UTF-16 code units:
 * each is at most 3 bytes in UTF-8, so a piece stays under the 4 MiB a send
 * takes. A longer request goes in pieces, which the pipe passes on as bytes
 * and the daemon reads as the one line they make. */
export const PIPE_SEND_MAX_UNITS = 1 << 20;

/** What came of asking the daemon over the pipe:
 *
 * - `answered`: the daemon's reply, as text, for the caller to read with its
 *   op's reply schema (a refusal reads as ErrorResponse)
 * - `not_sent`: nothing went out (no pipe, or the send was refused)
 * - `unanswered`: the request went out and no reply came back (the pipe
 *   ended first, or the wait the caller gave ran out) */
export type PipeAskOutcome =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "not_sent"; readonly reason: string }
  | { readonly kind: "unanswered"; readonly reason: string };

/** What came of asking the daemon as the run named on the pipe (pipeOp), as
 * DR-0046 §6 told the outcomes apart:
 *
 * - `answered`: the daemon's reply, as text, for the caller to read with its
 *   op's reply schema (a refusal reads as ErrorResponse)
 * - `no_daemon`: nothing went out: no pipe is open (no daemon runs, or the
 *   pipe is being opened again), the run is not named on it (yet, or not as
 *   the session asked as), or the send was refused. `daemonSocket` is
 *   whether the daemon's socket is in the state dir: a daemon is there for
 *   the module to reach (it may have just started, or the pipe is being
 *   opened or named again)
 * - `outdated`: the daemon is from before the pipe's name; nothing went out
 * - `unanswered`: the request went out, and the pipe ended before the reply
 *   or none came within the op's PIPE_REPLY_WAIT_MS */
export type PipeOpOutcome =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "no_daemon"; readonly reason: string; readonly daemonSocket: boolean }
  | { readonly kind: "outdated" }
  | { readonly kind: "unanswered"; readonly reason: string };

/** One pipe the module holds. */
interface OpenPipe {
  readonly token: string;
  /** The engine's id of the pipe's child, as the `process.spawn` of its open
   * named it: what each send to the pipe is raised under (seenOnPipe). */
  readonly child: string | undefined;
  /** The calls waiting for a reply, by the request_id their request went
   * under. */
  readonly waiting: Map<string, (outcome: PipeAskOutcome) => void>;
  /** How many requests went out on this pipe: the next request_id. */
  sent: number;
  /** The session id the run was last named under on this pipe. */
  named?: string;
  /** The session id the daemon last took the run's name under: what the
   * connection is to the daemon until it takes another. */
  taken?: string;
  /** The daemon refused the name as an op it does not know. */
  outdated: boolean;
  ended: boolean;
}

export interface PipeState {
  modulePipe: {
    /** The pipe open now. */
    open?: OpenPipe;
    /** The open under way: the argv it starts, and the child the engine
     * named for it once its `process.spawn` was seen.
     *
     * Design rationale: `$.process.open` answers the token and the pid, and
     * a send is raised as a `process.spawn` naming neither, only the child's
     * id (`hch_<uuid>`). The open is raised the same way before it answers,
     * so its child is learned from it while it is under way. */
    opening?: { readonly argv: readonly string[]; child?: string };
    delay: number;
    /** Opening and naming run one at a time, so a session.start and a
     * command.run arriving together cannot each open a pipe. */
    starting: Promise<void>;
    /** This Claude Code has no `$.process.open`: no pipe for this load. */
    unavailable: boolean;
    /** The calls waiting for the daemon to take the run's name (whenNamed),
     * each settled at the next name it takes. */
    namedWaiters: (() => void)[];
  };
}

export function newPipeState(): PipeState {
  return {
    modulePipe: {
      delay: PIPE_REOPEN_MIN_MS,
      starting: Promise.resolve(),
      unavailable: false,
      namedWaiters: [],
    },
  };
}

/** Whether the daemon has the run's name on the pipe open now. */
function isNamed(state: PipeState): boolean {
  const open = state.modulePipe.open;
  return open !== undefined && !open.ended && !open.outdated && open.taken !== undefined;
}

/** Settles once the daemon has the run's name on a pipe: now, if it has. A
 * session whose daemon never takes it leaves this unsettled. */
export function whenNamed(state: PipeState): Promise<void> {
  if (isNamed(state)) return Promise.resolve();
  return new Promise((resolve) => {
    state.modulePipe.namedWaiters.push(resolve);
  });
}

/** Wait for the daemon to take the run's name for `ms` at most, and not at
 * all while no daemon's socket is there to take it: what asks the daemon
 * once, right after the session's start (the guidance's URL), would
 * otherwise come before the pipe is named and find no daemon. Never rejects. */
export async function namedWithin($: Engine, state: PipeState, ms: number): Promise<void> {
  if (isNamed(state)) return;
  if (state.modulePipe.open === undefined && !(await daemonSocketThere($))) return;
  let timer: { cancel(): void } | undefined;
  const late = new Promise<void>((resolve) => {
    timer = $.clock.after(ms, resolve);
  });
  await Promise.race([whenNamed(state), late]).finally(() => timer?.cancel());
}

/** What the pipe reads and writes: its own state, the run as the sidecar
 * names it, whether the session has a composer, and its terminal. */
type PipeHost = PipeState & Pick<SidecarState, "run"> & LifecycleState & TerminalState;

/** A line the daemon wrote, as far as the module tells it apart: a reply has
 * `ok` and names the request it answers; a push has `ev`. */
const ReplyLineSchema = jsonText(
  v.looseObject({ ok: v.boolean(), request_id: v.optional(v.string()) }),
);
const PushLineSchema = jsonText(v.looseObject({ ev: v.string() }));

/** The daemon's reply to a name it took. */
const NamedTextSchema = jsonText(v.looseObject({ ok: v.literal(true) }));

/** The part of the plugin's package.json the name reads: the version the
 * plugin's `ccmsg version` prints. */
const PackageVersionTextSchema = jsonText(v.object({ version: v.string() }));

/** The plugin's version, or undefined when package.json does not say it.
 *
 * Design rationale: the build's version is read from package.json rather
 * than bundled, so a release's bump leaves the bundle as it is. */
export async function pluginVersion($: Engine): Promise<string | undefined> {
  try {
    const read = parseWith(
      PackageVersionTextSchema,
      await $.fs.read(`${$.plugin.root}/package.json`),
    );
    if (read.ok) return read.value.version;
    $.ui.log(`ccmsg: the plugin's version is not read: ${read.failure.summary}`, { to: "debug" });
  } catch (e) {
    $.ui.log(`ccmsg: the plugin's version is not read: ${errorText(e)}`, { to: "debug" });
  }
  return undefined;
}

/** The daemon's state dir, as the session's environment names it: from
 * `HOME` unless CCMSG_STATE_DIR or XDG_STATE_HOME names it. */
export async function moduleStateDir($: Engine): Promise<string> {
  const [stateHome, xdgStateHome, home] = await Promise.all([
    $.env.get("CCMSG_STATE_DIR"),
    $.env.get("XDG_STATE_HOME"),
    $.env.get("HOME"),
  ]);
  return stateDirOf({ CCMSG_STATE_DIR: stateHome, XDG_STATE_HOME: xdgStateHome }, home ?? "");
}

/** Whether `path` is there; a check that fails says nothing either way. */
async function exists($: Engine, path: string): Promise<boolean | undefined> {
  try {
    return await $.fs.exists(path);
  } catch {
    return undefined;
  }
}

/** `ccmsg sidecar pipe`, beside this module. */
function pipeArgv(root: string): string[] {
  return [`${root}/bin/ccmsg`, "sidecar", "pipe"];
}

/** Keep one pipe, its run named under the session's current id: open one
 * when none is, name the run again on the one there when the id changed. */
export function startPipe($: Engine, state: PipeHost): void {
  const pipe = state.modulePipe;
  pipe.starting = pipe.starting
    .then(() => keepPipe($, state))
    .catch((e: unknown) => {
      $.ui.log(`ccmsg pipe: start failed: ${errorText(e)}`, { to: "debug" });
    });
}

async function keepPipe($: Engine, state: PipeHost): Promise<void> {
  const pipe = state.modulePipe;
  if (pipe.unavailable) return;
  if (!(await hasComposer($, state))) return;
  const sid = await $.session.id();
  const open = pipe.open;
  if (open !== undefined) {
    if (open.named !== sid) void nameRun($, state, open, sid, 0);
    return;
  }
  const stateDir = await moduleStateDir($);
  if ((await exists($, `${stateDir}/${DAEMON_SOCKET}`)) === false) {
    reopenLater($, state);
    return;
  }
  const argv = pipeArgv($.plugin.root);
  const opening: NonNullable<PipeState["modulePipe"]["opening"]> = { argv };
  pipe.opening = opening;
  let opened: { token: string; pid: number };
  try {
    opened = await $.process.open({ argv });
  } catch (e) {
    pipe.opening = undefined;
    if (e instanceof TypeError) {
      pipe.unavailable = true;
      $.ui.log(
        `ccmsg pipe: this Claude Code cannot hold a child open ($.process.open, 2.1.336 or later): no pipe to the daemon (${errorText(e)})`,
        { to: "debug" },
      );
      return;
    }
    $.ui.log(`ccmsg pipe: not opened: ${errorText(e)}`, { to: "debug" });
    reopenLater($, state);
    return;
  }
  pipe.opening = undefined;
  const mine: OpenPipe = {
    token: opened.token,
    child: opening.child,
    waiting: new Map(),
    sent: 0,
    outdated: false,
    ended: false,
  };
  pipe.open = mine;
  void readPipe($, state, mine, await $.clock.now());
  void nameRun($, state, mine, sid, 0);
}

/** Open a pipe again after the current wait, which doubles for the next.
 * The wait goes through `$.clock.after`, which a module unload cancels: the
 * unload ends the pipe, and this keeps that end from being answered with a
 * new one. */
function reopenLater($: Engine, state: PipeHost): void {
  const pipe = state.modulePipe;
  const wait = pipe.delay;
  pipe.delay = Math.min(pipe.delay * 2, PIPE_REOPEN_MAX_MS);
  $.clock.after(wait, () => {
    if (pipe.open === undefined) startPipe($, state);
  });
}

/** Read `open` until it ends, each line of the daemon's to the call waiting
 * for it; then settle what still waits, and open the next pipe. */
async function readPipe(
  $: Engine,
  state: PipeHost,
  open: OpenPipe,
  openedAt: number,
): Promise<void> {
  const onLine = lineSplitter((line) => {
    takeLine($, open, line);
  });
  try {
    for (;;) {
      const piece = await $.process.read({ token: open.token });
      if ("exit" in piece) {
        const { code, signal } = piece.exit;
        $.ui.log(`ccmsg pipe: ended (code ${String(code)}, signal ${String(signal)})`, {
          to: "debug",
        });
        break;
      }
      if (piece.stream === "stdout") onLine(piece.text);
      else $.ui.log(`ccmsg pipe: ${piece.text.trimEnd()}`, { to: "debug" });
    }
  } catch (e) {
    $.ui.log(`ccmsg pipe: ${errorText(e)}`, { to: "debug" });
  }
  open.ended = true;
  for (const settle of open.waiting.values()) {
    settle({ kind: "unanswered", reason: "the pipe ended before the reply" });
  }
  open.waiting.clear();
  const pipe = state.modulePipe;
  if (pipe.open !== open) return;
  pipe.open = undefined;
  if ((await $.clock.now()) - openedAt >= PIPE_STABLE_MS) pipe.delay = PIPE_REOPEN_MIN_MS;
  reopenLater($, state);
}

/** One line the daemon wrote: a reply settles the call waiting under its
 * request_id; a push is read past (the daemon's `restarting` before it
 * closes the connection, which ends the pipe). */
function takeLine($: Engine, open: OpenPipe, line: string): void {
  const reply = parseWith(ReplyLineSchema, line);
  if (reply.ok) {
    const id = reply.value.request_id;
    const settle = id === undefined ? undefined : open.waiting.get(id);
    if (id === undefined || settle === undefined) {
      $.ui.log(`ccmsg pipe: a reply no request waits for: ${line.slice(0, 200)}`, {
        to: "debug",
      });
      return;
    }
    open.waiting.delete(id);
    settle({ kind: "answered", text: line });
    return;
  }
  const push = parseWith(PushLineSchema, line);
  if (push.ok && push.value.ev === "restarting") return;
  $.ui.log(`ccmsg pipe: dropped a line: ${line.slice(0, 200)}`, { to: "debug" });
}

/** Ask the daemon `request` over the pipe open now, and the outcome. Never
 * rejects. `timeoutMs` bounds the wait for the reply: past it the outcome
 * is `unanswered`, and a reply that comes later is dropped. */
export function askOverPipe(
  $: Engine,
  state: PipeState,
  request: RequestInput,
  options: { readonly timeoutMs?: number } = {},
): Promise<PipeAskOutcome> {
  const open = state.modulePipe.open;
  if (open === undefined) return Promise.resolve({ kind: "not_sent", reason: "no pipe is open" });
  return askOn($, open, request, options);
}

/** Ask the daemon `request` as the run named on the pipe, and the outcome.
 * Never rejects, and never sends again (DR-0071 Q6). With `asSession`, the
 * request goes out only while the daemon has the run's name as that session:
 * the daemon takes a request on the pipe as the session the run is named as
 * (the rows of the session's conversation, its facts, the sender of its
 * tools' requests), and under an id the session has left it would be
 * another's. The reply is waited for as long as the op's PIPE_REPLY_WAIT_MS. */
export async function pipeOp(
  $: Engine,
  state: PipeState,
  request: PipeRequest,
  options: { readonly asSession?: string } = {},
): Promise<PipeOpOutcome> {
  const open = state.modulePipe.open;
  if (open === undefined || open.ended) {
    return {
      kind: "no_daemon",
      reason: "no pipe is open",
      daemonSocket: await daemonSocketThere($),
    };
  }
  if (open.outdated) return { kind: "outdated" };
  const { taken } = open;
  if (taken === undefined) {
    return { kind: "no_daemon", reason: "the run is not named yet", daemonSocket: true };
  }
  const { asSession } = options;
  if (asSession !== undefined && taken !== asSession) {
    return {
      kind: "no_daemon",
      reason: `the run is named as ${taken}, not ${asSession}`,
      daemonSocket: true,
    };
  }
  const asked = await askOn($, open, request, { timeoutMs: PIPE_REPLY_WAIT_MS[request.op] });
  return asked.kind === "not_sent"
    ? { kind: "no_daemon", reason: asked.reason, daemonSocket: true }
    : asked;
}

/** Whether the daemon's socket is in the state dir: a check that fails
 * counts as there, so a daemon that may run is not said to be absent. */
async function daemonSocketThere($: Engine): Promise<boolean> {
  return (await exists($, `${await moduleStateDir($)}/${DAEMON_SOCKET}`)) !== false;
}

/** The parts of a `process.spawn` the samples are told the pipe's apart by:
 * the engine's id of the child, what a send writes (absent for the open),
 * and the argv the child was started with. */
const SpawnSeenSchema = v.looseObject({
  argv: v.array(v.string()),
  child: v.string(),
  input: v.optional(v.string()),
});
const ReadSeenSchema = v.looseObject({ token: v.string() });

/** Whether `e`, an event of `event` the `*` hook received, is the module's
 * own talk on its pipe, which the event samples leave out (DR-0070): a send
 * to the pipe open now (`process.spawn` with an `input`, under the pipe's
 * child), or a read of it (`process.read` under its token). The open of the
 * module's own pipe, seen while it is under way, gives the child it started
 * (PipeState's `opening`); the open itself is kept as a sample. */
export function seenOnPipe(state: PipeState, event: string, e: unknown): boolean {
  const pipe = state.modulePipe;
  if (event === "process.read") {
    const read = parseWith(ReadSeenSchema, e);
    return read.ok && pipe.open !== undefined && read.value.token === pipe.open.token;
  }
  if (event !== "process.spawn") return false;
  const spawn = parseWith(SpawnSeenSchema, e);
  if (!spawn.ok) return false;
  const { argv, child, input } = spawn.value;
  if (input !== undefined) return pipe.open !== undefined && child === pipe.open.child;
  const opening = pipe.opening;
  if (
    opening !== undefined &&
    opening.child === undefined &&
    argv.length === opening.argv.length &&
    argv.every((arg, i) => arg === opening.argv[i])
  ) {
    opening.child = child;
  }
  return false;
}

/** `text` in pieces of at most PIPE_SEND_MAX_UNITS, none ending between the
 * two halves of a surrogate pair. */
export function sendPieces(text: string): string[] {
  const pieces: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(at + PIPE_SEND_MAX_UNITS, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces;
}

async function askOn(
  $: Engine,
  open: OpenPipe,
  request: RequestInput,
  options: { readonly timeoutMs?: number } = {},
): Promise<PipeAskOutcome> {
  if (open.ended) return { kind: "not_sent", reason: "the pipe has ended" };
  open.sent += 1;
  const id = `m${String(open.sent)}`;
  const answered = new Promise<PipeAskOutcome>((resolve) => {
    open.waiting.set(id, resolve);
  });
  // The pieces are sent back to back, with nothing awaited between them:
  // the engine writes the sends in the order they were called, so no other
  // request's line comes between the pieces of this one.
  const line = `${JSON.stringify({ ...request, request_id: id })}\n`;
  const sends = sendPieces(line).map((text) => $.process.send({ token: open.token, text }));
  const refused: unknown[] = [];
  for (const sent of await Promise.allSettled(sends)) {
    if (sent.status === "rejected") refused.push(sent.reason);
  }
  if (refused.length > 0) {
    open.waiting.delete(id);
    const why = errorText(refused[0]);
    // Some pieces went: the daemon read a broken line, and answers no request
    // under this id.
    return refused.length === sends.length
      ? { kind: "not_sent", reason: why }
      : { kind: "unanswered", reason: `part of the request was not sent: ${why}` };
  }
  const { timeoutMs } = options;
  if (timeoutMs === undefined) return answered;
  const timer = $.clock.after(timeoutMs, () => {
    const settle = open.waiting.get(id);
    if (settle === undefined) return;
    open.waiting.delete(id);
    settle({ kind: "unanswered", reason: `no reply within ${String(timeoutMs / 1000)} s` });
  });
  return answered.finally(() => timer.cancel());
}

/** The run's name as session `sid`: what the module knows of itself, and
 * where the session is as its state file says (each part left out while the
 * file does not say it). */
async function moduleHelloOf(
  $: Engine,
  state: PipeHost,
  sid: string,
): Promise<Extract<RequestInput, { op: "module_hello" }>> {
  const [run, version, terminal, configDir, stateDir] = await Promise.all([
    runOf($, state),
    pluginVersion($),
    ownTerminal($, state),
    $.env.get("CLAUDE_CONFIG_DIR"),
    moduleStateDir($),
  ]);
  const where = await readStateFile($, `${stateDir}/sessions/${sid}.json`);
  return {
    op: "module_hello",
    sid,
    protocol: PROTOCOL_VERSION,
    ...(version !== undefined ? { ccmsg_version: version } : {}),
    ...(where?.cwd !== undefined ? { cwd: where.cwd } : {}),
    ...(where?.repo_root !== undefined ? { repo_root: where.repo_root } : {}),
    ...(where?.branch !== undefined ? { branch: where.branch } : {}),
    ...(configDir ? { config_dir: configDir } : {}),
    run_id: run.id,
    started_at: run.startedAt,
    ...(terminal !== undefined ? { hyoui_session_id: terminal } : {}),
  };
}

/** The session's state file, or undefined while there is none that reads
 * (`ccmsg sidecar begin` writes it beside the pipe's start). */
async function readStateFile(
  $: Engine,
  file: string,
): Promise<{ cwd?: string; repo_root?: string; branch?: string } | undefined> {
  let text: string;
  try {
    text = await $.fs.read(file);
  } catch {
    return undefined;
  }
  const read = parseWith(SessionStateFileTextSchema, text);
  if (read.ok) return read.value;
  $.ui.log(`ccmsg pipe: ${file} not read: ${read.failure.summary}`, { to: "debug" });
  return undefined;
}

/** Name the run as session `sid` on `open`. A name refused as `unknown_peer`
 * is tried again after NAME_RETRY_MS[attempt], while the pipe is the one
 * open and the run is still to be named under `sid`; any other outcome is
 * logged. Never rejects. */
async function nameRun(
  $: Engine,
  state: PipeHost,
  open: OpenPipe,
  sid: string,
  attempt: number,
): Promise<void> {
  open.named = sid;
  const current = (): boolean =>
    !open.ended && state.modulePipe.open === open && open.named === sid;
  try {
    const hello = await moduleHelloOf($, state, sid);
    if (!current()) return;
    const asked = await askOn($, open, hello);
    if (asked.kind !== "answered") {
      $.ui.log(`ccmsg pipe: the run is not named as ${sid}: ${asked.reason}`, { to: "debug" });
      return;
    }
    if (parseWith(NamedTextSchema, asked.text).ok) {
      open.taken = sid;
      $.ui.log(`ccmsg pipe: the run is named as ${sid}`, { to: "debug" });
      for (const named of state.modulePipe.namedWaiters.splice(0)) named();
      return;
    }
    const refused = parseWith(RefusalTextSchema, asked.text);
    if (
      refused.ok &&
      refused.value.error.code === "invalid_args" &&
      refused.value.error.msg === unknownOpRefusalMsg("module_hello")
    ) {
      open.outdated = true;
      $.ui.log(
        "ccmsg pipe: the daemon is older than this plugin (it does not know module_hello): nothing is asked on the pipe until a newer daemon runs",
        { to: "debug" },
      );
      return;
    }
    const wait = NAME_RETRY_MS[attempt];
    if (refused.ok && refused.value.error.code === "unknown_peer" && wait !== undefined) {
      $.ui.log(
        `ccmsg pipe: the name as ${sid} was refused (${refused.value.error.msg}); naming again in ${String(wait)} ms`,
        { to: "debug" },
      );
      $.clock.after(wait, () => {
        if (current()) void nameRun($, state, open, sid, attempt + 1);
      });
      return;
    }
    $.ui.log(`ccmsg pipe: the name as ${sid} was refused: ${asked.text.slice(0, 300)}`, {
      to: "debug",
    });
  } catch (e) {
    $.ui.log(`ccmsg pipe: the run is not named as ${sid}: ${errorText(e)}`, { to: "debug" });
  }
}
