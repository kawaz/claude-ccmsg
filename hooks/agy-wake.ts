// The wake after an agy response (DR-0066 §7, K16): the response goes into
// the conversation that asked as a row appended to its loop (agy.ts), and a
// `user` row waits for the next request of its loop. A loop at work sends
// that request itself; a loop that stopped is started with a wake of no
// content (EMPTY_WAKE_TEXT): the main conversation by the daemon writing it
// into the session's peer socket (`agy_wake`), a subagent or teammate by
// `$.session.send`. Only a loop that stopped without a request that carried
// the response is woken.
//
// Whether a request carried it. The engine builds a request before it raises
// the request's turn.step: a row appended at turn.step rides the request
// after it (C10), and one appended at the main loop's turn.start resolved
// 1 ms before the turn.step and missed its request (findings
// 2026-11-26-idle-notification-events). A turn.step heard after the append
// does not tell whether its request carries the row. A request built after
// something the module heard after the append does:
//
// - a tool result of the loop: the request that sends it back is built after
//   the row went in, and the row goes in through this module's hook
// - a turn.step of the loop: its request goes once the hook passed it on,
//   and the loop's next request is built after its answer
//
// The next turn.step of the loop is then that request's. Its index tells it
// from the same request sent again, whose index is pinned. A turn that
// completes before one is a turn whose requests may all have been built
// before the append, and its loop is woken. Woken one time too many: a
// response appended in the moment between the last tool result of the turn
// (or the main loop's turn.start) and the turn.step after it.
//
// A deadline of AGY_WAKE_DEADLINE_MS from each append guards an end the
// module does not hear: past it, a response not known carried in a loop that
// is not in a turn (the main loop's turn.start / turn.complete, a subagent's
// or teammate's status) is woken. A loop still in a turn is left to its
// turn.complete. Responses are kept for one load of the module.
import * as v from "valibot";
import { AgyWakeResponseTextSchema } from "@ccmsg/protocol/agy";
import { errorText, type Output, parseWith } from "@ccmsg/protocol/parse";
import { RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import { EMPTY_WAKE_TEXT } from "@ccmsg/protocol/sidecar";
import type { Engine } from "./engine.ts";
import { type PipeOpOutcome, type PipeState, pipeOp, whenNamed } from "./module-pipe.ts";
import type { TurnAbortState } from "./turn-abort.ts";

/** How long after its append a response not known carried has its loop
 * woken, when the loop is not in a turn then (kawaz 2026-12-08: 5 minutes). */
export const AGY_WAKE_DEADLINE_MS = 5 * 60_000;

/** One response appended into a loop at work, not yet known to have been
 * carried by a request of the loop. */
interface Unread {
  /** The session the response was appended in: its wake goes to it alone. */
  sid: string;
  /** The subagent's or teammate's loop; absent for the main one. */
  agentId?: string;
  /** What a request of the loop is to come after, to have been built after
   * the append: absent while nothing of the loop was heard since; the index
   * of the turn.step heard since (the request after that one); `any` once a
   * tool result of the loop was heard (the request that sends it back). */
  builtAfter?: number | "any";
  deadline: { cancel(): void };
}

export interface AgyWakeState {
  /** The responses appended into loops at work, not yet known carried. */
  agyUnread: Unread[];
  /** Whether each subagent's or teammate's loop is in a turn, from its
   * turn.start (true) to its turn.complete (false); absent for one whose
   * turns this load has not heard. */
  agyAgentTurns: Map<string, boolean>;
}

export function newAgyWakeState(): AgyWakeState {
  return { agyUnread: [], agyAgentTurns: new Map() };
}

/** What a turn event and a row read: whose loop (absent on the main one). */
export const AgyLoopInputSchema = v.looseObject({ agentId: v.optional(v.string()) });
/** What a turn.step reads: whose loop, and the request's index in the turn. */
export const AgyStepInputSchema = v.looseObject({
  agentId: v.optional(v.string()),
  index: v.optional(v.number()),
});
/** What a row reads: the door it came in by, and whose loop. */
export const AgyRowInputSchema = v.looseObject({
  door: v.string(),
  agentId: v.optional(v.string()),
});

type WakeHost = AgyWakeState & PipeState & TurnAbortState;

/** A response went into the loop `to` (`appended`): a loop between turns is
 * woken now; a loop in a turn is watched for a request that carries it. An
 * agent's append going in says its loop ran then: one whose turn.complete
 * came since (the append went in as its turn ended) is between turns. */
export function responseAppended(
  $: Engine,
  state: WakeHost,
  to: { sid: string; agentId?: string },
): void {
  const isBetweenTurns =
    to.agentId === undefined
      ? state.mainTurnId === undefined
      : state.agyAgentTurns.get(to.agentId) === false;
  if (isBetweenTurns) {
    void wakeLoop($, state, to);
    return;
  }
  const unread: Unread = {
    sid: to.sid,
    ...(to.agentId !== undefined ? { agentId: to.agentId } : {}),
    deadline: $.clock.after(AGY_WAKE_DEADLINE_MS, () => {
      void deadlinePassed($, state, unread);
    }),
  };
  state.agyUnread.push(unread);
}

/** A turn.step of a loop: a response whose loop was heard of since its
 * append is carried by this request; any other is carried by a later one. */
export function loopStepped(state: AgyWakeState, input: Output<typeof AgyStepInputSchema>): void {
  const { index } = input;
  state.agyUnread = state.agyUnread.filter((unread) => {
    if (unread.agentId !== input.agentId) return true;
    const after = unread.builtAfter;
    const carried =
      after === "any" || (typeof after === "number" && index !== undefined && index > after);
    if (carried) {
      unread.deadline.cancel();
      return false;
    }
    if (after === undefined && index !== undefined) unread.builtAfter = index;
    return true;
  });
}

/** A tool result of a loop goes in: the request that sends it back carries
 * the responses of the loop appended before. */
export function toolResultHeard(
  state: AgyWakeState,
  input: Output<typeof AgyRowInputSchema>,
): void {
  for (const unread of state.agyUnread) {
    if (unread.agentId === input.agentId) unread.builtAfter = "any";
  }
}

/** A subagent's or teammate's loop started a turn. */
export function agentTurnStarted(
  state: AgyWakeState,
  input: Output<typeof AgyLoopInputSchema>,
): void {
  if (input.agentId !== undefined) state.agyAgentTurns.set(input.agentId, true);
}

/** A loop's turn completed: a response of it still not known carried has
 * the loop woken, once for them all. */
export function loopTurnEnded(
  $: Engine,
  state: WakeHost,
  input: Output<typeof AgyLoopInputSchema>,
): void {
  if (input.agentId !== undefined) state.agyAgentTurns.set(input.agentId, false);
  const ended = state.agyUnread.filter((unread) => unread.agentId === input.agentId);
  if (ended.length === 0) return;
  state.agyUnread = state.agyUnread.filter((unread) => unread.agentId !== input.agentId);
  for (const unread of ended) unread.deadline.cancel();
  for (const sid of new Set(ended.map((unread) => unread.sid))) {
    void wakeLoop($, state, {
      sid,
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    });
  }
}

/** The deadline of a response: when it is still not known carried and its
 * loop is not in a turn, the loop is woken. */
async function deadlinePassed($: Engine, state: WakeHost, unread: Unread): Promise<void> {
  if (!state.agyUnread.includes(unread)) return;
  if (await isInTurn($, state, unread.agentId)) return;
  if (!state.agyUnread.includes(unread)) return;
  state.agyUnread = state.agyUnread.filter((u) => u !== unread);
  await wakeLoop($, state, unread);
}

/** Whether the loop is in a turn now: the main loop between its turn.start
 * and turn.complete; an agent running a turn, or held in one (`waiting`, on
 * background work or an Agent call of its own), by its status. */
async function isInTurn($: Engine, state: TurnAbortState, agentId?: string): Promise<boolean> {
  if (agentId === undefined) return state.mainTurnId !== undefined;
  try {
    return (await $.agent.list()).some(
      (agent) => agent.id === agentId && (agent.status === "running" || agent.status === "waiting"),
    );
  } catch (e) {
    $.ui.log(`ccmsg: agy wake: agents not read: ${errorText(e)}`, { to: "debug" });
    return false;
  }
}

/** Start the loop `to` with the wake of no content (K17): the main loop by
 * the daemon, as the session `to.sid` alone, asked again once the pipe is
 * named when no daemon took it; an agent's by `$.session.send`, which wakes
 * a waiting teammate and resumes an ended subagent. Never rejects: a wake
 * that did not go is logged. */
export async function wakeLoop(
  $: Engine,
  state: PipeState,
  to: { sid: string; agentId?: string },
): Promise<void> {
  if (to.agentId !== undefined) {
    try {
      const sent = await $.session.send({ to: { agentId: to.agentId }, text: EMPTY_WAKE_TEXT });
      if (!sent.isDelivered) {
        $.ui.log(`ccmsg: agy wake of ${to.agentId} not delivered: ${sent.reason}`, {
          to: "debug",
        });
      }
    } catch (e) {
      $.ui.log(`ccmsg: agy wake of ${to.agentId} not delivered: ${errorText(e)}`, {
        to: "debug",
      });
    }
    return;
  }
  const asked = await pipeOp($, state, { op: "agy_wake" }, { asSession: to.sid });
  // No daemon took it (the pipe is opening again, a daemon is being
  // replaced): asked once more as soon as the run is named again, so the
  // wake is not lost with the pipe. The session's id is checked again then.
  const again =
    asked.kind === "no_daemon" || asked.kind === "unanswered"
      ? await whenNamed(state).then(() =>
          pipeOp($, state, { op: "agy_wake" }, { asSession: to.sid }),
        )
      : asked;
  const why = mainWakeFailure(again);
  if (why !== undefined) $.ui.log(`ccmsg: agy wake of ${to.sid} failed: ${why}`, { to: "debug" });
}

/** Why the daemon did not wake the main loop, or undefined when it did. */
function mainWakeFailure(asked: PipeOpOutcome): string | undefined {
  switch (asked.kind) {
    case "no_daemon":
    case "unanswered":
      return asked.reason;
    case "outdated":
      return "the daemon is older than this plugin";
    case "answered": {
      const read = parseWith(AgyWakeResponseTextSchema, asked.text);
      if (read.ok) return read.value.woken ? undefined : "no run of the session took it";
      const refusal = parseWith(RefusalTextSchema, asked.text);
      return refusal.ok
        ? `${refusal.value.error.code}: ${refusal.value.error.msg}`
        : `the daemon answered ${asked.text}`;
    }
  }
}
