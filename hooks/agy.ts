// The tool `agy` (DR-0066): an agent's conversations with agy, kept by the
// daemon. The tool is answered at `tool.run`, after the call went through
// permission (K12): `tool.check`, PreToolUse, the dialog, the auto mode
// classifier, or a project's exact allow of the tool's name (C15, C16). Its
// calls go to the daemon's `agy_run` / `agy_status` / `agy_abort`, on the
// module's pipe as the session (module-pipe.ts, DR-0071 §6 stage 3).
//
// A response comes back later as the daemon's `notice.append`: appended into
// the conversation that asked (K11, K14). A waiting teammate or an ended
// subagent refuses the append; its text is kept here and appended at that
// agent's next `turn.start`, before `next` (K15), which the wake sent then
// starts. A conversation the append went into is woken once it stopped
// without a request that carried the response (K16, agy-wake.ts). The append
// and the wake are appendToConversation's, which the module's other texts
// put into a conversation share (DR-0077 §16).
//
// The tool's `model` and `effort` are shown as the choices of the daemon's
// list of agy's models (§3): the tool is registered once the daemon gives
// the list, and registered again, replacing it, at a main turn's start when
// the list changed. With no list the tool is not registered.
import type { JsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import {
  AgyAbortResponseTextSchema,
  AgyFieldsSchema,
  type AgyModelsResponse,
  AgyModelsResponseTextSchema,
  AgyRunReplyTextSchema,
  AgyStatusResponseTextSchema,
  agyRefusalText,
  readAgyCall,
} from "@ccmsg/protocol/agy";
import { errorText, type Output, parseWith } from "@ccmsg/protocol/parse";
import { RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import type { NoticeAppendArgs, NoticeAppendResult } from "@ccmsg/protocol/sidecar";
import { type AgyWakeState, responseAppended, responseHeld, type WakeTo } from "./agy-wake.ts";
import type { Engine } from "./engine.ts";
import { type ForkState, isBtwFork } from "./fork-ask.ts";
import { type PipeOpOutcome, type PipeState, pipeOp } from "./module-pipe.ts";
import { AGY_DESCRIPTION } from "./tool-descriptions.ts";
import type { TurnAbortState } from "./turn-abort.ts";

/** The texts kept for agents whose append was refused, by agent id, appended
 * in order at the agent's next turn.start (K15). */
export interface AgyNoticeState {
  agyHeld: Map<string, string[]>;
}

export function newAgyNoticeState(): AgyNoticeState {
  return { agyHeld: new Map() };
}

/** The choices the tool was last registered with, as one text (§3). */
export interface AgyToolState {
  agyChoices: string | undefined;
}

export function newAgyToolState(): AgyToolState {
  return { agyChoices: undefined };
}

/** The tool's schema with the list's choices laid over `model` and
 * `effort`: still one object, no oneOf / anyOf (§3, DR-0018 §3.7). A list of
 * series none of which has an effort shows no `effort`, an enum having to
 * name one value at least. */
export function agyToolInputSchema(base: JsonSchema, choices: AgyModelsResponse): JsonSchema {
  const { effort: _effort, ...properties } = base.properties ?? {};
  return {
    ...base,
    properties: {
      ...properties,
      model: { type: "string", enum: [...choices.models] },
      ...(choices.efforts.length > 0
        ? { effort: { type: "string", enum: [...choices.efforts] } }
        : {}),
    },
  };
}

/** Register the tool `agy` with the daemon's list of agy's models, when the
 * list differs from the one it was registered with (§3). Without a list the
 * tool is left as it is (unregistered before the first list), and why is
 * logged. Never rejects. */
export async function registerAgyTool(
  $: Engine,
  state: AgyToolState & PipeState,
  base: JsonSchema,
): Promise<void> {
  const asked = await pipeOp($, state, { op: "agy_models" });
  const why = agyChoicesOf(asked);
  if (typeof why === "string") {
    $.ui.log(`ccmsg: agy is not registered: ${why}`, { to: "debug" });
    return;
  }
  const key = JSON.stringify(why);
  if (key === state.agyChoices) return;
  try {
    await $.tool.register({
      name: "agy",
      description: AGY_DESCRIPTION,
      inputSchema: agyToolInputSchema(base, why),
      isDeferred: true,
    });
    state.agyChoices = key;
  } catch (e) {
    $.ui.log(`ccmsg: agy is not registered: ${errorText(e)}`, { to: "debug" });
  }
}

/** The list the daemon answered, or why there is none, in words. */
function agyChoicesOf(asked: PipeOpOutcome): AgyModelsResponse | string {
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていない: ${asked.reason}`
        : "ccmsg の daemon が居ない";
    case "outdated":
      return "ccmsg の daemon がこの plugin より古い";
    case "unanswered":
      return `ccmsg の daemon から返事が無かった: ${asked.reason}`;
    case "answered":
      break;
  }
  const answered = parseWith(AgyModelsResponseTextSchema, asked.text);
  if (answered.ok) {
    return answered.value.models.length > 0 ? answered.value : "agy の一覧に系列が無い";
  }
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok) return `${refusal.value.error.code}: ${refusal.value.error.msg}`;
  return `ccmsg の daemon が一覧を返さなかった: ${asked.text}`;
}

/** What `$.session.append` resolves to when a plugin above refused the row:
 * `{ deny }` with the reason, and nothing stored. */
const AppendDenySchema = v.looseObject({ deny: v.optional(v.string()) });

/** What Claude Code says when the id names no running loop (C10). */
const NO_RUNNING_LOOP = "no running loop";

/** notice.append: the response under its mark, into the main conversation
 * or the agent's (of the session `sid`), and the wake of it when it stopped
 * (agy-wake.ts). An agent whose loop does not run keeps it for its next
 * turn.start and is woken, and the answer says so (`not_running`). */
export async function appendNotice(
  $: Engine,
  state: AgyNoticeState & AgyWakeState & PipeState & TurnAbortState,
  sid: string,
  args: NoticeAppendArgs,
): Promise<NoticeAppendResult> {
  const { agentId } = args;
  return appendToConversation(
    $,
    state,
    { sid, ...(agentId !== undefined ? { agentId } : {}) },
    `${args.mark}\n${args.text}`,
    { wake: true },
  );
}

/** `text` as it is, into the main conversation or the agent's (`to`, of the
 * session `to.sid`): agy's responses (appendNotice) and any text the module
 * puts into a conversation itself (DR-0077 §16). With `wake`, the loop is
 * woken when it stopped without a request that carried the text, as an agy
 * response is (DR-0066 §7, agy-wake.ts). Without, the text is only put in,
 * and the next turn that starts reads it; no turn is started for it (W16).
 * An agent whose loop does not run keeps it for its next turn.start (K15),
 * and the answer says so (`not_running`). */
export async function appendToConversation(
  $: Engine,
  state: AgyNoticeState & AgyWakeState & PipeState & TurnAbortState,
  to: WakeTo,
  text: string,
  options: { wake: boolean },
): Promise<NoticeAppendResult> {
  const { agentId } = to;
  try {
    const appended = parseWith(
      AppendDenySchema,
      await $.session.append({
        message: { type: "user", content: [{ type: "text", text }] },
        ...(agentId !== undefined ? { agentId } : {}),
      }),
    );
    // A plugin above refused it: nothing went in, so nothing is watched.
    if (appended.ok && appended.value.deny !== undefined) {
      $.ui.log(`ccmsg: notice.append refused: ${appended.value.deny}`, { to: "debug" });
      return { outcome: "not_delivered", reason: "refused" };
    }
  } catch (e) {
    const why = errorText(e);
    if (agentId !== undefined && why.includes(NO_RUNNING_LOOP)) {
      const held = state.agyHeld.get(agentId) ?? [];
      state.agyHeld.set(agentId, [...held, text]);
      if (options.wake) responseHeld($, state, { sid: to.sid, agentId });
      return { outcome: "not_delivered", reason: "not_running" };
    }
    $.ui.log(`ccmsg: notice.append refused: ${why}`, { to: "debug" });
    return {
      outcome: "not_delivered",
      reason: why.includes(NO_RUNNING_LOOP) ? "not_running" : "refused",
    };
  }
  if (options.wake) responseAppended($, state, to);
  return { outcome: "appended" };
}

export const AgyTurnInputSchema = v.looseObject({ agentId: v.optional(v.string()) });

/** An agent's turn starts: what was kept for it goes in now, so the turn's
 * first request carries it, ahead of the wake (K15, C10). */
export async function agyTurnStarted(
  $: Engine,
  state: AgyNoticeState,
  input: Output<typeof AgyTurnInputSchema>,
): Promise<void> {
  const agentId = input.agentId;
  if (agentId === undefined) return;
  const held = state.agyHeld.get(agentId);
  if (held === undefined) return;
  state.agyHeld.delete(agentId);
  for (const text of held) {
    try {
      await $.session.append({
        message: { type: "user", content: [{ type: "text", text }] },
        agentId,
      });
    } catch (e) {
      $.ui.log(`ccmsg: an agy response for ${agentId} was not appended: ${errorText(e)}`, {
        to: "debug",
      });
    }
  }
}

// --- the tool ------------------------------------------------------------------

/** A call read for the tool's fields alone (as launch's: the engine's own
 * fields beside the input are left out). */
const AgyToolCallSchema = v.object(AgyFieldsSchema.entries);

/** The engine's field a subagent's call carries. */
const CallerSchema = v.object({ agentId: v.optional(v.string()) });

const START_DAEMON = "daemon を起こす (`ccmsg daemon start`)";
const WAIT_FOR_DAEMON =
  "少し待ってから呼び直す (daemon の起動・再起動の直後は数秒かかる。続くなら daemon を起こす: `ccmsg daemon start`)";
const UPDATE_DAEMON = "daemon を更新する (`ccmsg daemon restart`)";
const RUN_UNCONFIRMED = "受け付けたか確かめられなかった。同じ依頼を投げ直さず、status で確かめる";
const RUN_LATER =
  "agy の起動がまだ終わっていない。受け付けたか (agyid・seq) は終わった時に ccmsg からこの会話に届く。同じ依頼を投げ直さない";

function notTheInput(summary: string): string {
  return `agy の入力が形に合わないので何もしていない: ${summary}`;
}

/** The tool `agy`: read the call, ask the daemon, and say what came of it.
 * Never rejects. */
export async function agyTool<E>($: Engine, state: ForkState & PipeState, e: E): Promise<string> {
  const fields = parseWith(AgyToolCallSchema, e);
  if (!fields.ok) return notTheInput(fields.failure.summary);
  const call = readAgyCall(fields.value);
  if (!call.ok) return notTheInput(call.failure.summary);
  const caller = parseWith(CallerSchema, e);
  const agentId = caller.ok ? caller.value.agentId : undefined;
  const value = call.value;
  // A btw's fork ends once it answers: no conversation is left for the
  // response (DR-0066 §11).
  if (value.op === "run" && agentId !== undefined && (await isBtwFork($, state, agentId))) {
    return "この btw の横道からは agy の run を使えない (応答の届け先が残らない)。何もしていない";
  }
  // The asking session is the one whose tool was called.
  const asSession = await $.session.id();
  // The session's own temp place, under which the daemon makes the
  // conversation's TMPDIR (DR-0066 §2). A TMPDIR that is not an absolute
  // path is no place to make it under, and is left out as none.
  const tmpdir = value.op === "run" ? await $.env.get("TMPDIR") : undefined;
  const asked = await pipeOp(
    $,
    state,
    value.op === "run"
      ? {
          op: "agy_run",
          run: value.run,
          ...(agentId !== undefined ? { agent_id: agentId } : {}),
          ...(tmpdir?.startsWith("/") === true ? { tmpdir } : {}),
        }
      : value.op === "status"
        ? { op: "agy_status", status: value.status }
        : { op: "agy_abort", abort: value.abort },
    { asSession },
  );
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので何もしていない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので何もしていない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので何もしていない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: agy unanswered: ${asked.reason}`, { to: "debug" });
      return call.value.op === "run"
        ? `ccmsg の daemon から返事が無かった: ${asked.reason}。${RUN_UNCONFIRMED}`
        : `ccmsg の daemon から返事が無かった: ${asked.reason}`;
    case "answered":
      break;
  }
  const schema =
    call.value.op === "run"
      ? AgyRunReplyTextSchema
      : call.value.op === "status"
        ? AgyStatusResponseTextSchema
        : AgyAbortResponseTextSchema;
  const answered = parseWith(schema, asked.text);
  if (answered.ok) {
    const { ok: _ok, ...result } = answered.value;
    // agy's start outlasted the daemon's wait: what became of the run comes
    // into this conversation later (DR-0066 §6, DR-0071 Q12).
    if (call.value.op === "run" && "outcome" in result) return RUN_LATER;
    return JSON.stringify(result);
  }
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok) return agyRefusalText(refusal.value.error.code, refusal.value.error.msg);
  $.ui.log(`ccmsg: agy answered what is not its reply: ${asked.text}`, { to: "debug" });
  return call.value.op === "run"
    ? `ccmsg が agy の結果を返さなかった。${RUN_UNCONFIRMED}`
    : "ccmsg が agy の結果を返さなかった";
}
