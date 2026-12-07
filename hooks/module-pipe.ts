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
//   unanswered (Q6).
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
import { DAEMON_SOCKET } from "@ccmsg/protocol/module-op";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import { RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import { PROTOCOL_VERSION } from "@ccmsg/protocol/protocol-version";
import { SessionStateFileTextSchema } from "@ccmsg/protocol/session-files";
import { exists, moduleStateDir, pluginVersion } from "./daemon-op.ts";
import type { Engine } from "./engine.ts";
import { ownTerminal, type TerminalState } from "./own-terminal.ts";
import type { LifecycleState } from "./session-lifecycle.ts";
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

/** One pipe the module holds. */
interface OpenPipe {
  readonly token: string;
  /** The calls waiting for a reply, by the request_id their request went
   * under. */
  readonly waiting: Map<string, (outcome: PipeAskOutcome) => void>;
  /** How many requests went out on this pipe: the next request_id. */
  sent: number;
  /** The session id the run was last named under on this pipe. */
  named?: string;
  ended: boolean;
}

export interface PipeState {
  modulePipe: {
    /** The pipe open now. */
    open?: OpenPipe;
    delay: number;
    /** Opening and naming run one at a time, so a session.start and a
     * command.run arriving together cannot each open a pipe. */
    starting: Promise<void>;
    /** This Claude Code has no `$.process.open`: no pipe for this load. */
    unavailable: boolean;
  };
}

export function newPipeState(): PipeState {
  return {
    modulePipe: { delay: PIPE_REOPEN_MIN_MS, starting: Promise.resolve(), unavailable: false },
  };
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
  // A command.run can be the first to arrive after a reload; whether the
  // session draws a composer is then asked of the session itself.
  state.interactive ??= (await $.session.surfaces()).length > 0;
  if (!state.interactive) return;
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
  let opened: { token: string; pid: number };
  try {
    opened = await $.process.open({ argv: pipeArgv($.plugin.root) });
  } catch (e) {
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
  const mine: OpenPipe = { token: opened.token, waiting: new Map(), sent: 0, ended: false };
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
  try {
    await $.process.send({
      token: open.token,
      text: `${JSON.stringify({ ...request, request_id: id })}\n`,
    });
  } catch (e) {
    open.waiting.delete(id);
    return { kind: "not_sent", reason: errorText(e) };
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
      $.ui.log(`ccmsg pipe: the run is named as ${sid}`, { to: "debug" });
      return;
    }
    const refused = parseWith(RefusalTextSchema, asked.text);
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
